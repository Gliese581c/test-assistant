"""Bootstrap the real NSIS installer and optionally install a verified update after the old app exits."""

from __future__ import annotations

import ctypes
import json
import os
import re
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Sequence

APP_TITLE = "用户操作模拟台"
APP_EXE = "用户操作模拟台.exe"
INNER_NAME = "TestAssistant-Setup-inner.exe"
EXPECTED_VERSION_NAME = "expected-version.txt"
STATUS_FILE_NAME = "install-status.json"
UNINSTALL_KEY = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\UserOperationAssistant"
DEFAULT_WAIT_PID_TIMEOUT_MS = 90_000
SYNCHRONIZE = 0x00100000
WAIT_OBJECT_0 = 0x00000000
WAIT_TIMEOUT = 0x00000102
WAIT_FAILED = 0xFFFFFFFF
ERROR_INVALID_PARAMETER = 87
VERSION_RE = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$")


class WrapperArgumentError(ValueError):
    """Raised when update-helper arguments are incomplete or unsafe."""


@dataclass(frozen=True)
class WrapperArgs:
    update_mode: bool
    wait_pid: int | None
    status_file: Path | None
    relaunch_temp: Path | None
    inner_args: list[str]


def bundle_root() -> Path:
    return Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _safe_absolute_path(value: str, flag: str) -> Path:
    if not value or "\x00" in value:
        raise WrapperArgumentError(f"{flag} 路径为空或包含非法字符")
    candidate = Path(value)
    if not candidate.is_absolute():
        raise WrapperArgumentError(f"{flag} 必须是绝对路径")
    return candidate


def parse_wrapper_args(argv: Sequence[str]) -> WrapperArgs:
    """Strip updater-only flags and validate them; all other arguments are forwarded unchanged to inner NSIS."""
    wait_pid: int | None = None
    status_file: Path | None = None
    relaunch_temp: Path | None = None
    seen: set[str] = set()
    inner_args: list[str] = []
    for arg in argv:
        text = str(arg)
        if text.startswith("--wait-pid="):
            if "wait-pid" in seen:
                raise WrapperArgumentError("--wait-pid 重复")
            seen.add("wait-pid")
            raw = text[len("--wait-pid="):]
            if not raw.isascii() or not raw.isdigit() or int(raw) <= 0 or int(raw) > 0xFFFFFFFF:
                raise WrapperArgumentError("--wait-pid 必须是正整数 PID")
            wait_pid = int(raw)
        elif text.startswith("--status-file="):
            if "status-file" in seen:
                raise WrapperArgumentError("--status-file 重复")
            seen.add("status-file")
            path = _safe_absolute_path(text[len("--status-file="):], "--status-file")
            if path.name.lower() != STATUS_FILE_NAME:
                raise WrapperArgumentError("--status-file 文件名必须是 install-status.json")
            status_file = path
        elif text.startswith("--relaunch-temp="):
            if "relaunch-temp" in seen:
                raise WrapperArgumentError("--relaunch-temp 重复")
            seen.add("relaunch-temp")
            relaunch_temp = _safe_absolute_path(text[len("--relaunch-temp="):], "--relaunch-temp")
        else:
            inner_args.append(text)
    update_mode = bool(seen)
    if update_mode:
        if wait_pid is None:
            raise WrapperArgumentError("更新模式缺少 --wait-pid")
        if status_file is None:
            raise WrapperArgumentError("更新模式缺少 --status-file")
        if "/S" not in inner_args:
            inner_args.append("/S")
    return WrapperArgs(update_mode=update_mode, wait_pid=wait_pid, status_file=status_file, relaunch_temp=relaunch_temp, inner_args=inner_args)


def read_expected_version(bundle: Path) -> str:
    path = Path(bundle) / EXPECTED_VERSION_NAME
    try:
        raw = path.read_text(encoding="utf-8-sig")
    except OSError as error:
        raise ValueError("无法读取 expected-version.txt") from error
    lines = [line.strip() for line in raw.splitlines() if line.strip()]
    if len(lines) != 1 or VERSION_RE.fullmatch(lines[0]) is None:
        raise ValueError("expected-version.txt 必须恰含一行稳定的 X.Y.Z 版本")
    return lines[0]


def build_bundle_env(base_env: dict[str, str], bundle: Path) -> dict[str, str]:
    env = dict(base_env)
    env["TEMP"] = str(bundle)
    env["TMP"] = str(bundle)
    return env


def resolve_clean_temp(relaunch_temp: Path | None, base_env: dict[str, str]) -> str:
    if relaunch_temp is not None and relaunch_temp.is_dir():
        return str(relaunch_temp)
    local_app_data = base_env.get("LOCALAPPDATA", "")
    if local_app_data:
        candidate = Path(local_app_data) / "Temp"
        if candidate.is_dir():
            return str(candidate)
    return tempfile.gettempdir()


