#!/usr/bin/env python3
"""macOS CoreBluetooth pairing runner for muse-notify-relay.

Uses official `musegadget` BlueZ-independent SetupController, PairingSession,
Identity, and TLS/API verification, paired with our Swift CoreBluetooth app
bundle (`build/MuseBLEPair.app`).
"""

from __future__ import annotations

import argparse
import base64
import json
import logging
import os
import re
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable

from musegadget import __version__, config, identity, pair as mg_pair, tls
from musegadget.ble_framing import MAX_PACKET_BYTES
from musegadget.ble_setup import BluetoothUnavailable, SetupController
from musegadget.pairing import PairingSession

log = logging.getLogger("muse_notify_relay.pair")

DEFAULT_BLE_APP = Path(__file__).resolve().parent.parent / "build" / "MuseBLEPair.app"
MACOS_BLE_NAME = "MG-mac"
ASSUMED_MTU = MAX_PACKET_BYTES + 3
_SDK_TOKEN_RE = re.compile(r"^mgst_[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$")


def read_sdk_token_from_fd(fd: int | None) -> str | None:
    """Read SDK token once from private pipe FD (or optional env override), then scrub env vars."""
    os.environ.pop("MUSE_RELAY_TOKEN_SOURCE", None)
    os.environ.pop("MUSE_RELAY_TOKEN_PROBLEM", None)
    env_primary = os.environ.pop("MUSE_RELAY_SDK_TOKEN", "").strip()
    env_fallback = os.environ.pop(config.SDK_TOKEN_ENV, "").strip()
    direct_env = env_primary or env_fallback

    if fd is not None:
        try:
            chunks: list[bytes] = []
            while True:
                data = os.read(fd, 4096)
                if not data:
                    break
                chunks.append(data)
                if sum(len(c) for c in chunks) > 1024:
                    break
        finally:
            try:
                os.close(fd)
            except OSError:
                pass
        token = b"".join(chunks).decode("utf-8", errors="replace").strip()
        if not token:
            return None
        if not _SDK_TOKEN_RE.fullmatch(token):
            raise ValueError("SDK token from credential pipe is invalid; re-register via `muse-relay token`")
        return token

    if direct_env:
        if not _SDK_TOKEN_RE.fullmatch(direct_env):
            raise ValueError("SDK token in environment variable is invalid")
        return direct_env

    env_file_raw = os.environ.get("MUSE_RELAY_ENV_FILE", "").strip()
    if env_file_raw and env_file_raw not in ("none", "disabled"):
        p = Path(env_file_raw).expanduser()
        try:
            st = os.lstat(p)
        except OSError:
            st = None
        if st is not None:
            if not stat.S_ISREG(st.st_mode) or (st.st_mode & 0o077) != 0:
                raise ValueError(f"Env file {p} must be a regular file with chmod 600")
            primary = fallback = None
            for line in p.read_text(encoding="utf-8").splitlines():
                s = line.strip()
                if not s or s.startswith("#"):
                    continue
                if s.startswith("export "):
                    s = s[7:].strip()
                if "=" not in s:
                    continue
                k, v = s.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k == "MUSE_RELAY_SDK_TOKEN" and v:
                    primary = v
                elif k == "MUSEGADGET_SDK_TOKEN" and v:
                    fallback = v
            tok = primary or fallback
            if tok:
                if not _SDK_TOKEN_RE.fullmatch(tok):
                    raise ValueError(f"SDK token in {p} has invalid format")
                return tok
    return None


class MacOSNetwork:
    """macOS-compatible Network adapter for SetupController."""

    def __init__(self, refresh_s: float = 10.0) -> None:
        self._inner = mg_pair._SystemNetwork(refresh_s=refresh_s)

    def start(self, wait_s: float) -> None:
        self._inner.start(wait_s)

    def stop(self) -> None:
        self._inner.stop()

    def is_online(self) -> bool:
        return self._inner.is_online()

    def cached_online(self) -> bool:
        return self._inner.cached_online()

    def current_connection_entry(self) -> dict:
        return {
            "ssid": "macOS-Network",
            "rssi": -40,
            "auth": 0,
            "connected": self.cached_online(),
        }


