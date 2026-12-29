"""Exercise the watchdog without controlling any real LaunchAgent."""
import os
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


if __name__ == "__main__":
    unittest.main()