def build_relaunch_env(base_env: dict[str, str], relaunch_temp: Path | None) -> dict[str, str]:
    """Environment for the newly launched app: never point TEMP/TMP back at this PyInstaller bundle."""
    env = dict(base_env)
    clean_temp = resolve_clean_temp(relaunch_temp, base_env)
    env["TEMP"] = clean_temp
    env["TMP"] = clean_temp
    for key in ("_MEIPASS2", "PYINSTALLER_RESET_ENVIRONMENT"):
        env.pop(key, None)
    return env


def write_status(path: Path, payload: dict[str, Any]) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + ".tmp")
        temporary.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, path)
    except OSError:
        pass


def _status_payload(state: str, ok: bool, code: str, message: str, *, expected_version: str | None, wait_pid: int | None, inner_exit_code: int | None = None, installed_version: str | None = None, installed_path: str | None = None) -> dict[str, Any]:
    return {
        "state": state,
        "ok": ok,
        "code": code,
        "message": message,
        "expectedVersion": expected_version,
        "pid": wait_pid,
        "innerExitCode": inner_exit_code,
        "installedVersion": installed_version,
        "installedPath": installed_path,
        "updatedAt": utc_now(),
    }


def _show_message_box(message: str, title: str = APP_TITLE) -> None:
    try:
        ctypes.windll.user32.MessageBoxW(0, str(message), title, 0x10)
    except Exception:
        pass


def _wait_for_windows_pid(pid: int, timeout_ms: int) -> bool:
    """Return True when the process exited before the timeout; False on wait timeout; raise OSError on API failure."""
    if os.name != "nt":
        raise OSError("Windows process wait is unavailable on this platform")
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    handle = kernel32.OpenProcess(SYNCHRONIZE, False, int(pid))
    if not handle:
        error = ctypes.get_last_error()
        if error == ERROR_INVALID_PARAMETER:
            return True
        raise OSError(error, "OpenProcess failed")
    try:
        result = int(kernel32.WaitForSingleObject(handle, int(timeout_ms)))
        if result == WAIT_OBJECT_0:
            return True
        if result == WAIT_TIMEOUT:
            return False
        raise OSError(getattr(ctypes, "get_last_error", lambda: -1)(), "WaitForSingleObject failed")
    finally:
        kernel32.CloseHandle(handle)


def read_registry_install() -> dict[str, str]:
    import winreg  # Available on Windows only; imported lazily so helper tests can import this module anywhere.

    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, UNINSTALL_KEY) as key:
        display_version, _ = winreg.QueryValueEx(key, "DisplayVersion")
        install_location, _ = winreg.QueryValueEx(key, "InstallLocation")
    return {"display_version": str(display_version), "install_location": str(install_location)}


def installed_launcher(install_location: str) -> Path | None:
    if not isinstance(install_location, str) or not install_location.strip() or "\x00" in install_location:
        return None
    location = Path(install_location)
    if not location.is_absolute():
        return None
    candidate = location / APP_EXE
    try:
        return candidate if candidate.is_file() else None
    except OSError:
        return None


def verify_install(display_version: str | None, install_location: str | None, expected_version: str) -> tuple[bool, str, Path | None]:
    if not isinstance(display_version, str) or display_version.strip() != expected_version:
        return False, "VERSION_MISMATCH", None
    executable = installed_launcher(install_location or "")
    if executable is None:
        return False, "INSTALL_EXE_MISSING", None
    return True, "SUCCESS", executable


def _launch_installed(executable: Path, env: dict[str, str]) -> subprocess.Popen:
    return subprocess.Popen([str(executable)], env=env, cwd=str(Path(executable).parent), shell=False, close_fds=True)


def _best_effort_old_relaunch(read_install_fn: Callable[[], dict[str, str]], launch_fn: Callable[[Path, dict[str, str]], Any], base_env: dict[str, str], relaunch_temp: Path | None) -> bool:
    try:
        info = read_install_fn()
        executable = installed_launcher(info.get("install_location", ""))
        if executable is None:
            return False
        launch_fn(executable, build_relaunch_env(base_env, relaunch_temp))
        return True
    except Exception:
        return False


