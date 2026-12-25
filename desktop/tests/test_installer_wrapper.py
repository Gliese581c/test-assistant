from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "desktop"))
import installer_wrapper as wrapper  # noqa: E402


class WrapperHelpersTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.bundle = self.root / "bundle"
        self.bundle.mkdir()
        (self.bundle / wrapper.INNER_NAME).write_bytes(b"stub")
        (self.bundle / wrapper.EXPECTED_VERSION_NAME).write_text("0.2.0\n", encoding="utf-8")
        self.updates = self.root / "updates"
        self.updates.mkdir()
        self.status = self.updates / wrapper.STATUS_FILE_NAME
        self.temp = self.root / "relaunch-temp"
        self.temp.mkdir()
        self.install_dir = self.root / "install"
        self.install_dir.mkdir()
        self.old_exe = self.install_dir / wrapper.APP_EXE
        self.old_exe.write_bytes(b"old")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_parse_ordinary_args_forwards_unchanged(self) -> None:
        parsed = wrapper.parse_wrapper_args(["/S", "/D=C:\\Custom Dir"])
        self.assertFalse(parsed.update_mode)
        self.assertIsNone(parsed.wait_pid)
        self.assertIsNone(parsed.status_file)
        self.assertEqual(parsed.inner_args, ["/S", "/D=C:\\Custom Dir"])

    def test_parse_update_args_strips_private_flags_and_forces_silent(self) -> None:
        parsed = wrapper.parse_wrapper_args([
            "/S",
            "--wait-pid=4242",
            "--status-file=" + str(self.status),
            "--relaunch-temp=" + str(self.temp),
            "/NCRC",
        ])
        self.assertTrue(parsed.update_mode)
        self.assertEqual(parsed.wait_pid, 4242)
        self.assertEqual(parsed.status_file, self.status)
        self.assertEqual(parsed.relaunch_temp, self.temp)
        self.assertEqual(parsed.inner_args, ["/S", "/NCRC"])
        parsed_no_silent = wrapper.parse_wrapper_args(["--wait-pid=1", "--status-file=" + str(self.status)])
        self.assertEqual(parsed_no_silent.inner_args, ["/S"])

    def test_parse_update_args_rejects_bad_values(self) -> None:
        bad = [
            ["--wait-pid=0", "--status-file=" + str(self.status)],
            ["--wait-pid=abc", "--status-file=" + str(self.status)],
            ["--wait-pid=1", "--status-file=relative/install-status.json"],
            ["--wait-pid=1", "--status-file=" + str(self.root / "other.json")],
            ["--wait-pid=1"],
            ["--wait-pid=1", "--wait-pid=2", "--status-file=" + str(self.status)],
            ["--wait-pid=1", "--status-file=" + str(self.status), "--relaunch-temp=relative"],
            ["--wait-pid=1", "--status-file=" + str(self.status), "--relaunch-temp=/tmp/a\x00b"],
        ]
        for argv in bad:
            with self.subTest(argv=argv), self.assertRaises(wrapper.WrapperArgumentError):
                wrapper.parse_wrapper_args(argv)

    def test_expected_version_strict(self) -> None:
        (self.bundle / wrapper.EXPECTED_VERSION_NAME).write_text("\ufeff0.2.1\r\n", encoding="utf-8")
        self.assertEqual(wrapper.read_expected_version(self.bundle), "0.2.1")
        for bad in ["", "0.2\n", "v0.2.0\n", "0.02.0\n", "0.2.0\nextra\n"]:
            (self.bundle / wrapper.EXPECTED_VERSION_NAME).write_text(bad, encoding="utf-8")
            with self.assertRaises(ValueError):
                wrapper.read_expected_version(self.bundle)
        (self.bundle / wrapper.EXPECTED_VERSION_NAME).unlink()
        with self.assertRaises(ValueError):
            wrapper.read_expected_version(self.bundle)

    def test_environment_helpers_never_use_bundle_temp_for_new_app(self) -> None:
        base = {"TEMP": "old", "TMP": "old", "LOCALAPPDATA": str(self.root / "local"), "_MEIPASS2": "stale"}
        bundle_env = wrapper.build_bundle_env(base, self.bundle)
        self.assertEqual(bundle_env["TEMP"], str(self.bundle))
        self.assertEqual(bundle_env["TMP"], str(self.bundle))
        self.assertEqual(base["TEMP"], "old")
        relaunch = wrapper.build_relaunch_env(base, self.temp)
        self.assertEqual(relaunch["TEMP"], str(self.temp))
        self.assertEqual(relaunch["TMP"], str(self.temp))
        self.assertNotIn("_MEIPASS2", relaunch)
        missing = wrapper.build_relaunch_env(base, self.root / "missing")
        self.assertEqual(missing["TEMP"], wrapper.tempfile.gettempdir())
        local_temp = self.root / "local" / "Temp"
        local_temp.mkdir(parents=True)
        fallback = wrapper.build_relaunch_env(base, self.root / "missing")
        self.assertEqual(fallback["TEMP"], str(local_temp))

    def test_verify_install_requires_version_and_launcher(self) -> None:
        self.assertEqual(wrapper.verify_install("0.2.0", str(self.install_dir), "0.2.0"), (True, "SUCCESS", self.old_exe))
        self.assertEqual(wrapper.verify_install("0.1.0", str(self.install_dir), "0.2.0"), (False, "VERSION_MISMATCH", None))
        self.assertEqual(wrapper.verify_install("0.2.0", str(self.root / "missing"), "0.2.0"), (False, "INSTALL_EXE_MISSING", None))
        self.assertEqual(wrapper.verify_install("0.2.0", "relative", "0.2.0"), (False, "INSTALL_EXE_MISSING", None))

    def _update_args(self):
        return wrapper.parse_wrapper_args([
            "/S", "--wait-pid=4242", "--status-file=" + str(self.status), "--relaunch-temp=" + str(self.temp),
        ])

    @unittest.skipUnless(os.name == "nt", "Windows-only ctypes process wait")
    def test_windows_pid_wait_times_out_for_live_process_and_detects_exit(self) -> None:
        self.assertFalse(wrapper._wait_for_windows_pid(os.getpid(), 10))
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(0.15)"])
        try:
            self.assertTrue(wrapper._wait_for_windows_pid(child.pid, 5000))
        finally:
            child.wait(timeout=5)

    def test_run_update_success_waits_runs_inner_verifies_and_relaunches_cleanly(self) -> None:
        events = []
        def wait_fn(pid, timeout_ms):
            events.append(("wait", pid, timeout_ms))
            return True
        def run_fn(args, **kwargs):
            events.append(("run", list(args), kwargs))
            self.assertFalse(kwargs["shell"])
            self.assertEqual(kwargs["env"]["TEMP"], str(self.bundle))
            self.assertEqual(kwargs["env"]["TMP"], str(self.bundle))
            return SimpleNamespace(returncode=0)
        def read_fn():
            events.append(("registry",))
            return {"display_version": "0.2.0", "install_location": str(self.install_dir)}
        launched = []
        def launch_fn(exe, env):
            events.append(("launch", exe, env))
        messages = []
        code = wrapper.run_update(self.bundle, self._update_args(), wait_pid_fn=wait_fn, run_fn=run_fn, read_install_fn=read_fn, launch_fn=launch_fn, message_box=messages.append, base_env={"TEMP": "caller-temp", "TMP": "caller-temp"})
        self.assertEqual(code, 0)
        self.assertEqual([event[0] for event in events], ["wait", "run", "registry", "launch"])
        self.assertEqual(events[0], ("wait", 4242, wrapper.DEFAULT_WAIT_PID_TIMEOUT_MS))
        self.assertEqual(events[1][1], [str(self.bundle / wrapper.INNER_NAME), "/S"])
        self.assertEqual(events[3][1], self.old_exe)
        self.assertEqual(events[3][2]["TEMP"], str(self.temp))
        self.assertEqual(events[3][2]["TMP"], str(self.temp))
        self.assertEqual(messages, [])
        status = json.loads(self.status.read_text(encoding="utf-8"))
        self.assertEqual((status["state"], status["ok"], status["code"]), ("success", True, "SUCCESS"))
        self.assertEqual(status["expectedVersion"], "0.2.0")
        self.assertEqual(status["installedVersion"], "0.2.0")
        self.assertEqual(status["innerExitCode"], 0)

    def test_run_update_wait_timeout_never_runs_inner_or_relaunches(self) -> None:
        ran = []
        messages = []
        code = wrapper.run_update(self.bundle, self._update_args(), wait_pid_fn=lambda pid, timeout: False, run_fn=lambda *a, **k: ran.append(1), read_install_fn=lambda: {"display_version": "0.1.0", "install_location": str(self.install_dir)}, launch_fn=lambda *a: ran.append(2), message_box=messages.append, base_env={})
        self.assertNotEqual(code, 0)
        self.assertEqual(ran, [])
        self.assertEqual(len(messages), 1)
        status = json.loads(self.status.read_text(encoding="utf-8"))
        self.assertEqual((status["state"], status["ok"], status["code"]), ("failed", False, "WAIT_PID_TIMEOUT"))

    def test_run_update_inner_failure_reports_and_best_effort_relaunches_old(self) -> None:
        launched = []
        messages = []
        code = wrapper.run_update(self.bundle, self._update_args(), wait_pid_fn=lambda pid, timeout: True, run_fn=lambda args, **kwargs: SimpleNamespace(returncode=7), read_install_fn=lambda: {"display_version": "0.1.0", "install_location": str(self.install_dir)}, launch_fn=lambda exe, env: launched.append((exe, env)), message_box=messages.append, base_env={"TEMP": "caller-temp"})
        self.assertEqual(code, 1)
        self.assertEqual([item[0] for item in launched], [self.old_exe])
        self.assertEqual(launched[0][1]["TEMP"], str(self.temp))
        self.assertEqual(len(messages), 1)
        self.assertIn("INSTALLER_FAILED", messages[0])
        self.assertIn("安装程序返回非零退出码：7", messages[0])
        status = json.loads(self.status.read_text(encoding="utf-8"))
        self.assertEqual((status["state"], status["ok"], status["code"], status["innerExitCode"]), ("failed", False, "INSTALLER_FAILED", 7))

    def test_run_update_version_mismatch_fails_without_starting_new_version(self) -> None:
        launched = []
        messages = []
        code = wrapper.run_update(self.bundle, self._update_args(), wait_pid_fn=lambda pid, timeout: True, run_fn=lambda args, **kwargs: SimpleNamespace(returncode=0), read_install_fn=lambda: {"display_version": "0.1.9", "install_location": str(self.install_dir)}, launch_fn=lambda exe, env: launched.append(exe), message_box=messages.append, base_env={})
        self.assertNotEqual(code, 0)
        self.assertEqual(launched, [self.old_exe])  # best-effort old relaunch only
        status = json.loads(self.status.read_text(encoding="utf-8"))
        self.assertEqual((status["state"], status["ok"], status["code"], status["installedVersion"]), ("failed", False, "VERSION_MISMATCH", "0.1.9"))
        self.assertIn("VERSION_MISMATCH", messages[0])

    def test_run_update_invalid_expected_or_missing_inner_fails_before_wait(self) -> None:
        waited = []
        code = wrapper.run_update(self.bundle, self._update_args(), expected_version="bad", wait_pid_fn=lambda *a: waited.append(1) or True, message_box=lambda text: None)
        self.assertNotEqual(code, 0)
        self.assertEqual(waited, [])
        self.assertEqual(json.loads(self.status.read_text(encoding="utf-8"))["code"], "INVALID_EXPECTED_VERSION")
        (self.bundle / wrapper.INNER_NAME).unlink()
        code = wrapper.run_update(self.bundle, self._update_args(), wait_pid_fn=lambda *a: waited.append(1) or True, message_box=lambda text: None)
        self.assertEqual(code, 2)
        self.assertEqual(waited, [])
        self.assertEqual(json.loads(self.status.read_text(encoding="utf-8"))["code"], "INNER_MISSING")


if __name__ == "__main__":
    unittest.main()
