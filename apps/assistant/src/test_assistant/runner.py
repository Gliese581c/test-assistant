"""Multi-user browser operation runner: identity-bound sessions, ad-hoc REPL runs and logs."""

from __future__ import annotations

import json
import logging
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from typing import Any

from .accounts import Account
from .atomic_actions import sample_atomic_actions
from .config import Settings
from .planner import LlmPlanner, load_planner_config
from .store import Store
from .worker_client import WorkerCallError, WorkerClient

LOGGER = logging.getLogger("test_assistant.runner")

# One shared budget for navigation + SPA login-form readiness. Kept below the 120s REPL
# timeout even after the final post-submit login wait (login.timeoutMs default 30s).
LOGIN_FORM_READY_BUDGET_MS = 75_000
LOGIN_FORM_NOT_READY = "LOGIN_FORM_NOT_READY"
_TRANSIENT_LOGIN_ERROR_MARKERS = (
    "page.loadeventfired: timeout",
    "page.readystate:",
    "login_form_not_ready:",
    "cdp connection closed",
    "cdp websocket error",
    "cdp websocket timeout",
    "net::err_timed_out",
    "net::err_connection_timed_out",
)


def is_transient_login_error(message: Any) -> bool:
    """Return True only for pre-submit navigation/form readiness or CDP/network timeouts.

    Authentication failures, CAPTCHA/MFA challenges and permission errors are deliberately
    not retryable, so callers must not replace this allowlist with a generic timeout match.
    """
    if not isinstance(message, str) or not message:
        return False
    text = message.casefold()
    return any(marker in text for marker in _TRANSIENT_LOGIN_ERROR_MARKERS)


@dataclass(frozen=True, slots=True)
class SessionState:
    session_id: str
    user_id: str
    role: str
    headless: bool
    dwell: dict[str, Any] | None

    def public(self) -> dict[str, Any]:
        return {
            "sessionId": self.session_id,
            "userId": self.user_id,
            "role": self.role,
            "headless": self.headless,
            "dwell": self.dwell,
        }