class MacOSBleTransport:
    """Implements musegadget.ble_setup.Transport over MuseBLEPair.app Unix IPC socket."""

    def __init__(
        self,
        local_name: str,
        *,
        ble_app: Path,
        on_write: Callable[[bytes], None],
        on_disconnect: Callable[[], None],
        on_event: Callable[[dict], None] | None = None,
    ) -> None:
        self._local_name = local_name
        self._ble_app = ble_app
        self._on_write = on_write
        self._on_disconnect = on_disconnect
        self._on_event = on_event

        self._sock_dir: str | None = None
        self._sock_path: Path | None = None
        self._srv_sock: socket.socket | None = None
        self._conn: socket.socket | None = None
        self._reader_thread: threading.Thread | None = None
        self._write_lock = threading.Lock()
        self._mtu = ASSUMED_MTU
        self._seq = 0
        self._acks: dict[int, threading.Event] = {}
        self._ack_lock = threading.Lock()
        self._ready_event = threading.Event()
        self._stopped_event = threading.Event()
        self._unavailable_msg: str | None = None
        self._advertising_info: dict | None = None
        self._auth_state: str = "unknown"

    def open(self, ready_timeout_s: float = 45.0, wait_for_tcc_s: float = 15.0) -> dict:
        if not self._ble_app.exists():
            raise BluetoothUnavailable(
                f"MuseBLEPair.app not built at {self._ble_app}. Run: npm run build:ble"
            )

        self._sock_dir = tempfile.mkdtemp(prefix="muse-relay-ble-")
        os.chmod(self._sock_dir, 0o700)
        self._sock_path = Path(self._sock_dir) / "ble.sock"

        self._srv_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._srv_sock.bind(str(self._sock_path))
        os.chmod(self._sock_path, 0o600)
        self._srv_sock.listen(1)
        self._srv_sock.settimeout(12.0)

        subprocess.run(
            [
                "open", "-n", "-g", "-a", str(self._ble_app),
                "--args", "--name", self._local_name, "--ipc-sock", str(self._sock_path),
            ],
            check=True,
        )

        try:
            self._conn, _ = self._srv_sock.accept()
        except socket.timeout as exc:
            self.stop()
            raise BluetoothUnavailable(
                "MuseBLEPair.app did not connect back to IPC socket. Try running `npm run build:ble`."
            ) from exc

        self._reader_thread = threading.Thread(target=self._read_loop, name="ble-bridge-reader", daemon=True)
        self._reader_thread.start()

        deadline = time.monotonic() + ready_timeout_s
        while not self._ready_event.is_set() and time.monotonic() < deadline:
            self._ready_event.wait(0.25)
            if self._auth_state == "not_determined" and wait_for_tcc_s > 0:
                if time.monotonic() >= (deadline - ready_timeout_s + wait_for_tcc_s):
                    break

        if not self._ready_event.is_set():
            auth = self._auth_state
            self.stop()
            if auth == "not_determined":
                raise BluetoothUnavailable(
                    "macOS Bluetooth permission is still pending (`not_determined`). "
                    "Click 'Allow' on the macOS Bluetooth dialog for MuseBLEPair (or enable it in "
                    "System Settings > Privacy & Security > Bluetooth) and retry."
                )
            raise BluetoothUnavailable(
                f"Timed out waiting for macOS CoreBluetooth peripheral to start advertising (auth={auth})."
            )
        if self._unavailable_msg:
            msg = self._unavailable_msg
            self.stop()
            raise BluetoothUnavailable(msg)
        return self._advertising_info or {}

    def _read_loop(self) -> None:
        assert self._conn is not None
        f = self._conn.makefile("r", encoding="utf-8", errors="replace")
        try:
            for raw_line in f:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except json.JSONDecodeError:
                    continue

                ev_type = ev.get("type")
                if ev_type == "init":
                    self._auth_state = str(ev.get("authorization") or "unknown")
                if self._on_event:
                    try:
                        self._on_event(ev)
                    except Exception:
                        pass

                if ev_type == "advertising":
                    self._advertising_info = ev
                    self._ready_event.set()
                elif ev_type == "unavailable":
                    self._unavailable_msg = ev.get("message") or f"Bluetooth unavailable ({ev.get('state')})"
                    self._ready_event.set()
                elif ev_type == "subscribed":
                    if isinstance(ev.get("mtu"), int) and ev["mtu"] >= 23:
                        self._mtu = ev["mtu"]
                    log.info("BLE central subscribed (mtu=%d)", self._mtu)
                elif ev_type == "write":
                    if isinstance(ev.get("mtu"), int) and ev["mtu"] >= 23:
                        self._mtu = ev["mtu"]
                    b64 = ev.get("data_b64")
                    if isinstance(b64, str):
                        try:
                            pkt = base64.b64decode(b64)
                            self._on_write(pkt)
                        except Exception as exc:
                            log.warning("BLE write decode failed: %s", exc)
                elif ev_type == "notify_ack":
                    seq = ev.get("seq")
                    with self._ack_lock:
                        evt = self._acks.pop(seq, None)
                    if evt:
                        evt.set()
                elif ev_type == "disconnected":
                    self._mtu = ASSUMED_MTU
                    self._on_disconnect()
                elif ev_type == "error":
                    log.warning("BLE bridge error: %s", ev.get("message"))
                elif ev_type == "stopped":
                    break
        except OSError:
            pass
        finally:
            try:
                f.close()
            except Exception:
                pass
            self._ready_event.set()
            self._stopped_event.set()
            with self._ack_lock:
                for evt in self._acks.values():
                    evt.set()
                self._acks.clear()

    def _send_cmd(self, payload: dict) -> None:
        with self._write_lock:
            if self._conn is not None:
                try:
                    self._conn.sendall((json.dumps(payload) + "\n").encode("utf-8"))
                except OSError:
                    pass

    def mtu(self) -> int:
        return self._mtu

    def send_packets(self, packets: list[bytes]) -> None:
        for pkt in packets:
            if self._stopped_event.is_set():
                return
            with self._ack_lock:
                self._seq += 1
                seq = self._seq
                evt = threading.Event()
                self._acks[seq] = evt
            self._send_cmd({
                "cmd": "notify",
                "seq": seq,
                "data_b64": base64.b64encode(pkt).decode("ascii"),
            })
            evt.wait(5.0)

    def disconnect(self, delay: float) -> None:
        self._send_cmd({"cmd": "disconnect", "delay": float(delay)})

    def run(self) -> None:
        self._stopped_event.wait()

    def stop(self) -> None:
        self._send_cmd({"cmd": "stop"})
        if self._conn is not None:
            try:
                self._conn.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                self._conn.close()
            except OSError:
                pass
            self._conn = None
        if self._srv_sock is not None:
            try:
                self._srv_sock.close()
            except OSError:
                pass
            self._srv_sock = None
        if self._sock_path and self._sock_path.exists():
            try:
                self._sock_path.unlink()
            except OSError:
                pass
        if self._sock_dir and os.path.isdir(self._sock_dir):
            try:
                os.rmdir(self._sock_dir)
            except OSError:
                pass
        self._stopped_event.set()


