"""Local-only HTTP console for user-bound browser sessions, REPL runs and two-layer logs."""

from __future__ import annotations

import base64
import binascii
import json
import logging
import os
import platform
import re
import subprocess
import sys
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlsplit

from . import __version__
from .accounts import Account, load_accounts_file, match_accounts_identifiers, parse_accounts, parse_accounts_bytes, parse_identifier_rows_bytes, parse_identifier_rows_text, save_accounts_file
from .action_assets import ActionAssetError, ActionAssetsService, MAX_UPLOAD_BYTES
from .config import (
    DEFAULT_ALLOWED_DOMAINS,
    AllowedDomainsError,
    Settings,
    normalize_allowed_domains,
    target_domain_pattern,
    update_target_config,
    validate_target_url,
)
from .llm import LlmConfigError, LlmError, public_llm_config, test_llm_config, update_llm_config
from .planner import load_planner_config
from .atomic_actions import public_atomic_action
from .runner import OperationRunner
from .standard_actions import load_standard_library
from .simulation import SimulationError, SimulationService
from .resident import ResidentError, ResidentService
from .store import Store, now_iso
from .worker_client import WorkerCallError, WorkerClient

LOGGER = logging.getLogger("test_assistant.server")
MAX_BODY_BYTES = 8_000_000
MAX_IMPORT_FILE_BYTES = 5_000_000
def _read_log_tail(path: Path, max_lines: int = 160, max_chars: int = 24000) -> str:
    try:
        with path.open("rb") as handle:
            handle.seek(0, os.SEEK_END)
            size = handle.tell()
            handle.seek(max(0, size - 65536))
            text = handle.read().decode("utf-8", errors="replace")
    except OSError:
        return ""
    lines = text.splitlines()[-max_lines:]
    return "\n".join(lines)[-max_chars:]


CONTENT_TYPES = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json; charset=utf-8"}


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class _FileSettings:
    """LLM settings are stored in config.local.json; SQLite fallback is not used here."""

    def get_setting(self, key: str) -> None:
        return None

    def set_setting(self, key: str, value: str) -> None:
        return None

    def delete_setting(self, key: str) -> None:
        return None