class OperationRunner:
    def __init__(self, settings: Settings, store: Store, worker: WorkerClient, accounts: list[Account]) -> None:
        self.settings = settings
        self.store = store
        self.worker = worker
        self._accounts: dict[str, Account] = {account.user_id: account for account in accounts}
        self.max_browsers = int(settings.max_browsers)
        self._sessions: dict[str, SessionState] = {}
        self._authenticated: set[str] = set()
        self._contexts: dict[str, dict[str, Any]] = {}
        self._session_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self._user_locks: dict[str, threading.Lock] = {}
        self._threads: set[threading.Thread] = set()
        self.worker.set_notification_handler(self._on_notification)

    # -- roster ----------------------------------------------------------------
    def accounts_public(self) -> list[dict[str, Any]]:
        with self._state_lock:
            accounts = list(self._accounts.values())
            sessions = dict(self._sessions)
        result: list[dict[str, Any]] = []
        for account in accounts:
            item = account.public()
            item["hasPassword"] = account.password is not None
            state = sessions.get(account.user_id)
            item["session"] = self._session_public(state) if state is not None else None
            result.append(item)
        return result

    def accounts_private(self) -> list[Account]:
        with self._state_lock:
            return list(self._accounts.values())

    def add_account(self, account: Account) -> None:
        with self._state_lock:
            if account.user_id in self._accounts:
                raise ValueError("账号已存在：" + account.user_id)
            self._accounts[account.user_id] = account

    def remove_account(self, user_id: str) -> None:
        if self._require_account(user_id) is None:  # pragma: no cover - _require_account raises
            return
        lock = self._user_lock(user_id)
        if not lock.acquire(blocking=False):
            raise ValueError("该账号有运行中的任务，请等待完成后再删除")
        try:
            with self._state_lock:
                if user_id not in self._accounts:
                    raise KeyError(user_id)
            active = [run for run in self.store.list_runs(200, user_id=user_id) if run["status"] in {"queued", "running"}]
            if active:
                raise ValueError("该账号有运行中的任务，请等待完成后再删除")
            if self.close_session(user_id):
                LOGGER.info("closed idle session before removing account %s", user_id)
            with self._state_lock:
                self._accounts.pop(user_id, None)
        finally:
            lock.release()

    def set_max_browsers(self, value: int) -> None:
        if isinstance(value, bool) or not isinstance(value, int) or value < 1 or value > 64:
            raise ValueError("并发浏览器数量必须是 1–64 的整数")
        with self._state_lock:
            self.max_browsers = value

    def replace_accounts(self, accounts: list[Account]) -> None:
        with self._state_lock:
            if self._threads:
                raise ValueError("有运行正在执行，暂时不能替换账号清单")
            self._accounts = {account.user_id: account for account in accounts}
        stale = [user_id for user_id in list(self._sessions) if user_id not in self._accounts]
        for user_id in stale:
            self.close_session(user_id)

    def _require_account(self, user_id: str) -> Account:
        with self._state_lock:
            account = self._accounts.get(user_id)
        if account is None:
            raise KeyError(user_id)
        return account

    def _user_lock(self, user_id: str) -> threading.Lock:
        with self._state_lock:
            return self._user_locks.setdefault(user_id, threading.Lock())

    # -- sessions --------------------------------------------------------------
    def _session_public(self, state: SessionState) -> dict[str, Any]:
        with self._state_lock:
            logged_in = state.session_id in self._authenticated
        return {**state.public(), "loggedIn": logged_in}

    def list_sessions(self) -> list[dict[str, Any]]:
        with self._state_lock:
            states = list(self._sessions.values())
        return [self._session_public(state) for state in states]

    def session_for(self, user_id: str) -> dict[str, Any] | None:
        with self._state_lock:
            state = self._sessions.get(user_id)
        return None if state is None else self._session_public(state)

    def open_session(self, user_id: str) -> dict[str, Any]:
        account = self._require_account(user_id)
        with self._session_lock:
            with self._state_lock:
                existing = self._sessions.get(user_id)
            if existing is not None:
                return self._session_public(existing)
            params: dict[str, Any] = {
                "userId": account.user_id,
                "role": account.role,
                "policy": {"allowedDomains": list(self.settings.allowed_domains)},
            }
            if self.settings.dwell is not None:
                params["dwell"] = self.settings.dwell
            try:
                opened = self.worker.call("session.open", params, timeout=self.settings.worker_timeout_seconds)
            except WorkerCallError as error:
                raise RuntimeError(f"{error.code}: {error.message}") from error
            if not isinstance(opened, dict) or not isinstance(opened.get("sessionId"), str):
                raise RuntimeError("Worker returned an invalid session.open result")
            session = SessionState(
                session_id=opened["sessionId"],
                user_id=user_id,
                role=account.role,
                headless=bool(opened.get("headless", True)),
                dwell=opened.get("dwell") if isinstance(opened.get("dwell"), dict) else None,
            )
            with self._state_lock:
                self._sessions[user_id] = session
            return self._session_public(session)

    def open_logged_in_session(self, user_id: str) -> dict[str, Any]:
        """Manually open a session and log it in once when credentials/login are configured."""
        account = self._require_account(user_id)
        with self._user_lock(user_id):
            session = self.open_session(user_id)
            session_id = str(session["sessionId"])
            if not self._needs_login(account, session_id):
                return session
            try:
                result = self.worker.call("repl.eval", {"sessionId": session_id, "code": self._login_code(account)}, timeout=self.settings.worker_timeout_seconds)
                if not isinstance(result, dict) or result.get("ok") is not True:
                    error_text = result.get("error") if isinstance(result, dict) else None
                    raise RuntimeError(str(error_text or "登录失败"))
            except Exception as error:
                message = f"{error.code}: {error.message}" if isinstance(error, WorkerCallError) else str(error)
                message = self._redact_login_error(message, account)
                try:
                    self.close_session(user_id)
                except Exception:
                    LOGGER.exception("failed to close session after login failure for %s", user_id)
                raise RuntimeError("登录失败：" + message) from error
            with self._state_lock:
                self._authenticated.add(session_id)
                state = self._sessions.get(user_id)
            if state is None:
                raise RuntimeError("登录完成后会话已关闭")
            LOGGER.info("opened and logged in session for %s (%s)", user_id, session_id)
            return self._session_public(state)

    def close_session(self, user_id: str) -> bool:
        with self._session_lock:
            with self._state_lock:
                session = self._sessions.get(user_id)
            if session is None:
                return False
            try:
                self.worker.call("session.close", {"sessionId": session.session_id}, timeout=30)
            except WorkerCallError as error:
                if error.code != "SESSION_NOT_FOUND":
                    raise RuntimeError(f"{error.code}: {error.message}") from error
            finally:
                with self._state_lock:
                    self._sessions.pop(user_id, None)
                    self._authenticated.discard(session.session_id)
                self._contexts.pop(session.session_id, None)
            return True

    def park_session(self, user_id: str) -> bool:
        """Release the idle page renderer/REPL child while keeping the logged-in session and its BrowserContext."""
        with self._session_lock:
            with self._state_lock:
                session = self._sessions.get(user_id)
            if session is None:
                return False
            try:
                self.worker.call("session.park", {"sessionId": session.session_id}, timeout=30)
            except WorkerCallError as error:
                if error.code != "SESSION_NOT_FOUND":
                    raise RuntimeError(f"{error.code}: {error.message}") from error
                return False
            return True

    def close_all_sessions(self) -> None:
        for user_id in [item["userId"] for item in self.list_sessions()]:
            try:
                self.close_session(user_id)
            except Exception:
                LOGGER.exception("failed to close session for user %s", user_id)

    # -- runs ------------------------------------------------------------------
    @staticmethod
    def validate_steps(raw: Any) -> list[dict[str, str]]:
        if not isinstance(raw, list) or not raw:
            raise ValueError("steps 必须是非空步骤数组")
        steps: list[dict[str, str]] = []
        for index, item in enumerate(raw, start=1):
            if not isinstance(item, dict):
                raise ValueError(f"第 {index} 个步骤必须是对象")
            title = item.get("title")
            code = item.get("code")
            if not isinstance(title, str) or title.strip() == "" or len(title) > 200:
                raise ValueError(f"第 {index} 个步骤 title 必须是 1 到 200 字的字符串")
            if not isinstance(code, str) or code.strip() == "" or len(code) > 200_000:
                raise ValueError(f"第 {index} 个步骤 code 必须是非空 REPL 脚本且不超过 200000 字符")
            steps.append({"title": title.strip(), "code": code})
        return steps

    def start_run(self, user_id: str, title: Any, steps_raw: Any = None, *, goal: Any = None, max_steps: Any = None) -> dict[str, Any]:
        account = self._require_account(user_id)
        if not isinstance(title, str) or title.strip() == "" or len(title) > 200:
            raise ValueError("title 必须是 1 到 200 字的字符串")
        run_id = "run-" + uuid.uuid4().hex[:16]
        if goal is not None:
            if not isinstance(goal, str) or goal.strip() == "" or len(goal) > 4000:
                raise ValueError("goal 必须是 1 到 4000 字的字符串")
            del max_steps  # legacy parameter; AI planning has no step budget
            config = load_planner_config(self.settings.repo_root)
            if not config.configured:
                raise ValueError("LLM 尚未配置：请在 config.local.json 或 TEST_ASSISTANT_LLM_* 环境变量中配置")
            run = self.store.create_run(run_id, account.user_id, account.role, title.strip())
            thread = threading.Thread(target=self._execute_goal_run, args=(run_id, account, goal.strip()), name="run-" + run_id, daemon=True)
        else:
            steps = self.validate_steps(steps_raw)
            run = self.store.create_run(run_id, account.user_id, account.role, title.strip())
            thread = threading.Thread(target=self._execute_run, args=(run_id, account, steps), name="run-" + run_id, daemon=True)
        with self._state_lock:
            self._threads.add(thread)
        thread.start()
        return run

    def _login_code(self, account: Account) -> str:
        login = self.settings.login or {}
        target = json.dumps(self.settings.target_url, ensure_ascii=False)
        username = json.dumps(account.user_id, ensure_ascii=False)
        password = json.dumps(account.password or "", ensure_ascii=False)
        user_selector = json.dumps(str(login["usernameSelector"]), ensure_ascii=False)
        pass_selector = json.dumps(str(login["passwordSelector"]), ensure_ascii=False)
        submit_selector = json.dumps(str(login["submitSelector"]), ensure_ascii=False)
        marker = json.dumps(str(login["successPathExcludes"]), ensure_ascii=False)
        timeout_ms = int(login["timeoutMs"])
        condition = "location.href.indexOf(" + marker + ") === -1"
        form_budget_ms = int(LOGIN_FORM_READY_BUDGET_MS)
        return "\n".join([
            "await (async () => {",
            "  const loginStartedAt = Date.now();",
            "  await browser.goto(" + target + ", 45000);",
            "  const remainingForFormMs = Math.max(0, " + str(form_budget_ms) + " - (Date.now() - loginStartedAt));",
            "  const loginReady = remainingForFormMs > 0 && await browser.waitForSelector(" + user_selector + ", remainingForFormMs);",
            "  if (!loginReady) throw new Error(\"" + LOGIN_FORM_NOT_READY + ": 等待账号输入框就绪超时（表单总预算=" + str(form_budget_ms) + "ms，已用=\" + (Date.now() - loginStartedAt) + \"ms）\");",
            "  const filledUser = await browser.fill(" + user_selector + ", " + username + ");",
            "  const filledPass = await browser.fill(" + pass_selector + ", " + password + ");",
            "  if (!filledUser || !filledPass) throw new Error(\"登录表单未找到或无法填写，请检查 --login 选择器配置\");",
            "  const submitted = await browser.click(" + submit_selector + ");",
            "  if (!submitted) throw new Error(\"登录按钮不可点击，请检查 --login 选择器或页面弹窗\");",
            "  const loggedIn = await browser.waitFor(" + json.dumps(condition, ensure_ascii=False) + ", " + str(timeout_ms) + ");",
            "  if (!loggedIn) throw new Error(\"登录后页面未在限定时间内离开登录页，请检查账号密码或页面验证要求\");",
            "})();",
        ])

    @staticmethod
    def _redact_login_error(message: str, account: Account) -> str:
        redacted = message
        for secret in (account.password, account.user_id):
            if secret:
                redacted = redacted.replace(secret, "[redacted]")
        return redacted[:4000]

    def _needs_login(self, account: Account, session_id: str) -> bool:
        return self.settings.login is not None and account.password is not None and session_id not in self._authenticated

    def _execute_run(self, run_id: str, account: Account, steps: list[dict[str, str]], *, release_session: bool = False) -> None:
        try:
            with self._user_lock(account.user_id):
                self.store.mark_run_running(run_id)
                try:
                    session = self.open_session(account.user_id)
                except Exception as error:
                    self.store.finish_run(run_id, "failed", error=str(error)[:4000])
                    return
                session_id = str(session["sessionId"])
                login_required = self._needs_login(account, session_id)
                planned = ([{"title": "登录目标系统", "code": self._login_code(account)}] if login_required else []) + steps
                for step_index, step in enumerate(planned):
                    is_login = login_required and step_index == 0
                    step_id = self.store.begin_step(run_id, account.user_id, account.role, step_index, step["title"])
                    started = time.monotonic()
                    self._contexts[session_id] = {
                        "run_id": run_id,
                        "step_id": step_id,
                        "step_index": step_index,
                        "user_id": account.user_id,
                        "role": account.role,
                        "title": step["title"],
                        "exportable": False,
                    }
                    try:
                        result = self.worker.call(
                            "repl.eval",
                            {"sessionId": session_id, "code": step["code"]},
                            timeout=self.settings.worker_timeout_seconds,
                        )
                    except WorkerCallError as error:
                        message = f"{error.code}: {error.message}"[:4000]
                        if is_login:
                            message = self._redact_login_error(message, account)
                        self.store.finish_step(step_id, "failed", round((time.monotonic() - started) * 1000), {"error": message})
                        self.store.finish_run(run_id, "failed", error=message)
                        return
                    except Exception as error:
                        message = str(error)[:4000]
                        if is_login:
                            message = self._redact_login_error(message, account)
                        self.store.finish_step(step_id, "failed", round((time.monotonic() - started) * 1000), {"error": message})
                        self.store.finish_run(run_id, "failed", error=message)
                        return
                    finally:
                        self._contexts.pop(session_id, None)
                    elapsed = round((time.monotonic() - started) * 1000)
                    ok = isinstance(result, dict) and result.get("ok") is True
                    if not ok:
                        error_text = result.get("error") if isinstance(result, dict) else None
                        message = str(error_text or "REPL 步骤执行失败")[:4000]
                        if is_login:
                            message = self._redact_login_error(message, account)
                        self.store.finish_step(step_id, "failed", elapsed, {"error": message})
                        self.store.finish_run(run_id, "failed", error=message)
                        return
                    self.store.finish_step(step_id, "completed", elapsed)
                    if is_login:
                        with self._state_lock:
                            self._authenticated.add(session_id)
                self.store.finish_run(run_id, "completed")
        except Exception as error:  # pragma: no cover - final safety net for background thread
            LOGGER.exception("run %s failed unexpectedly", run_id)
            try:
                self.store.finish_run(run_id, "failed", error=str(error)[:4000])
            except Exception:
                LOGGER.exception("failed to mark run %s as failed", run_id)
        finally:
            if release_session:
                self._release_run_session(account.user_id)
            with self._state_lock:
                self._threads.discard(threading.current_thread())

    def _run_logged_step(self, run_id: str, account: Account, session_id: str, step_index: int, title: str, code: str, *, is_login: bool = False, meta: dict[str, Any] | None = None) -> dict[str, Any]:
        step_id = self.store.begin_step(run_id, account.user_id, account.role, step_index, title)
        started = time.monotonic()
        exportable = bool(meta and meta.get("source") == "llm_planner")
        self._contexts[session_id] = {
            "run_id": run_id,
            "step_id": step_id,
            "step_index": step_index,
            "user_id": account.user_id,
            "role": account.role,
            "title": title,
            "exportable": exportable,
        }
        try:
            result = self.worker.call(
                "repl.eval",
                {"sessionId": session_id, "code": code},
                timeout=self.settings.worker_timeout_seconds,
            )
        except Exception as error:
            message = f"{error.code}: {error.message}"[:4000] if isinstance(error, WorkerCallError) else str(error)[:4000]
            if is_login:
                message = self._redact_login_error(message, account)
            elapsed = round((time.monotonic() - started) * 1000)
            detail = {**(meta or {}), "error": message}
            self.store.finish_step(step_id, "failed", elapsed, detail)
            return {"ok": False, "error": message, "durationMs": elapsed, "stepLogId": step_id}
        finally:
            self._contexts.pop(session_id, None)
        elapsed = round((time.monotonic() - started) * 1000)
        if not isinstance(result, dict):
            message = "Worker 返回了无效的 REPL 结果"
            self.store.finish_step(step_id, "failed", elapsed, {**(meta or {}), "error": message})
            return {"ok": False, "error": message, "durationMs": elapsed, "stepLogId": step_id}
        if result.get("ok") is not True:
            message = str(result.get("error") or "REPL 步骤执行失败")[:4000]
            if is_login:
                message = self._redact_login_error(message, account)
            self.store.finish_step(step_id, "failed", elapsed, {**(meta or {}), "error": message})
            return {**result, "ok": False, "error": message, "stepLogId": step_id}
        self.store.finish_step(step_id, "completed", elapsed, meta or None)
        return {**result, "ok": True, "stepLogId": step_id}

    def _execute_goal_run(self, run_id: str, account: Account, goal: str, *, release_session: bool = False) -> None:
        try:
            with self._user_lock(account.user_id):
                self.store.mark_run_running(run_id)
                try:
                    session = self.open_session(account.user_id)
                except Exception as error:
                    self.store.finish_run(run_id, "failed", error=str(error)[:4000])
                    return
                session_id = str(session["sessionId"])
                step_index = 0
                login_required = self._needs_login(account, session_id)
                if login_required:
                    login_result = self._run_logged_step(run_id, account, session_id, 0, "登录目标系统", self._login_code(account), is_login=True, meta={"source": "auto_login"})
                    if login_result.get("ok") is not True:
                        self.store.finish_run(run_id, "failed", error=str(login_result.get("error") or "登录失败")[:4000])
                        return
                    with self._state_lock:
                        self._authenticated.add(session_id)
                    step_index = 1
                counter = [step_index]
                def execute(title: str, code: str, meta: dict[str, Any]) -> dict[str, Any]:
                    idx = counter[0]
                    counter[0] += 1
                    step_meta = {**(meta or {}), "source": "llm_planner"}
                    return self._run_logged_step(run_id, account, session_id, idx, title, code, meta=step_meta)
                config = load_planner_config(self.settings.repo_root)
                planner = LlmPlanner(config)
                try:
                    summary = planner.run(goal=goal, target_url=self.settings.target_url, execute=execute)
                except Exception as error:
                    LOGGER.warning("LLM planner failed for run %s: %s", run_id, str(error)[:500])
                    self.store.finish_run(run_id, "failed", error=str(error)[:4000])
                    return
                LOGGER.info("LLM run %s completed: %s", run_id, summary[:500])
                self.store.finish_run(run_id, "completed")
        except Exception as error:  # pragma: no cover - final safety net for background thread
            LOGGER.exception("goal run %s failed unexpectedly", run_id)
            try:
                self.store.finish_run(run_id, "failed", error=str(error)[:4000])
            except Exception:
                LOGGER.exception("failed to mark run %s as failed", run_id)
        finally:
            if release_session:
                self._release_run_session(account.user_id)
            with self._state_lock:
                self._threads.discard(threading.current_thread())

    def start_batch_runs(self, user_ids: Any, title: Any, steps_raw: Any = None, *, goal: Any = None, max_steps: Any = None) -> dict[str, Any]:
        if not isinstance(user_ids, list) or not user_ids:
            raise ValueError("userIds 必须是非空数组")
        if len(user_ids) > 200:
            raise ValueError("一次批量运行最多支持 200 个账号")
        normalized: list[str] = []
        seen: set[str] = set()
        for raw in user_ids:
            if not isinstance(raw, str) or raw.strip() == "":
                raise ValueError("userIds 中每一项都必须是非空字符串")
            user_id = raw.strip()
            if user_id in seen:
                raise ValueError("userIds 不能重复")
            seen.add(user_id)
            normalized.append(user_id)
        accounts = [self._require_account(user_id) for user_id in normalized]
        if not isinstance(title, str) or title.strip() == "" or len(title) > 200:
            raise ValueError("title 必须是 1 到 200 字的字符串")
        steps: list[dict[str, str]] | None = None
        normalized_goal: str | None = None
        if goal is not None:
            if not isinstance(goal, str) or goal.strip() == "" or len(goal) > 4000:
                raise ValueError("goal 必须是 1 到 4000 字的字符串")
            del max_steps  # legacy parameter; AI planning has no step budget
            config = load_planner_config(self.settings.repo_root)
            if not config.configured:
                raise ValueError("LLM 尚未配置：请在 config.local.json 或 TEST_ASSISTANT_LLM_* 环境变量中配置")
            normalized_goal = goal.strip()
        else:
            steps = self.validate_steps(steps_raw)
        resolved_title = title.strip()
        runs: list[dict[str, Any]] = []
        items: list[tuple[str, Account]] = []
        for account in accounts:
            run_id = "run-" + uuid.uuid4().hex[:16]
            run = self.store.create_run(run_id, account.user_id, account.role, resolved_title)
            runs.append(run)
            items.append((run_id, account))
        batch_id = "batch-" + uuid.uuid4().hex[:12]
        thread = threading.Thread(target=self._execute_batch, args=(items, steps, normalized_goal), name="batch-" + batch_id, daemon=True)
        with self._state_lock:
            self._threads.add(thread)
        thread.start()
        return {"batchId": batch_id, "runs": runs}

    def _release_run_session(self, user_id: str) -> None:
        lock = self._user_lock(user_id)
        if not lock.acquire(blocking=False):
            return
        try:
            self.close_session(user_id)
        except Exception:
            LOGGER.exception("failed to close batch session for user %s", user_id)
        finally:
            lock.release()

    def _close_idle_sessions(self) -> None:
        for item in self.list_sessions():
            user_id = item["userId"]
            lock = self._user_lock(user_id)
            if not lock.acquire(blocking=False):
                continue
            try:
                self.close_session(user_id)
            except Exception:
                LOGGER.exception("failed to close idle session before batch for user %s", user_id)
            finally:
                lock.release()

    def _execute_batch(self, items: list[tuple[str, Account]], steps: list[dict[str, str]] | None, goal: str | None) -> None:
        try:
            self._close_idle_sessions()
            worker_count = max(1, min(int(self.max_browsers), len(items)))
            def run_one(item: tuple[str, Account]) -> None:
                run_id, account = item
                try:
                    if goal is not None:
                        self._execute_goal_run(run_id, account, goal, release_session=True)
                    else:
                        self._execute_run(run_id, account, steps or [], release_session=True)
                except Exception:
                    LOGGER.exception("batch job %s failed unexpectedly", run_id)
            with ThreadPoolExecutor(max_workers=worker_count, thread_name_prefix="batch-worker") as pool:
                list(pool.map(run_one, items))
        finally:
            with self._state_lock:
                self._threads.discard(threading.current_thread())

    def start_atomic_runs(self, user_ids: Any, atom_ids: Any, title: Any = None, count: Any = None) -> dict[str, Any]:
        """Start one read-only random atomic-action trajectory per selected account."""
        if not isinstance(user_ids, list) or not user_ids or len(user_ids) > 200:
            raise ValueError("userIds 必须是 1 到 200 个账号的数组")
        accounts: list[Account] = []
        seen_users: set[str] = set()
        for raw in user_ids:
            if not isinstance(raw, str) or raw.strip() == "":
                raise ValueError("userIds 中每一项都必须是非空字符串")
            user_id = raw.strip()
            if user_id in seen_users:
                raise ValueError("userIds 不能重复")
            seen_users.add(user_id)
            accounts.append(self._require_account(user_id))
        if not isinstance(atom_ids, list) or not atom_ids or len(atom_ids) > 300:
            raise ValueError("atomIds 必须是 1 到 300 个原子动作的数组")
        atoms: list[dict[str, Any]] = []
        seen_atoms: set[str] = set()
        for raw in atom_ids:
            if not isinstance(raw, str) or raw.strip() == "":
                raise ValueError("atomIds 中每一项都必须是非空字符串")
            atom_id = raw.strip()
            if atom_id in seen_atoms:
                raise ValueError("atomIds 不能重复")
            seen_atoms.add(atom_id)
            atom = self.store.get_atomic_action(atom_id)
            if atom is None:
                raise LookupError("原子动作不存在：" + atom_id)
            atoms.append(atom)
        if count is None:
            resolved_count = len(atoms)
        else:
            if isinstance(count, bool) or not isinstance(count, int) or count < 1 or count > len(atoms):
                raise ValueError(f"抽取动作数必须是 1 到 {len(atoms)} 的整数")
            resolved_count = count
        if title is None:
            resolved_title = f"随机动作轨迹 · {resolved_count} 个动作"
        elif isinstance(title, str) and title.strip() != "" and len(title.strip()) <= 200:
            resolved_title = title.strip()
        else:
            raise ValueError("title 必须是 1 到 200 字的字符串")
        runs: list[dict[str, Any]] = []
        items: list[tuple[str, Account]] = []
        for account in accounts:
            run_id = "run-" + uuid.uuid4().hex[:16]
            run = self.store.create_run(run_id, account.user_id, account.role, resolved_title)
            runs.append(run)
            items.append((run_id, account))
        batch_id = "batch-" + uuid.uuid4().hex[:12]
        thread = threading.Thread(target=self._execute_atomic_batch, args=(items, atoms, resolved_count), name="atoms-" + batch_id, daemon=True)
        with self._state_lock:
            self._threads.add(thread)
        thread.start()
        return {"batchId": batch_id, "runs": runs}

    def _execute_atomic_batch(self, items: list[tuple[str, Account]], atoms: list[dict[str, Any]], count: int) -> None:
        try:
            self._close_idle_sessions()
            worker_count = max(1, min(int(self.max_browsers), len(items)))
            def run_one(item: tuple[str, Account]) -> None:
                run_id, account = item
                try:
                    self._execute_atomic_run(run_id, account, atoms, count, release_session=True)
                except Exception:
                    LOGGER.exception("atomic job %s failed unexpectedly", run_id)
            with ThreadPoolExecutor(max_workers=worker_count, thread_name_prefix="atom-worker") as pool:
                list(pool.map(run_one, items))
        finally:
            with self._state_lock:
                self._threads.discard(threading.current_thread())

    def _execute_atomic_run(self, run_id: str, account: Account, atoms: list[dict[str, Any]], count: int, *, release_session: bool = True) -> None:
        try:
            with self._user_lock(account.user_id):
                self.store.mark_run_running(run_id)
                try:
                    session = self.open_session(account.user_id)
                except Exception as error:
                    self.store.finish_run(run_id, "failed", error=str(error)[:4000])
                    return
                session_id = str(session["sessionId"])
                step_index = 0
                if self._needs_login(account, session_id):
                    login_result = self._run_logged_step(run_id, account, session_id, 0, "登录目标系统", self._login_code(account), is_login=True, meta={"source": "auto_login"})
                    if login_result.get("ok") is not True:
                        self.store.finish_run(run_id, "failed", error=str(login_result.get("error") or "登录失败")[:4000])
                        return
                    with self._state_lock:
                        self._authenticated.add(session_id)
                    step_index = 1
                ordered = sample_atomic_actions(atoms, count)
                failed = 0
                first_error = ""
                for offset, atom in enumerate(ordered):
                    idx = step_index + offset
                    title = str(atom.get("title") or atom.get("action") or "原子动作")[:200]
                    step_id = self.store.begin_step(run_id, account.user_id, account.role, idx, title)
                    started = time.monotonic()
                    self._contexts[session_id] = {
                        "run_id": run_id, "step_id": step_id, "step_index": idx,
                        "user_id": account.user_id, "role": account.role, "title": title, "exportable": False,
                    }
                    try:
                        result = self.worker.call(
                            "action.run",
                            {"sessionId": session_id, "action": atom["payload"]},
                            timeout=self.settings.worker_timeout_seconds,
                        )
                    except Exception as error:
                        result = {"ok": False, "error": str(error)[:4000]}
                    finally:
                        self._contexts.pop(session_id, None)
                    elapsed = round((time.monotonic() - started) * 1000)
                    detail: dict[str, Any] = {"source": "atomic_replay", "atomId": atom["id"], "atomAction": atom["action"]}
                    if isinstance(result, dict) and result.get("ok") is True:
                        self.store.finish_step(step_id, "completed", elapsed, detail)
                    else:
                        failed += 1
                        message = str(result.get("error") if isinstance(result, dict) else "原子动作执行失败")[:4000]
                        if not first_error:
                            first_error = message
                        self.store.finish_step(step_id, "failed", elapsed, {**detail, "error": message})
                if failed:
                    self.store.finish_run(run_id, "failed", error=f"{failed}/{len(ordered)} 个原子动作执行失败；首个错误：{first_error}"[:4000])
                else:
                    self.store.finish_run(run_id, "completed")
        except Exception as error:  # pragma: no cover - final safety net for background thread
            LOGGER.exception("atomic run %s failed unexpectedly", run_id)
            try:
                self.store.finish_run(run_id, "failed", error=str(error)[:4000])
            except Exception:
                LOGGER.exception("failed to mark atomic run %s as failed", run_id)
        finally:
            if release_session:
                self._release_run_session(account.user_id)
            with self._state_lock:
                self._threads.discard(threading.current_thread())

    def wait_runs(self, timeout: float = 30.0) -> None:
        deadline = time.monotonic() + timeout
        while True:
            with self._state_lock:
                threads = list(self._threads)
            if not threads or time.monotonic() >= deadline:
                return
            for thread in threads:
                thread.join(timeout=max(0.0, min(0.2, deadline - time.monotonic())))

    # -- worker notifications --------------------------------------------------
    def _on_notification(self, method: str, params: Any) -> None:
        if method != "browser.action" or not isinstance(params, dict):
            return
        session_id = params.get("sessionId")
        if not isinstance(session_id, str):
            LOGGER.warning("browser.action without sessionId")
            return
        context = self._contexts.get(session_id)
        if context is None:
            LOGGER.debug("browser.action outside an active step for session %s", session_id)
            return
        try:
            self.store.add_action(
                run_id=context["run_id"],
                step_log_id=context["step_id"],
                step_index=context["step_index"],
                session_id=session_id,
                user_id=context["user_id"],
                role=context["role"],
                record=params,
            )
            if context.get("exportable") is True and params.get("ok") is True:
                atom = params.get("atom")
                action = params.get("action")
                target = params.get("target")
                if isinstance(atom, dict) and isinstance(atom.get("type"), str) and isinstance(action, str) and isinstance(target, str):
                    self.store.upsert_atomic_action(
                        action=action,
                        target=target,
                        title=str(context.get("title") or action),
                        payload=atom,
                        run_id=context.get("run_id"),
                        user_id=context.get("user_id"),
                        step_index=context.get("step_index"),
                    )
        except Exception:
            LOGGER.exception("failed to persist browser.action for session %s", session_id)