def run_pair(
    *,
    force: bool,
    timeout_s: int,
    probe_only: bool,
    ble_app: Path,
    json_output: bool,
    tcc_wait_s: float,
    sdk_token_fd: int | None = None,
    ble_name: str | None = None,
) -> int:
    state_dir_env = os.environ.get("MUSE_RELAY_STATE_DIR") or os.environ.get("MUSEGADGET_STATE_DIR")
    if state_dir_env:
        os.environ["MUSEGADGET_STATE_DIR"] = str(Path(state_dir_env).expanduser())
    else:
        os.environ["MUSEGADGET_STATE_DIR"] = str(Path.home() / ".muse-relay" / "state")

    state_dir = config.state_dir()
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(state_dir, 0o700)
    except OSError:
        pass

    tls.client_context()

    if not probe_only and config.load_json(config.PAIRING_FILE) and not force:
        if sdk_token_fd is not None:
            try:
                os.close(sdk_token_fd)
            except OSError:
                pass
        msg = {"ok": True, "outcome": "already_paired", "state_dir": str(config.state_dir())}
        print(json.dumps(msg) if json_output else "Already paired. Pass --force to re-pair.")
        return 0

    try:
        sdk_token = read_sdk_token_from_fd(sdk_token_fd)
    except ValueError as exc:
        msg = {"ok": False, "outcome": "invalid_sdk_token", "error": str(exc)}
        print(json.dumps(msg) if json_output else f"Invalid SDK token: {exc}", file=sys.stderr)
        return 2

    if not probe_only and not sdk_token:
        msg = {
            "ok": False,
            "outcome": "missing_sdk_token",
            "error": "SDK token is not configured in macOS Keychain. Run `muse-relay token` (or `muse-relay setup`) first.",
        }
        print(json.dumps(msg) if json_output else msg["error"], file=sys.stderr)
        return 2

    ident = identity.load_or_create()
    if ble_name is None:
        ble_name = MACOS_BLE_NAME if sys.platform == "darwin" else ident.ble_name
    pairing = PairingSession(
        node_id=ident.setup_node_id,
        device_id=ident.device_id,
        mac=ident.mac,
        firmware_version=__version__,
        sdk_token=sdk_token,
    )

    completed = threading.Event()
    observed = {
        "authorization": "unknown",
        "advertising": False,
        "subscribed_count": 0,
        "write_count": 0,
        "events": [],
    }
    controller: SetupController | None = None

    def on_ble_event(ev: dict) -> None:
        t = ev.get("type")
        if t == "init":
            observed["authorization"] = ev.get("authorization", "unknown")
            if not json_output and observed["authorization"] == "not_determined":
                print(
                    "[ble] macOS Bluetooth permission is 'not_determined'. "
                    "Please click 'Allow' on the macOS Bluetooth popup for MuseBLEPair!",
                    flush=True,
                )
        elif t == "advertising":
            observed["advertising"] = True
        elif t == "subscribed":
            observed["subscribed_count"] += 1
        elif t == "write":
            observed["write_count"] += 1
            log.info("BLE write (bytes=%s, mtu=%d)", ev.get("bytes", "?"), ev.get("mtu", ASSUMED_MTU))
        if t in ("init", "advertising", "connected", "subscribed", "disconnected", "unavailable", "error"):
            observed["events"].append({
                "ts": round(time.time(), 2),
                "type": t,
                "state": ev.get("state") or ev.get("authorization"),
            })
            if not json_output and t != "init":
                print(f"[ble] {t}: {json.dumps({k: v for k, v in ev.items() if k != 'data_b64'})}", flush=True)

    transport = MacOSBleTransport(
        ble_name,
        ble_app=ble_app,
        on_write=lambda pkt: controller.on_write(pkt) if controller else None,
        on_disconnect=lambda: controller.on_disconnect() if controller else None,
        on_event=on_ble_event,
    )

    shutdown_timer = threading.Timer(mg_pair.BLE_SHUTDOWN_DELAY_S, transport.stop)
    shutdown_timer.daemon = True
    net = MacOSNetwork()

    def finish() -> None:
        if not completed.is_set():
            completed.set()
            shutdown_timer.start()

    def provision_handler(credentials, commit):
        mg_pair._verify_and_save(credentials, commit, ident.setup_node_id, sdk_token)

    controller = SetupController(
        pairing=pairing,
        identity=ident,
        version=__version__,
        transport=transport,
        network=net,
        provision=provision_handler,
        on_complete=finish,
    )
    window_timer = threading.Timer(timeout_s, transport.stop)
    window_timer.daemon = True

    try:
        adv_info = transport.open(ready_timeout_s=max(15.0, float(timeout_s)), wait_for_tcc_s=tcc_wait_s)
        net.start(mg_pair.FIRST_PROBE_WAIT_S)
        if not json_output:
            print(
                f"\n=== Muse BLE Setup Open (macOS CoreBluetooth) ===\n"
                f"  BLE Name    : {ble_name}\n"
                f"  Node ID     : {ident.setup_node_id}\n"
                f"  Service UUID: {adv_info.get('service_uuid')}\n"
                f"  SDK Token   : {'configured' if sdk_token else 'NOT SET (discovery test only)'}\n"
                f"  Window      : {timeout_s}s\n"
                f"  Muse App    : Settings > Devices > Developer mode > Allow community devices -> Add Device -> Select device: {ble_name}\n"
                f"  (Press Ctrl-C to stop)\n",
                flush=True,
            )
        controller.start()
        window_timer.start()
        transport.run()
    except BluetoothUnavailable as exc:
        err = {
            "ok": False,
            "outcome": "bluetooth_unavailable",
            "authorization": observed["authorization"],
            "ble_name": ble_name,
            "node_id": ident.setup_node_id,
            "error": str(exc),
        }
        print(json.dumps(err) if json_output else f"Bluetooth unavailable: {exc}", file=sys.stderr)
        return 3
    except KeyboardInterrupt:
        pass
    finally:
        window_timer.cancel()
        controller.stop()
        shutdown_timer.cancel()
        net.stop()
        transport.stop()

    outcome = "paired" if completed.is_set() else ("probe_finished" if probe_only else "window_closed")
    res = {
        "ok": completed.is_set() or (probe_only and observed["advertising"]),
        "outcome": outcome,
        "ble_name": ble_name,
        "node_id": ident.setup_node_id,
        "has_sdk_token": bool(sdk_token),
        "observed": observed,
    }
    if json_output:
        print(json.dumps(res))
    else:
        print(
            f"[muse-relay pair] outcome={outcome} advertising={observed['advertising']} "
            f"subscribed={observed['subscribed_count']} writes={observed['write_count']}"
        )
    return 0 if res["ok"] else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="Pair macOS muse-notify-relay with Muse app via CoreBluetooth")
    ap.add_argument("--force", action="store_true", help="Re-pair even if pairing.json exists")
    ap.add_argument("--timeout", type=int, default=600, help="Setup window seconds (default 600)")
    ap.add_argument("--tcc-wait", type=float, default=60.0, help="Seconds to wait for macOS Bluetooth TCC approval")
    ap.add_argument("--probe-only", action="store_true", help="Run BLE discovery probe")
    ap.add_argument("--ble-name", default=os.environ.get("MUSE_RELAY_BLE_NAME"),
                    help="Advertised local name (1–8 UTF-8 bytes, macOS default: MG-mac)")
    ap.add_argument("--ble-app", type=Path, default=DEFAULT_BLE_APP, help="Path to MuseBLEPair.app")
    ap.add_argument("--sdk-token-fd", type=int, default=None, help="Private pipe FD from MuseRelayKeychainHelper")
    ap.add_argument("--json", action="store_true", help="Output result as JSON")
    ap.add_argument("--verbose", action="store_true", help="Enable debug logging")
    args = ap.parse_args()
    if args.ble_name is not None and not 1 <= len(args.ble_name.encode("utf-8")) <= 8:
        ap.error("--ble-name must be 1–8 UTF-8 bytes")

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    return run_pair(
        force=args.force,
        timeout_s=max(1, args.timeout),
        probe_only=args.probe_only,
        ble_app=args.ble_app,
        ble_name=args.ble_name,
        json_output=args.json,
        tcc_wait_s=args.tcc_wait,
        sdk_token_fd=args.sdk_token_fd,
    )


if __name__ == "__main__":
    raise SystemExit(main())