def run_update(bundle: Path, parsed: WrapperArgs, *, expected_version: str | None = None, wait_pid_fn: Callable[[int, int], bool] | None = None,
               run_fn: Callable[..., Any] = subprocess.run, read_install_fn: Callable[[], dict[str, str]] | None = None,
               launch_fn: Callable[[Path, dict[str, str]], Any] | None = None, message_box: Callable[[str], None] | None = None,
               base_env: dict[str, str] | None = None) -> int:
    """Execute update mode with injectable OS operations; returns process-style exit code."""
    if not parsed.update_mode or parsed.wait_pid is None or parsed.status_file is None:
        raise WrapperArgumentError("run_update requires parsed update arguments")
    status_path = parsed.status_file
    wait_pid_fn = wait_pid_fn or _wait_for_windows_pid
    read_install_fn = read_install_fn or read_registry_install
    launch_fn = launch_fn or _launch_installed
    message_box = message_box or _show_message_box
    base_env = dict(os.environ if base_env is None else base_env)
    bundle = Path(bundle)
    inner = bundle / INNER_NAME
    wait_pid = parsed.wait_pid
    resolved_expected: str | None = expected_version

    def fail(code: str, message: str, exit_code: int, *, relaunch_old: bool = False, inner_exit_code: int | None = None, installed_version: str | None = None, installed_path: str | None = None) -> int:
        write_status(status_path, _status_payload("failed", False, code, message, expected_version=resolved_expected, wait_pid=wait_pid, inner_exit_code=inner_exit_code, installed_version=installed_version, installed_path=installed_path))
        relaunched = _best_effort_old_relaunch(read_install_fn, launch_fn, base_env, parsed.relaunch_temp) if relaunch_old else False
        hint = "\n\n用户数据未被删除。" + ("已尝试重新启动原程序。" if relaunched else "")
        try:
            message_box(f"更新未完成（错误码：{code}）。\n\n{message}{hint}\n\n状态文件：{status_path}")
        except Exception:
            pass
        return exit_code

    try:
        resolved_expected = expected_version if expected_version is not None else read_expected_version(bundle)
        if VERSION_RE.fullmatch(resolved_expected) is None:
            raise ValueError("invalid expected version")
    except Exception:
        return fail("INVALID_EXPECTED_VERSION", "安装包缺少有效的目标版本信息，无法执行更新。", 4)
    if not inner.is_file():
        return fail("INNER_MISSING", "安装包内层安装程序缺失，请重新下载完整安装包。", 2)

    write_status(status_path, _status_payload("waiting", False, "WAITING_FOR_EXIT", "正在等待旧应用退出。", expected_version=resolved_expected, wait_pid=wait_pid))
    try:
        exited = bool(wait_pid_fn(wait_pid, DEFAULT_WAIT_PID_TIMEOUT_MS))
    except Exception as error:
        return fail("WAIT_PID_FAILED", f"无法等待旧应用退出：{error}", 5)
    if not exited:
        return fail("WAIT_PID_TIMEOUT", "旧应用在等待期限内未退出，未执行安装。请手动关闭后重试。", 5)

    write_status(status_path, _status_payload("installing", False, "INSTALLING", "正在安装更新。", expected_version=resolved_expected, wait_pid=wait_pid))
    inner_env = build_bundle_env(base_env, bundle)
    try:
        completed = run_fn([str(inner), *parsed.inner_args], env=inner_env, check=False, shell=False)
    except OSError as error:
        return fail("INSTALLER_LAUNCH_FAILED", f"无法启动安装程序：{error}", 3, relaunch_old=True)
    return_code = int(completed.returncode if completed.returncode is not None else -1)
    if return_code != 0:
        return fail("INSTALLER_FAILED", f"安装程序返回非零退出码：{return_code}。", 1, relaunch_old=True, inner_exit_code=return_code)

    try:
        info = read_install_fn()
    except Exception as error:
        return fail("REGISTRY_READ_FAILED", f"无法读取安装结果：{error}", 1, relaunch_old=False, inner_exit_code=return_code)
    display_version = str(info.get("display_version", ""))
    install_location = str(info.get("install_location", ""))
    valid, verify_code, executable = verify_install(display_version, install_location, resolved_expected)
    if not valid or executable is None:
        message = "安装后版本校验未通过。" if verify_code == "VERSION_MISMATCH" else "安装后未找到启动程序。"
        return fail(verify_code, message, 1, relaunch_old=True, inner_exit_code=return_code, installed_version=display_version)
    relaunch_env = build_relaunch_env(base_env, parsed.relaunch_temp)
    try:
        launch_fn(executable, relaunch_env)
    except Exception as error:
        return fail("RELAUNCH_FAILED", f"更新已安装但无法启动新版本：{error}", 1, relaunch_old=False, inner_exit_code=return_code, installed_version=display_version, installed_path=str(executable))
    write_status(status_path, _status_payload("success", True, "SUCCESS", "更新已安装并已启动新版本。", expected_version=resolved_expected, wait_pid=wait_pid, inner_exit_code=return_code, installed_version=display_version, installed_path=str(executable)))
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    bundle = bundle_root()
    arguments = list(sys.argv[1:] if argv is None else argv)
    try:
        parsed = parse_wrapper_args(arguments)
    except WrapperArgumentError as error:
        _show_message_box(f"更新参数无效：{error}")
        return 2
    if parsed.update_mode:
        return run_update(bundle, parsed)
    inner = bundle / INNER_NAME
    if not inner.is_file():
        _show_message_box("安装程序引导文件缺失，请重新下载完整安装包。")
        return 2
    env = build_bundle_env(os.environ.copy(), bundle)
    try:
        completed = subprocess.run([str(inner), *parsed.inner_args], env=env, check=False, shell=False)
    except OSError as error:
        _show_message_box(f"无法启动安装程序：{error}")
        return 3
    return int(completed.returncode or 0)


if __name__ == "__main__":
    raise SystemExit(main())