class Application:
    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self._config_file_lock = threading.Lock()
        self.store = Store(settings.db_path)
        self.standard_sync_error: str | None = None
        try:
            self.sync_standard_library()
        except Exception as error:
            self.standard_sync_error = str(error)[:500]
            LOGGER.warning("standard action library unavailable: %s", self.standard_sync_error)
        bundled_node = getattr(settings, "bundle_root", settings.repo_root) / "runtime" / ("node.exe" if os.name == "nt" else "node")
        self.assets = ActionAssetsService(self.store, settings, node_executable=str(bundled_node) if bundled_node.is_file() else None)
        self.runtime_file = settings.data_dir / "runtime.local.json"
        max_browsers = settings.max_browsers
        if not getattr(settings, "max_browsers_explicit", True):
            saved = self._read_saved_max_browsers()
            if saved is not None:
                max_browsers = saved
        self.max_browsers = max_browsers
        accounts = load_accounts_file(settings.accounts_file)
        LOGGER.info(
            "startup version=%s target=%s data_dir=%s accounts=%d max_browsers=%d headless=%s login=%s",
            __version__, settings.target_url, settings.data_dir, len(accounts), max_browsers, settings.headless, settings.login is not None,
        )
        self.worker = WorkerClient(
            settings.worker_entry,
            cwd=settings.repo_root,
            node=str(bundled_node) if bundled_node.is_file() else None,
            env={
                "TEST_ASSISTANT_MAX_BROWSERS": str(max_browsers),
                "TEST_ASSISTANT_ARTIFACT_DIR": str(settings.artifact_dir),
                "TEST_ASSISTANT_HEADLESS": "1" if settings.headless else "0",
            },
        )
        try:
            self.worker.start()
        except Exception as error:
            LOGGER.error("Worker startup failed: %s", error)
            raise
        self.runner = OperationRunner(settings, self.store, self.worker, accounts)
        self.runner.set_max_browsers(max_browsers)
        self.simulations = SimulationService(settings, self.store, self.runner, assets=self.assets)
        self.residents = ResidentService(self.simulations, self.store, self.runner, set_max_browsers=self.update_max_browsers)
        self.base_url = ""
        self.web_dir = Path(__file__).resolve().parent / "web"

    def sync_standard_library(self) -> dict[str, Any]:
        path = self.settings.standard_actions_file
        if path is None:
            raise FileNotFoundError("未配置标准动作库文件")
        if not path.is_file():
            raise FileNotFoundError(f"找不到标准动作库文件：{path}")
        library = load_standard_library(path)
        meta = self.store.import_standard_library(library, source_file=str(path))
        self.standard_sync_error = None
        LOGGER.info("standard action library synced: %s actions, sha256=%s", meta["actionCount"], str(meta["sourceSha256"])[:12])
        return meta

    def _read_saved_max_browsers(self) -> int | None:
        try:
            data = json.loads(self.runtime_file.read_text(encoding="utf-8"))
            value = data.get("maxBrowsers") if isinstance(data, dict) else None
            if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 64:
                return value
        except (OSError, ValueError):
            pass
        return None

    def _save_runtime_settings(self) -> None:
        try:
            self.runtime_file.parent.mkdir(parents=True, exist_ok=True)
            self.runtime_file.write_text(json.dumps({"maxBrowsers": self.max_browsers}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
        except OSError:
            LOGGER.warning("failed to persist runtime settings", exc_info=True)

    def update_max_browsers(self, value: Any) -> dict[str, Any]:
        if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > 64:
            raise ValueError("maxBrowsers 必须是 1 到 64 的整数")
        try:
            self.worker.call("pool.setMaxSessions", {"maxSessions": value}, timeout=5)
        except WorkerCallError as error:
            raise RuntimeError(f"{error.code}: {error.message}") from error
        self.max_browsers = value
        self.runner.set_max_browsers(value)
        self._save_runtime_settings()
        return {"maxBrowsers": value, "headless": self.settings.headless}

    def _diagnostic_logs(self) -> tuple[Path, list[dict[str, Any]]]:
        home = (os.environ.get("TEST_ASSISTANT_HOME") or "").strip()
        base = Path(home).expanduser() if home else self.settings.data_dir.parent
        candidates: list[tuple[str, Path]] = [("桌面 / 后端日志", base / "backend.log")]
        launcher = (os.environ.get("TEST_ASSISTANT_LAUNCHER_LOG") or "").strip()
        if launcher:
            candidates.append(("启动器日志", Path(launcher)))
        else:
            fallback = Path(os.environ.get("TEMP") or os.environ.get("TMP") or ".") / "UserOperationAssistant-launcher.log"
            if fallback.is_file():
                candidates.append(("启动器日志", fallback))
        logs: list[dict[str, Any]] = []
        for label, path in candidates:
            exists = path.is_file()
            logs.append({"label": label, "path": str(path), "exists": exists, "tail": _read_log_tail(path) if exists else ""})
        return base, logs

    def diagnostics(self) -> dict[str, Any]:
        worker_view: dict[str, Any] = {"ok": False, "error": ""}
        try:
            pong = self.worker.call("ping", {}, timeout=3)
            if isinstance(pong, dict):
                worker_view = {"ok": True, "protocolVersion": pong.get("protocolVersion"), "pid": pong.get("pid"), "pool": pong.get("pool")}
            else:
                worker_view = {"ok": False, "error": "Worker ping 返回了无效结果"}
        except Exception as error:
            worker_view = {"ok": False, "error": str(error)[:500]}
        browser_view: dict[str, Any] | None = None
        browser_error = ""
        try:
            result = self.worker.call("diagnostics.browser", {}, timeout=5)
            if isinstance(result, dict):
                browser_view = {
                    "found": bool(result.get("found")),
                    "executable": result.get("executable"),
                    "checked": result.get("checked") if isinstance(result.get("checked"), list) else [],
                    "headless": bool(result.get("headless")),
                    "source": result.get("source"),
                }
            else:
                browser_error = "Worker 返回了无效的浏览器探测结果"
        except Exception as error:
            browser_error = str(error)[:500]
        browser_hint = ""
        if browser_view is not None and browser_view["found"] is False:
            browser_hint = "未找到 Chrome / Edge 浏览器：请安装 Google Chrome 或 Microsoft Edge，或设置环境变量 TEST_ASSISTANT_CHROME_PATH 指向 chrome.exe / msedge.exe 后重启应用。"
        elif browser_error:
            browser_hint = "无法检查浏览器：" + browser_error
        base, logs = self._diagnostic_logs()
        return {
            "version": __version__, "time": now_iso(), "platform": sys.platform, "platformRelease": platform.release(),
            "machine": platform.machine(), "python": platform.python_version(), "targetUrl": self.settings.target_url,
            "allowedDomains": list(self.settings.custom_allowed_domains),
            "dataDir": str(self.settings.data_dir), "accountsCount": len(self.runner.accounts_private()),
            "maxBrowsers": self.runner.max_browsers, "headless": self.settings.headless, "loginEnabled": self.settings.login is not None,
            "worker": worker_view, "browser": browser_view, "browserError": browser_error, "browserHint": browser_hint,
            "logDirectory": str(base), "logs": logs,
        }

    def open_logs_folder(self) -> dict[str, Any]:
        base, _logs = self._diagnostic_logs()
        folder = base if base.is_dir() else base.parent
        try:
            folder.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            return {"ok": False, "path": str(folder), "error": str(error)[:300]}
        try:
            if os.name == "nt":
                os.startfile(str(folder))  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                subprocess.Popen(["open", str(folder)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                subprocess.Popen(["xdg-open", str(folder)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            LOGGER.info("opened diagnostics folder: %s", folder)
            return {"ok": True, "path": str(folder)}
        except OSError as error:
            LOGGER.warning("failed to open diagnostics folder %s: %s", folder, error)
            return {"ok": False, "path": str(folder), "error": str(error)[:300]}

    def health(self) -> dict[str, Any]:
        try:
            pong = self.worker.call("ping", {}, timeout=3)
            worker_info: dict[str, Any] = {"ok": True, "result": pong}
        except WorkerCallError as error:
            worker_info = {"ok": False, "error": {"code": error.code, "message": error.message}}
        return {"ok": bool(worker_info["ok"]), "service": "test-assistant", "version": __version__, "time": now_iso(), "worker": worker_info}

    def llm_public(self) -> dict[str, Any]:
        public = public_llm_config(load_planner_config(self.settings.repo_root))
        configured = public["apiKeyConfigured"] and bool(public["baseUrl"]) and bool(public["model"])
        return {"configured": configured, **public}

    def update_llm_settings(self, payload: dict[str, Any]) -> None:
        with self._config_file_lock:
            update_llm_config(_FileSettings(), payload, config_path=self.settings.repo_root / "config.local.json")

    def _active_target_blockers(self) -> list[str]:
        try:
            runtime_tasks = self.store.active_runtime_tasks()
            runs = self.store.list_runs(200)
        except Exception as error:
            LOGGER.exception("failed to inspect active tasks before target update")
            raise RuntimeError("无法确认是否有运行中任务，请稍后重试") from error
        blockers: list[str] = []
        for item in runtime_tasks:
            if isinstance(item, dict):
                blockers.append(str(item.get("title") or item.get("id") or "运行中任务"))
            else:
                blockers.append(str(item))
        for run in runs:
            if isinstance(run, dict) and run.get("status") in {"queued", "running"}:
                blockers.append(str(run.get("title") or run.get("runId") or "运行中任务"))
        return blockers

    def update_target_url(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("请求体必须是 JSON 对象")
        value = validate_target_url(payload.get("targetUrl"))
        allowed: tuple[str, ...] | None = None
        if "allowedDomains" in payload:
            allowed = normalize_allowed_domains(payload.get("allowedDomains"))
        with self._config_file_lock:
            blockers = self._active_target_blockers()
            if blockers:
                names = "、".join(dict.fromkeys(blockers))[:200]
                raise RuntimeError("存在运行中的任务，暂时不能修改目标地址：" + names)
            update_target_config(self.settings.repo_root, value, allowed_domains=allowed)
            previous = self.settings
            custom = allowed if allowed is not None else previous.custom_allowed_domains
            patterns = tuple(dict.fromkeys((*DEFAULT_ALLOWED_DOMAINS, *custom, target_domain_pattern(value))))
            updated = replace(
                previous,
                target_url=value,
                allowed_domains=patterns,
                custom_allowed_domains=custom,
                target_url_source="runtime",
            )
            self.settings = updated
            self.runner.settings = updated
            self.simulations.settings = updated
            try:
                self.runner.close_all_sessions()
            except Exception as error:
                LOGGER.exception("failed to close browser sessions after target update")
                raise RuntimeError(f"目标地址已保存，但关闭已有浏览器会话失败：{error}") from error
            remaining = self.runner.list_sessions()
            if remaining:
                LOGGER.error("browser sessions still open after target update: %s", len(remaining))
                raise RuntimeError("目标地址已保存，但仍有浏览器会话未能关闭，请稍后重试")
            LOGGER.info("target url updated and existing browser sessions closed")
            return {"targetUrl": updated.target_url, "allowedDomains": list(updated.custom_allowed_domains), "loginEnabled": updated.login is not None}

    def test_llm_connection(self) -> dict[str, Any]:
        return test_llm_config(load_planner_config(self.settings.repo_root))

    def accounts_payload(self) -> dict[str, Any]:
        accounts = [{**item, "eligible": True} for item in self.runner.accounts_public()]
        return {
            "accounts": accounts,
            "sessions": self.runner.list_sessions(),
            "targetUrl": self.settings.target_url,
            "allowedDomains": list(self.settings.custom_allowed_domains),
            "llm": self.llm_public(),
            "dwell": self.settings.dwell,
            "maxBrowsers": self.runner.max_browsers,
            "headless": self.settings.headless,
            "loginEnabled": self.settings.login is not None,
            "accountsFile": str(self.settings.accounts_file),
        }

    def close(self) -> None:
        self.residents.close()
        self.simulations.shutdown()
        self.worker.stop()


class AssistantHttpServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], app: Application) -> None:
        self.app = app
        super().__init__(server_address, RequestHandler)


RUN_RE = re.compile(r"^/api/runs/([A-Za-z0-9_-]+)$")
SIM_RUN_RE = re.compile(r"^/api/sim/runs/([A-Za-z0-9_-]+)$")
RESIDENT_RUN_RE = re.compile(r"^/api/resident/runs/([A-Za-z0-9_-]+)$")
RESIDENT_AUDIT_RE = re.compile(r"^/api/resident/runs/([A-Za-z0-9_-]+)/audit$")
RESIDENT_CONTROL_RE = re.compile(r"^/api/resident/runs/([A-Za-z0-9_-]+)/(pause|resume|stop)$")
RESIDENT_ACCOUNT_RESUME_RE = re.compile(r"^/api/resident/runs/([A-Za-z0-9_-]+)/accounts/([^/]+)/resume$")
SIM_AUDIT_RE = re.compile(r"^/api/sim/runs/([A-Za-z0-9_-]+)/audit$")
SIM_EXPORT_RE = re.compile(r"^/api/sim/runs/([A-Za-z0-9_-]+)/report/export$")
SIM_CONTROL_RE = re.compile(r"^/api/sim/runs/([A-Za-z0-9_-]+)/(pause|resume|stop|skip)$")
SIM_PRESET_RE = re.compile(r"^/api/sim/presets/([A-Za-z0-9_-]+)$")
ATOMIC_ACTION_RE = re.compile(r"^/api/atomic-actions/([A-Za-z0-9_-]+)$")
SESSION_RE = re.compile(r"^/api/sessions/([^/]+)$")
ACCOUNT_RE = re.compile(r"^/api/accounts/([^/]+)$")
ACTION_ASSET_MACRO_RE = re.compile(r"^/api/action-assets/macros/([^/]+)$")
ACTION_ASSET_MODULE_RE = re.compile(r"^/api/action-assets/modules/([^/]+)$")
ACTION_ASSET_IMPORT_PREVIEW_RE = re.compile(r"^/api/action-assets/import/([^/]+)/preview$")
ACTION_ASSET_IMPORT_APPLY_RE = re.compile(r"^/api/action-assets/import/([^/]+)/apply$")
ACTION_ASSET_VERSION_RESTORE_RE = re.compile(r"^/api/action-assets/versions/([^/]+)/restore$")


class RequestHandler(BaseHTTPRequestHandler):
    server_version = "OperationMVP/0.1"
    protocol_version = "HTTP/1.1"

    @property
    def app(self) -> Application:
        return self.server.app  # type: ignore[attr-defined]

    def log_message(self, format: str, *args: Any) -> None:
        LOGGER.debug("http: " + format, *args)

    def _send_bytes(self, status: int, body: bytes, content_type: str, extra_headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for key, value in (extra_headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def _send_json(self, status: int, payload: Any) -> None:
        self._send_bytes(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def _send_redirect(self, location: str, status: int = 308) -> None:
        self.send_response(status)
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()

    def _error(self, status: int, code: str, message: str) -> None:
        self._send_json(status, {"error": {"code": code, "message": message}})

    def _read_json(self) -> dict[str, Any]:
        raw_length = self.headers.get("Content-Length", "0")
        try:
            length = int(raw_length)
        except ValueError as error:
            raise ApiError(400, "INVALID_CONTENT_LENGTH", "Content-Length 无效") from error
        if length < 0 or length > MAX_BODY_BYTES:
            raise ApiError(413, "BODY_TOO_LARGE", "请求体过大")
        raw = self.rfile.read(length) if length > 0 else b""
        if raw.strip() == b"":
            return {}
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise ApiError(400, "INVALID_JSON", "请求体必须是合法 JSON") from error
        if not isinstance(parsed, dict):
            raise ApiError(400, "INVALID_BODY", "请求体必须是 JSON 对象")
        return parsed

    def _read_raw_bytes(self, max_bytes: int, *, allow_empty: bool = False) -> bytes:
        raw_length = self.headers.get("Content-Length")
        if raw_length is None or raw_length.strip() == "":
            if allow_empty:
                length = 0
            else:
                raise ApiError(400, "INVALID_UPLOAD", "缺少 Content-Length 或上传内容")
        else:
            try:
                length = int(raw_length)
            except ValueError as error:
                raise ApiError(400, "INVALID_CONTENT_LENGTH", "Content-Length 无效") from error
        if length < 0:
            raise ApiError(400, "INVALID_CONTENT_LENGTH", "Content-Length 无效")
        if length == 0:
            if allow_empty:
                return b""
            raise ApiError(400, "INVALID_UPLOAD", "上传内容为空")
        if length > max_bytes:
            self.close_connection = True
            raise ApiError(413, "BODY_TOO_LARGE", f"上传数据包超过 {max_bytes // (1024 * 1024)} MiB 上限")
        data = self.rfile.read(length)
        if len(data) != length:
            raise ApiError(400, "INVALID_UPLOAD", "上传内容不完整")
        return data

    def _dispatch_write(self, method: str) -> None:
        try:
            if method == "POST":
                self._handle_post()
            elif method == "PUT":
                self._handle_put()
            else:
                self._handle_delete()
        except ApiError as error:
            self._error(error.status, error.code, error.message)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception:
            LOGGER.exception("unhandled %s error", method)
            try:
                self._error(500, "INTERNAL_ERROR", "服务内部错误")
            except OSError:
                pass

    def do_GET(self) -> None:
        try:
            self._handle_get()
        except ApiError as error:
            self._error(error.status, error.code, error.message)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception:
            LOGGER.exception("unhandled GET error")
            try:
                self._error(500, "INTERNAL_ERROR", "服务内部错误")
            except OSError:
                pass

    def do_POST(self) -> None:
        self._dispatch_write("POST")

    def do_PUT(self) -> None:
        self._dispatch_write("PUT")

    def do_DELETE(self) -> None:
        self._dispatch_write("DELETE")

    def _handle_get(self) -> None:
        parsed = urlsplit(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        if path in {"/console", "/console.html"} or path.startswith("/console/"):
            self._send_redirect("/")
            return
        if path == "/api/health":
            health = self.app.health()
            self._send_json(200 if health["ok"] else 503, health)
            return
        if path == "/api/diagnostics":
            self._send_json(200, self.app.diagnostics())
            return
        if path == "/api/accounts":
            self._send_json(200, self.app.accounts_payload())
            return
        if path == "/api/settings/llm":
            self._send_json(200, self.app.llm_public())
            return
        if path == "/api/standard-actions":
            try:
                limit = int(query.get("limit", ["30"])[0])
                offset = int(query.get("offset", ["0"])[0])
            except ValueError as error:
                raise ApiError(400, "INVALID_PAGINATION", "limit 和 offset 必须是整数") from error
            if limit < 1 or limit > 200 or offset < 0:
                raise ApiError(400, "INVALID_PAGINATION", "limit 必须为 1–200，offset 必须为非负整数")
            payload = self.app.store.list_standard_actions(
                q=query.get("q", [""])[0], nature=query.get("nature", [""])[0],
                action_type=query.get("type", [""])[0], module=query.get("module", [""])[0], limit=limit, offset=offset,
            )
            payload["syncError"] = self.app.standard_sync_error
            self._send_json(200, payload)
            return
        if path == "/api/sim/catalog":
            self._send_json(200, self.app.simulations.catalog())
            return
        if path == "/api/action-assets":
            self._send_json(200, self.app.assets.overview())
            return
        if path == "/api/action-assets/versions":
            self._send_json(200, self.app.assets.versions())
            return
        if path == "/api/action-assets/dictionary":
            flat_query = {key: values[0] for key, values in query.items() if values}
            try:
                payload = self.app.assets.dictionary(flat_query)
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        if path == "/api/action-assets/format":
            self._send_json(200, self.app.assets.format_info())
            return
        if path == "/api/action-assets/sample":
            try:
                sample_body, sample_name = self.app.assets.sample_pack()
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_bytes(200, sample_body, "application/zip", {"Content-Disposition": f'attachment; filename="{sample_name}"'})
            return
        asset_macro = ACTION_ASSET_MACRO_RE.match(path)
        if asset_macro:
            try:
                payload = self.app.assets.macro_detail(unquote(asset_macro.group(1)))
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        asset_preview = ACTION_ASSET_IMPORT_PREVIEW_RE.match(path)
        if asset_preview:
            try:
                payload = self.app.assets.preview(unquote(asset_preview.group(1)), query.get("mode", ["replace_all"])[0])
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        if path == "/api/sim/settings":
            self._send_json(200, {"policy": self.app.simulations.get_policy()})
            return
        if path == "/api/sim/presets":
            self._send_json(200, {"presets": self.app.simulations.list_presets()})
            return
        if path == "/api/resident/runs":
            try:
                limit = int(query.get("limit", ["50"])[0])
            except ValueError as error:
                raise ApiError(400, "INVALID_LIMIT", "limit 必须是整数") from error
            self._send_json(200, {"runs": self.app.residents.list(max(1, min(limit, 200)))})
            return
        if path == "/api/resident/active":
            active = self.app.store.active_resident_run()
            snapshot = None
            if active is not None:
                try:
                    snapshot = self.app.residents.snapshot(active["id"])
                except LookupError:
                    snapshot = None
            self._send_json(200, snapshot if snapshot is not None else {"run": None})
            return
        resident_audit = RESIDENT_AUDIT_RE.match(path)
        if resident_audit:
            try:
                payload = self.app.residents.audit(resident_audit.group(1))
            except LookupError as error:
                raise ApiError(404, "RESIDENT_RUN_NOT_FOUND", str(error)) from error
            self._send_json(200, payload)
            return
        resident_match = RESIDENT_RUN_RE.match(path)
        if resident_match:
            try:
                snapshot = self.app.residents.snapshot(resident_match.group(1))
            except LookupError as error:
                raise ApiError(404, "RESIDENT_RUN_NOT_FOUND", str(error)) from error
            self._send_json(200, snapshot)
            return
        if path == "/api/sim/runs":
            try:
                limit = int(query.get("limit", ["20"])[0])
            except ValueError as error:
                raise ApiError(400, "INVALID_LIMIT", "limit 必须是整数") from error
            self._send_json(200, {"runs": self.app.simulations.list(max(1, min(limit, 100)))})
            return
        export_match = SIM_EXPORT_RE.match(path)
        if export_match:
            fmt = query.get("format", ["json"])[0]
            try:
                body, content_type, filename = self.app.simulations.export_report(export_match.group(1), fmt)
            except LookupError as error:
                raise ApiError(404, "SIM_RUN_NOT_FOUND", str(error)) from error
            except SimulationError as error:
                raise ApiError(400, "INVALID_SIM_EXPORT", str(error)) from error
            self._send_bytes(200, body, content_type)
            return
        audit_match = SIM_AUDIT_RE.match(path)
        if audit_match:
            try:
                payload = self.app.simulations.audit(audit_match.group(1))
            except LookupError as error:
                raise ApiError(404, "SIM_RUN_NOT_FOUND", str(error)) from error
            self._send_json(200, payload)
            return
        sim_match = SIM_RUN_RE.match(path)
        if sim_match:
            try:
                snapshot = self.app.simulations.get(sim_match.group(1))
            except LookupError as error:
                raise ApiError(404, "SIM_RUN_NOT_FOUND", str(error)) from error
            self._send_json(200, snapshot)
            return
        if path == "/api/atomic-actions":
            try:
                limit = int(query.get("limit", ["300"])[0])
            except ValueError as error:
                raise ApiError(400, "INVALID_LIMIT", "limit 必须是整数") from error
            self._send_json(200, {"atoms": [public_atomic_action(atom) for atom in self.app.store.list_atomic_actions(limit)]})
            return
        if path == "/api/runs":
            user_id = query.get("userId", [None])[0]
            try:
                limit = int(query.get("limit", ["50"])[0])
            except ValueError as error:
                raise ApiError(400, "INVALID_LIMIT", "limit 必须是整数") from error
            self._send_json(200, {"runs": self.app.store.list_runs(limit, user_id=user_id)})
            return
        if path == "/api/actions":
            user_id = query.get("userId", [None])[0]
            if not user_id:
                raise ApiError(400, "MISSING_USER", "缺少 userId")
            try:
                limit = int(query.get("limit", ["200"])[0])
            except ValueError as error:
                raise ApiError(400, "INVALID_LIMIT", "limit 必须是整数") from error
            self._send_json(200, {"userId": user_id, "actions": self.app.store.list_user_actions(user_id, limit)})
            return
        match = RUN_RE.match(path)
        if match:
            detail = self.app.store.get_run_detail(match.group(1))
            if detail is None:
                raise ApiError(404, "RUN_NOT_FOUND", "未找到该运行")
            self._send_json(200, detail)
            return
        if path == "/favicon.ico":
            self._send_bytes(204, b"", "image/x-icon")
            return
        self._serve_static(path)

    def _handle_post(self) -> None:
        path = urlsplit(self.path).path
        if path == "/api/action-assets/import/validate":
            data = self._read_raw_bytes(MAX_UPLOAD_BYTES, allow_empty=True)
            raw_name = self.headers.get("X-Filename") or "action-pack.zip"
            try:
                filename = unquote(raw_name)
            except Exception:
                filename = "action-pack.zip"
            self._send_json(200, self.app.assets.validate_upload(data, filename))
            return
        asset_apply = ACTION_ASSET_IMPORT_APPLY_RE.match(path)
        if asset_apply:
            body = self._read_json()
            try:
                payload = self.app.assets.apply(unquote(asset_apply.group(1)), body)
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        if path == "/api/action-assets/modules":
            body = self._read_json()
            try:
                payload = self.app.assets.create_module(body)
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(201, payload)
            return
        asset_restore = ACTION_ASSET_VERSION_RESTORE_RE.match(path)
        if asset_restore:
            body = self._read_json()
            try:
                payload = self.app.assets.restore(unquote(asset_restore.group(1)), body)
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        if path == "/api/diagnostics/open-logs":
            self._read_json()
            self._send_json(200, self.app.open_logs_folder())
            return
        if path == "/api/sim/presets":
            body = self._read_json()
            try:
                preset = self.app.simulations.create_preset(body)
            except SimulationError as error:
                raise ApiError(400, "INVALID_SIM_PRESET", str(error)) from error
            self._send_json(201, {"preset": preset, "presets": self.app.simulations.list_presets()})
            return
        if path == "/api/resident/runs":
            body = self._read_json()
            try:
                snapshot = self.app.residents.start(body)
            except ResidentError as error:
                raise ApiError(400, "INVALID_RESIDENT", str(error)) from error
            except (ValueError, RuntimeError) as error:
                raise ApiError(409, "RESIDENT_START_FAILED", str(error)) from error
            self._send_json(202, snapshot)
            return
        resident_control = RESIDENT_CONTROL_RE.match(path)
        if resident_control:
            body = self._read_json()
            resident_id, action = resident_control.group(1), resident_control.group(2)
            try:
                if action == "pause":
                    snapshot = self.app.residents.pause(resident_id)
                elif action == "resume":
                    snapshot = self.app.residents.resume(resident_id)
                else:
                    snapshot = self.app.residents.stop(resident_id)
            except LookupError as error:
                raise ApiError(404, "RESIDENT_RUN_NOT_FOUND", str(error)) from error
            except ResidentError as error:
                raise ApiError(400, "INVALID_RESIDENT_CONTROL", str(error)) from error
            self._send_json(200, snapshot)
            return
        resident_account = RESIDENT_ACCOUNT_RESUME_RE.match(path)
        if resident_account:
            self._read_json()
            resident_id, user_id = resident_account.group(1), unquote(resident_account.group(2))
            try:
                snapshot = self.app.residents.resume_account(resident_id, user_id)
            except LookupError as error:
                raise ApiError(404, "RESIDENT_RUN_NOT_FOUND", str(error)) from error
            except ResidentError as error:
                raise ApiError(400, "INVALID_RESIDENT_ACCOUNT", str(error)) from error
            except KeyError as error:
                raise ApiError(404, "ACCOUNT_NOT_FOUND", "账号清单中没有该用户") from error
            self._send_json(200, snapshot)
            return
        if path == "/api/sim/runs":
            body = self._read_json()
            try:
                snapshot = self.app.simulations.start(body)
            except SimulationError as error:
                raise ApiError(400, "INVALID_SIMULATION", str(error)) from error
            self._send_json(202, snapshot)
            return
        sim_control = SIM_CONTROL_RE.match(path)
        if sim_control:
            body = self._read_json()
            sim_id, action = sim_control.group(1), sim_control.group(2)
            try:
                if action == "pause":
                    snapshot = self.app.simulations.pause(sim_id)
                elif action == "resume":
                    snapshot = self.app.simulations.resume(sim_id, body)
                elif action == "stop":
                    snapshot = self.app.simulations.stop(sim_id)
                else:
                    snapshot = self.app.simulations.skip(sim_id, body)
            except LookupError as error:
                raise ApiError(404, "SIM_RUN_NOT_FOUND", str(error)) from error
            except SimulationError as error:
                raise ApiError(400, "INVALID_SIMULATION_CONTROL", str(error)) from error
            self._send_json(200, snapshot)
            return
        if path == "/api/standard-actions/sync":
            self._read_json()
            try:
                meta = self.app.sync_standard_library()
            except FileNotFoundError as error:
                raise ApiError(404, "STANDARD_SOURCE_MISSING", str(error)) from error
            except ValueError as error:
                raise ApiError(422, "INVALID_STANDARD_LIBRARY", str(error)) from error
            except Exception as error:
                LOGGER.warning("standard action library sync failed: %s", str(error)[:300])
                raise ApiError(500, "STANDARD_SYNC_FAILED", "同步标准动作库失败：" + str(error)[:300]) from error
            self._send_json(200, {"library": meta, "syncError": None})
            return
        if path == "/api/settings/llm/test":
            self._read_json()
            try:
                result = self.app.test_llm_connection()
            except LlmConfigError as error:
                raise ApiError(400, "INVALID_LLM_CONFIG", str(error)) from error
            except LlmError as error:
                status = 400 if error.code == "LLM_NOT_CONFIGURED" else 502
                raise ApiError(status, error.code, error.message) from error
            self._send_json(200, result)
            return
        if path == "/api/runs/atomic":
            body = self._read_json()
            try:
                batch = self.app.runner.start_atomic_runs(body.get("userIds"), body.get("atomIds"), title=body.get("title"), count=body.get("count"))
            except KeyError as error:
                raise ApiError(404, "ACCOUNT_NOT_FOUND", "账号清单中没有该用户") from error
            except LookupError as error:
                raise ApiError(404, "ATOM_NOT_FOUND", str(error)) from error
            except ValueError as error:
                raise ApiError(400, "INVALID_ATOMIC_RUN", str(error)) from error
            self._send_json(202, batch)
            return
        if path == "/api/accounts":
            body = self._read_json()
            raw_user = body.get("userId")
            if not isinstance(raw_user, str) or raw_user.strip() == "" or len(raw_user.strip()) > 256:
                raise ApiError(400, "INVALID_ACCOUNT", "账号必须是非空字符串且不超过 256 字符")
            user_id = raw_user.strip()
            raw_role = body.get("role")
            if raw_role is not None and not isinstance(raw_role, str):
                raise ApiError(400, "INVALID_ACCOUNT", "角色必须是字符串")
            role = (raw_role or "").strip() or "未指定"
            if len(role) > 256:
                raise ApiError(400, "INVALID_ACCOUNT", "角色名称过长")
            raw_name = body.get("displayName")
            if raw_name is not None and not isinstance(raw_name, str):
                raise ApiError(400, "INVALID_ACCOUNT", "姓名必须是字符串")
            display_name = (raw_name or "").strip()
            if len(display_name) > 256:
                raise ApiError(400, "INVALID_ACCOUNT", "姓名过长")
            raw_password = body.get("password")
            if raw_password is not None and not isinstance(raw_password, str):
                raise ApiError(400, "INVALID_ACCOUNT", "密码必须是字符串")
            password = raw_password.strip() if isinstance(raw_password, str) and raw_password.strip() != "" else None
            account = Account(user_id=user_id, role=role, display_name=display_name, password=password)
            try:
                self.app.runner.add_account(account)
                save_accounts_file(self.app.settings.accounts_file, self.app.runner.accounts_private())
            except ValueError as error:
                if "账号已存在" in str(error):
                    raise ApiError(409, "ACCOUNT_EXISTS", str(error)) from error
                raise ApiError(400, "INVALID_ACCOUNT", str(error)) from error
            self._send_json(201, self.app.accounts_payload())
            return
        if path == "/api/accounts/match":
            body = self._read_json()
            try:
                if "content" in body:
                    content = body.get("content")
                    if not isinstance(content, str) or content.strip() == "":
                        raise ApiError(400, "INVALID_ACCOUNTS", "账号名单内容不能为空")
                    if len(content.encode("utf-8")) > MAX_IMPORT_FILE_BYTES:
                        raise ApiError(413, "FILE_TOO_LARGE", "文件不能超过 5 MB")
                    rows = parse_identifier_rows_text(content)
                else:
                    filename = body.get("filename")
                    raw_encoded = body.get("contentBase64")
                    if not isinstance(filename, str) or filename.strip() == "":
                        raise ApiError(400, "INVALID_FILE", "缺少文件名")
                    if not isinstance(raw_encoded, str) or raw_encoded.strip() == "":
                        raise ApiError(400, "INVALID_FILE", "缺少文件内容")
                    encoded = "".join(raw_encoded.split())
                    if len(encoded) > MAX_IMPORT_FILE_BYTES * 4 // 3 + 8:
                        raise ApiError(413, "FILE_TOO_LARGE", "文件不能超过 5 MB")
                    try:
                        data = base64.b64decode(encoded, validate=True)
                    except (binascii.Error, ValueError) as error:
                        raise ApiError(400, "INVALID_FILE", "文件内容不是有效的 Base64") from error
                    if len(data) > MAX_IMPORT_FILE_BYTES:
                        raise ApiError(413, "FILE_TOO_LARGE", "文件不能超过 5 MB")
                    rows = parse_identifier_rows_bytes(data, Path(filename.strip()).name)
                result = match_accounts_identifiers(self.app.runner.accounts_private(), rows)
            except ValueError as error:
                raise ApiError(400, "INVALID_ACCOUNTS", str(error)) from error
            self._send_json(200, result)
            return
        if path == "/api/accounts/import":
            body = self._read_json()
            filename = body.get("filename")
            raw_encoded = body.get("contentBase64")
            if not isinstance(filename, str) or filename.strip() == "":
                raise ApiError(400, "INVALID_FILE", "缺少文件名")
            if not isinstance(raw_encoded, str) or raw_encoded.strip() == "":
                raise ApiError(400, "INVALID_FILE", "缺少文件内容")
            encoded = "".join(raw_encoded.split())
            if len(encoded) > MAX_IMPORT_FILE_BYTES * 4 // 3 + 8:
                raise ApiError(413, "FILE_TOO_LARGE", "文件不能超过 5 MB")
            try:
                data = base64.b64decode(encoded, validate=True)
            except (binascii.Error, ValueError) as error:
                raise ApiError(400, "INVALID_FILE", "文件内容不是有效的 Base64") from error
            if len(data) > MAX_IMPORT_FILE_BYTES:
                raise ApiError(413, "FILE_TOO_LARGE", "文件不能超过 5 MB")
            try:
                accounts = parse_accounts_bytes(data, Path(filename.strip()).name)
                self.app.runner.replace_accounts(accounts)
                save_accounts_file(self.app.settings.accounts_file, accounts)
            except ValueError as error:
                raise ApiError(400, "INVALID_ACCOUNTS", str(error)) from error
            self._send_json(200, self.app.accounts_payload())
            return
        if path == "/api/sessions":
            body = self._read_json()
            user_id = body.get("userId")
            if not isinstance(user_id, str) or user_id.strip() == "":
                raise ApiError(400, "INVALID_USER", "userId 必须是非空字符串")
            try:
                session = self.app.runner.open_logged_in_session(user_id)
            except KeyError as error:
                raise ApiError(404, "ACCOUNT_NOT_FOUND", "账号清单中没有该用户") from error
            except RuntimeError as error:
                raise ApiError(409, "SESSION_OPEN_FAILED", str(error)) from error
            self._send_json(200, session)
            return
        if path == "/api/runs/batch":
            body = self._read_json()
            user_ids = body.get("userIds")
            title = body.get("title")
            goal = body.get("goal")
            steps = body.get("steps")
            if goal is None and steps is None and isinstance(body.get("code"), str):
                steps = [{"title": title if isinstance(title, str) else "执行 REPL 脚本", "code": body["code"]}]
            try:
                if goal is not None:
                    batch = self.app.runner.start_batch_runs(user_ids, title, goal=goal)
                else:
                    batch = self.app.runner.start_batch_runs(user_ids, title, steps)
            except KeyError as error:
                raise ApiError(404, "ACCOUNT_NOT_FOUND", "账号清单中没有该用户") from error
            except ValueError as error:
                raise ApiError(400, "INVALID_BATCH", str(error)) from error
            self._send_json(202, batch)
            return
        if path == "/api/runs":
            body = self._read_json()
            user_id = body.get("userId")
            if not isinstance(user_id, str) or user_id.strip() == "":
                raise ApiError(400, "INVALID_USER", "userId 必须是非空字符串")
            title = body.get("title")
            goal = body.get("goal")
            steps = body.get("steps")
            if goal is None and steps is None and isinstance(body.get("code"), str):
                steps = [{"title": title if isinstance(title, str) else "执行 REPL 脚本", "code": body["code"]}]
            try:
                if goal is not None:
                    run = self.app.runner.start_run(user_id, title, goal=goal)
                else:
                    run = self.app.runner.start_run(user_id, title, steps)
            except KeyError as error:
                raise ApiError(404, "ACCOUNT_NOT_FOUND", "账号清单中没有该用户") from error
            except ValueError as error:
                raise ApiError(400, "INVALID_RUN", str(error)) from error
            self._send_json(202, run)
            return
        raise ApiError(404, "NOT_FOUND", "接口不存在")

    def _handle_put(self) -> None:
        path = urlsplit(self.path).path
        if path == "/api/action-assets/modules/order":
            body = self._read_json()
            try:
                payload = self.app.assets.reorder_modules(body)
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        asset_module = ACTION_ASSET_MODULE_RE.match(path)
        if asset_module:
            body = self._read_json()
            try:
                payload = self.app.assets.update_module(unquote(asset_module.group(1)), body)
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        if path == "/api/sim/settings":
            body = self._read_json()
            try:
                policy = self.app.simulations.update_policy(body)
            except SimulationError as error:
                raise ApiError(400, "INVALID_SIM_SETTINGS", str(error)) from error
            self._send_json(200, {"policy": policy})
            return
        if path == "/api/settings/runtime":
            body = self._read_json()
            try:
                updated = self.app.update_max_browsers(body.get("maxBrowsers"))
            except ValueError as error:
                raise ApiError(400, "INVALID_RUNTIME", str(error)) from error
            except RuntimeError as error:
                raise ApiError(409, "RUNTIME_UPDATE_FAILED", str(error)) from error
            self._send_json(200, updated)
            return
        if path == "/api/settings/target":
            body = self._read_json()
            try:
                updated = self.app.update_target_url(body)
            except AllowedDomainsError as error:
                raise ApiError(400, "INVALID_ALLOWED_DOMAINS", str(error)) from error
            except ValueError as error:
                raise ApiError(400, "INVALID_TARGET_URL", str(error)) from error
            except RuntimeError as error:
                raise ApiError(409, "TARGET_UPDATE_FAILED", str(error)) from error
            self._send_json(200, updated)
            return
        if path == "/api/settings/llm":
            body = self._read_json()
            try:
                self.app.update_llm_settings(body)
            except LlmConfigError as error:
                raise ApiError(400, "INVALID_LLM_CONFIG", str(error)) from error
            self._send_json(200, self.app.llm_public())
            return
        if path == "/api/accounts":
            body = self._read_json()
            content = body.get("content")
            if not isinstance(content, str):
                raise ApiError(400, "INVALID_ACCOUNTS", "content 必须是账号清单文本")
            try:
                accounts = parse_accounts(content)
                self.app.runner.replace_accounts(accounts)
                save_accounts_file(self.app.settings.accounts_file, accounts)
            except ValueError as error:
                raise ApiError(400, "INVALID_ACCOUNTS", str(error)) from error
            self._send_json(200, self.app.accounts_payload())
            return
        raise ApiError(404, "NOT_FOUND", "接口不存在")

    def _handle_delete(self) -> None:
        path = urlsplit(self.path).path
        asset_module = ACTION_ASSET_MODULE_RE.match(path)
        if asset_module:
            try:
                payload = self.app.assets.delete_module(unquote(asset_module.group(1)))
            except ActionAssetError as error:
                raise ApiError(error.status, error.code, error.message) from error
            self._send_json(200, payload)
            return
        preset_match = SIM_PRESET_RE.match(path)
        if preset_match:
            deleted = self.app.simulations.delete_preset(preset_match.group(1))
            if not deleted:
                raise ApiError(404, "SIM_PRESET_NOT_FOUND", "未找到模拟预设")
            self._send_json(200, {"deleted": True, "presets": self.app.simulations.list_presets()})
            return
        account_match = ACCOUNT_RE.match(path)
        if account_match:
            user_id = unquote(account_match.group(1))
            try:
                self.app.runner.remove_account(user_id)
            except KeyError as error:
                raise ApiError(404, "ACCOUNT_NOT_FOUND", "账号清单中没有该用户") from error
            except ValueError as error:
                raise ApiError(409, "ACCOUNT_IN_USE", str(error)) from error
            except RuntimeError as error:
                raise ApiError(409, "ACCOUNT_DELETE_FAILED", str(error)) from error
            try:
                save_accounts_file(self.app.settings.accounts_file, self.app.runner.accounts_private())
            except OSError:
                LOGGER.exception("failed to persist account removal for %s", user_id)
                raise ApiError(500, "ACCOUNT_SAVE_FAILED", "账号已从当前列表移除，但写入账号文件失败") from None
            self._send_json(200, self.app.accounts_payload())
            return
        atom_match = ATOMIC_ACTION_RE.match(path)
        if atom_match:
            atom_id = atom_match.group(1)
            if self.app.store.delete_atomic_action(atom_id):
                self._send_json(200, {"deleted": True, "id": atom_id})
            else:
                raise ApiError(404, "ATOM_NOT_FOUND", "未找到原子动作")
            return
        match = SESSION_RE.match(path)
        if match:
            user_id = unquote(match.group(1))
            try:
                closed = self.app.runner.close_session(user_id)
            except RuntimeError as error:
                raise ApiError(409, "SESSION_CLOSE_FAILED", str(error)) from error
            self._send_json(200, {"closed": closed, "userId": user_id})
            return
        raise ApiError(404, "NOT_FOUND", "接口不存在")

    def _serve_static(self, path: str) -> None:
        web_dir = self.app.web_dir.resolve()
        if path in {"/", "/index.html", "/actions", "/actions/", "/audit", "/audit/"}:
            relative = "index.html"
        elif path in {"/demo/expense", "/demo-expense.html"}:
            relative = "demo-expense.html"
        elif path in {"/write-lab", "/write-lab.html"}:
            relative = "write-lab.html"
        else:
            relative = path.lstrip("/")
        if relative == "" or ".." in Path(relative).parts or "/" in relative or "\\" in relative:
            raise ApiError(404, "NOT_FOUND", "页面不存在")
        file_path = (web_dir / relative).resolve()
        if not file_path.is_file() or file_path.suffix.lower() not in CONTENT_TYPES:
            raise ApiError(404, "NOT_FOUND", "页面不存在")
        self._send_bytes(200, file_path.read_bytes(), CONTENT_TYPES[file_path.suffix.lower()])


def create_server(settings: Settings) -> tuple[AssistantHttpServer, Application]:
    app = Application(settings)
    try:
        server = AssistantHttpServer((settings.host, settings.port), app)
    except Exception:
        app.close()
        raise
    actual_port = int(server.server_address[1])
    display_host = "127.0.0.1" if settings.host in {"127.0.0.1", "localhost"} else f"[{settings.host}]"
    app.base_url = f"http://{display_host}:{actual_port}"
    app.simulations.write_lab_url = app.base_url + "/write-lab"
    return server, app
