"""Exercise the watchdog without controlling any real LaunchAgent."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from notify_relay import NotifyRelayController, ensure_service


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.ctrl = NotifyRelayController(ledger_path=Path(temp.name) / "ledger.json")
        self.control = Mock(return_value=0)
        self.rpc = Mock(return_value={"ok": True, "status": {}})

    def probe(self):
        return ensure_service(Path("test.sock"), self.rpc, control=self.control, sleep=lambda _: None)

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
        for state in ("healthy", "recovered", "failed"):
            probe.return_value = {"state": state}
            result = self.ctrl.reconcile_once(check_service=True)
            self.assertEqual(result["ok"], state != "failed")
            self.assertEqual(result["serviceHealth"]["state"], state)
        self.assertEqual(self.ctrl.ledger.load()["serviceRecoveries"],
                         [{"state": "recovered"}, {"state": "failed"}])


if __name__ == "__main__":
    unittest.main()
