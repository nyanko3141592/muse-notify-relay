"""Exercise the watchdog without controlling any real LaunchAgent."""
import os
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from notify_relay import NotifyRelayController, ensure_service, local_run_completion


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.ctrl = NotifyRelayController(ledger_path=Path(temp.name) / "ledger.json")
        self.control = Mock(return_value=0)
        self.rpc = Mock(return_value={"ok": True, "status": {}})

    def probe(self):
        return ensure_service(Path("test.sock"), self.rpc, control=self.control, sleep=lambda _: None)

    def test_run_timestamp_is_optional_and_scoped(self):
        home = self.ctrl.ledger.path.parent
        with patch.dict(os.environ, {"T3CODE_HOME": str(home)}):
            self.assertIsNone(local_run_completion("thread", "run"))
            db = home / "userdata/statev2.sqlite"
            db.parent.mkdir()
            conn = sqlite3.connect(db)
            self.addCleanup(conn.close)
            self.assertIsNone(local_run_completion("thread", "run"))
            conn.execute("CREATE TABLE orchestration_v2_projection_runs(thread_id, run_id, completed_at)")
            conn.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('thread','run','2026-12-29T01:00:00Z')")
            conn.commit()
            self.assertIsNone(local_run_completion("other", "run"))
            self.assertIsNone(local_run_completion("thread", "other"))
            self.assertEqual(local_run_completion("thread", "run"), "2026-12-29T01:00:00Z")

    def test_healthy_or_starting(self):
        self.rpc.side_effect = [TimeoutError(), {"ok": True, "status": {}}]
        self.assertEqual(self.probe()["state"], "healthy")
        self.assertEqual(self.control.call_count, 1)
        self.rpc.assert_called_with(Path("test.sock"), {"op": "status"}, 2.0)

    def test_unloaded(self):
        self.control.side_effect = [113, 0, 0]
        report = self.probe()
        self.assertEqual(report["state"], "recovered")
        self.assertEqual(report["actions"], ["bootstrap"])
        self.assertEqual(self.control.call_args_list[1].args[0], "bootstrap")
        self.assertTrue(self.control.call_args_list[1].args[1].startswith("gui/"))

    def test_hung_or_invalid_socket(self):
        self.rpc.side_effect = [TimeoutError(), ValueError(), None, {"ok": True, "status": {}}]
        report = self.probe()
        self.assertEqual(report["state"], "recovered")
        self.assertEqual(report["reason"], "socket_unresponsive")
        self.control.assert_any_call("kickstart", "-k", report["target"])

    def test_failed_bootstrap(self):
        self.control.side_effect = [113, 5, 113]
        self.assertEqual(self.probe()["exitCode"], 5)
        self.rpc.assert_not_called()

    def test_no_false_success(self):
        self.rpc.return_value = {"ok": False}
        self.assertEqual(self.probe()["state"], "failed")

    @patch("notify_relay.ensure_service")
    def test_audit_and_dry_run(self, probe):
        self.ctrl.reconcile_once(dry_run=True, check_service=True)
        self.ctrl.reconcile_once()
        probe.assert_not_called()
        self.ctrl.socket_rpc = self.rpc
        for state in ("healthy", "recovered", "failed"):
            probe.return_value = {"state": state}
            result = self.ctrl.reconcile_once(check_service=True)
            self.assertEqual(result["ok"], state != "failed")
            self.assertEqual(result["serviceHealth"]["state"], state)
        self.rpc.assert_called_once()
        history = self.ctrl.ledger.load()["serviceRecoveries"]
        self.assertEqual([r["state"] for r in history], ["recovered", "failed"])
        self.assertEqual(history[0]["notice"], "pending")


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.now = 1000
        self.rpc = Mock(return_value={"ok": True, "deliveryState": "sent_acked"})
        self.show = {"threadId": "t", "latestRunId": "r", "status": "completed"}
        self.ctrl = NotifyRelayController(ledger_path=self.root / "ledger.json",
            socket_rpc=self.rpc, t3_show_runner=lambda _: self.show.copy(), clock=lambda: self.now)
        self.ids = dict(task_id="task", thread_id="t", run_id="r")
        self.sid = "11111111-1111-4111-8111-111111111111"

    def register(self, **args):
        result = self.ctrl.register_dispatch(**self.ids, origin_session_id=self.sid,
            work_dir=str(self.root), progress_path="journal.md", **args)
        self.assertTrue(result["ok"])
        return result["dispatch"]

    def test_identity_and_duplicate_registration(self):
        self.assertEqual(self.ctrl.register_dispatch(**self.ids)["error"], "missing_originSessionId")
        self.register()
        before = self.ctrl.ledger.load()
        self.assertEqual(self.ctrl.register_dispatch(**dict(self.ids, task_id="other"),
            origin_session_id=self.sid)["error"], "run_already_registered")
        self.assertEqual(before, self.ctrl.ledger.load())
        for key in ("latestRunId", "threadId"):
            value = self.show.pop(key)
            self.assertEqual(self.ctrl.verify_and_relay(**self.ids)["outcome"], "t3_query_failed")
            self.show[key] = value
        self.show["latestRun"] = {"runId": "other"}
        self.assertEqual(self.ctrl.verify_and_relay(**self.ids)["outcome"], "t3_query_failed")
        self.rpc.assert_not_called()

    def test_ordinal_and_directory_permissions(self):
        self.root.chmod(0o750)
        self.ids["run_id"] = "run:thread:t:ordinal:3"
        self.register()
        self.ctrl.reconcile_once(dry_run=True)
        self.assertEqual(self.root.stat().st_mode & 0o777, 0o750)
        self.ids["run_id"] = "run:thread:t:ordinal:2"
        self.assertEqual(self.ctrl.register_dispatch(**self.ids, origin_session_id=self.sid)["error"],
                         "stale_run_ordinal")
        self.assertEqual(self.ctrl.ledger.load()["latestTaskRun"]["task"], "run:thread:t:ordinal:3")

    def test_stale_candidate_and_late_local_edits(self):
        self.register()
        artifact = self.root / "old"
        artifact.write_text("old")
        os.utime(artifact, (10, 10))
        self.show["completedAt"] = "2020-01-01T00:00:00Z"
        (self.root / "journal.md").write_text("after completion")
        result = self.ctrl.submit_candidate(**self.ids, claimed_status="completed", artifacts=[str(artifact)])
        self.assertEqual(result["category"], "証拠未確認")
        self.show.pop("completedAt")
        result = self.ctrl.verify_and_relay(**self.ids, progress_override=str(self.root / "missing"))
        self.assertEqual(result["category"], "完了")
        (self.root / "journal.md").unlink()
        self.assertEqual(self.ctrl.verify_and_relay(**self.ids)["category"], "完了")
        self.assertEqual(self.rpc.call_count, 2)

    def test_outage_batch_and_stale_retry_snapshot(self):
        self.rpc.return_value = {"ok": False, "deliveryState": "socket_unavailable"}
        for n in range(3):
            self.ids.update(task_id=f"task{n}", run_id=f"r{n}")
            self.show["latestRunId"] = self.ids["run_id"]
            self.register()
            (self.root / "journal.md").write_text("fresh")
            self.ctrl.verify_and_relay(**self.ids)
        for _ in range(4):
            self.now += 100
            self.assertEqual(len(self.ctrl.reconcile_once()["retriedEvents"]), 3)
        self.now += 100
        self.rpc.return_value = {"ok": True, "deliveryState": "sent_acked"}
        self.rpc.reset_mock()
        self.assertEqual(len(self.ctrl.reconcile_once()["retriedEvents"]), 3)
        for event in self.ctrl.ledger.load()["events"].values():
            self.assertEqual(event["delivery"]["attempts"], 1)
            self.ctrl._attempt_deliver(event["dedupKey"], event["eventRefId"], event["category"])
        self.assertEqual(self.rpc.call_count, 3)

    def test_simultaneous_watcher_and_reconcile(self):
        self.register()
        (self.root / "journal.md").write_text("fresh")
        barrier = Barrier(2, timeout=5)
        attempt = self.ctrl._attempt_deliver

        def simultaneous(*args):
            barrier.wait()
            return attempt(*args)

        self.ctrl._attempt_deliver = simultaneous
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda source: self.ctrl.verify_and_relay(
                **self.ids, source=source)["outcome"], ["dispatch_watcher", "reconcile"]))
        self.assertCountEqual(results, ["sent_acked", "duplicate_suppressed"])
        self.rpc.assert_called_once()

    def test_pending_downgrade_rechecked_before_retry(self):
        self.register()
        self.rpc.return_value = {"ok": False, "deliveryState": "not_connected"}
        first = self.ctrl.verify_and_relay(**self.ids)
        (self.root / "journal.md").write_text("fresh")
        self.now += 100
        self.rpc.return_value = {"ok": True, "deliveryState": "sent_acked"}
        self.ctrl.reconcile_once()
        self.assertEqual(self.rpc.call_count, 2)
        self.assertEqual(self.rpc.call_args.args[1]["category"], "完了")
        self.assertEqual(self.ctrl.show_event(first["eventRefId"])["event"]["delivery"]["state"],
                         "superseded_evidence")
        self.assertEqual(self.ctrl.list_pending()["unsentCount"], 0)

    def test_probe_never_replayed(self):
        self.ids.update(task_id="step4-verify-123", thread_id="mcp:step4-live-verify",
                        run_id="run:step4-live-verify:123")
        self.show.update(threadId=self.ids["thread_id"], latestRunId=self.ids["run_id"])
        self.assertTrue(self.ctrl.register_dispatch(**self.ids, assigned_provider="verify-probe",
            assigned_model="verify-probe", origin_channel="verify-live", work_dir=str(self.root))["ok"])
        (self.root / "PROGRESS.md").write_text("probe")
        self.rpc.return_value = {"ok": False, "deliveryState": "not_connected"}
        self.ctrl.verify_and_relay(**self.ids)
        self.now += 100
        self.ctrl.reconcile_once()
        self.rpc.assert_called_once()


if __name__ == "__main__":
    unittest.main()
