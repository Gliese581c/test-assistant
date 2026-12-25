from __future__ import annotations

import threading
import time

from test_assistant.accounts import Account
from test_assistant.config import Settings
from test_assistant.runner import (
    LOGIN_FORM_NOT_READY,
    LOGIN_FORM_READY_BUDGET_MS,
    OperationRunner,
    is_transient_login_error,
)
from test_assistant.store import Store
import test_assistant.runner as runner_module
from test_assistant.worker_client import WorkerCallError


class FakeWorker:
    def __init__(self) -> None:
        self.handler = None
        self.calls: list[tuple[str, dict]] = []
        self.sessions: dict[str, dict] = {}
        self.next_session = 0
        self.lock = threading.Lock()
        self.repl_fail_predicate = None

    def set_notification_handler(self, handler) -> None:
        self.handler = handler

    def call(self, method: str, params: dict | None = None, *, timeout=None):
        params = params or {}
        with self.lock:
            self.calls.append((method, params))
        if method == "session.open":
            with self.lock:
                if any(item["userId"] == params["userId"] for item in self.sessions.values()):
                    raise WorkerCallError("USER_ALREADY_OPEN", "already open")
                self.next_session += 1
                session_id = f"session-{self.next_session}"
                dwell = params.get("dwell")
                result = {"sessionId": session_id, "headless": True, "artifactDir": f"/tmp/{session_id}", "userId": params["userId"], "role": params["role"]}
                if dwell is not None:
                    result["dwell"] = {**dwell, "seed": 42}
                self.sessions[session_id] = result
                return result
        if method == "session.close":
            with self.lock:
                self.sessions.pop(params["sessionId"], None)
            return {"closed": True}
        if method == "repl.eval":
            session_id = params["sessionId"]
            code = params["code"]
            if self.repl_fail_predicate is not None and self.repl_fail_predicate(code):
                return {"ok": False, "output": "", "error": "Error: login rejected for carol secret-pass", "durationMs": 20}
            assert self.handler is not None
            self.handler("browser.action", {"sessionId": session_id, "userId": "spoofed", "role": "spoofed", "ts": "2026-12-18T00:00:00.000Z", "action": "goto", "target": "http://127.0.0.1:8765/demo/expense", "ok": True, "durationMs": 12, "detail": {"title": "Demo"}, "atom": {"type": "goto", "url": "http://127.0.0.1:8765/demo/expense"}})
            self.handler("browser.action", {"sessionId": session_id, "ts": "2026-12-18T00:00:00.050Z", "action": "dwell", "target": "goto", "ok": True, "durationMs": 8, "detail": {"sampledMs": 8, "seed": 42, "sampleIndex": 1, "distribution": "uniform"}})
            if "FAIL" in code:
                return {"ok": False, "output": "", "error": "ReferenceError: missingThing is not defined", "durationMs": 20}
            return {"ok": True, "output": "console output not persisted", "value": "secret value", "durationMs": 20}
        raise AssertionError(f"unexpected RPC {method}")


def make_runner(tmp_path, monkeypatch, dwell=None, max_browsers=3):
    monkeypatch.setenv("TEST_ASSISTANT_DWELL", "off" if dwell is None else "")
    settings = Settings.create(repo_root=tmp_path, data_dir=tmp_path / "data", max_browsers=max_browsers, dwell=__import__("json").dumps(dwell) if dwell is not None else "off")
    store = Store(settings.db_path)
    worker = FakeWorker()
    accounts = [Account("alice", "操作员", "张三"), Account("bob", "审核员", "李四")]
    return OperationRunner(settings, store, worker, accounts), store, worker, settings


def test_session_is_bound_to_user_and_dwell_policy(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch, {"type": "uniform", "minMs": 5, "maxMs": 15})
    opened = runner.open_session("alice")
    assert opened["userId"] == "alice" and opened["role"] == "操作员"
    assert opened["dwell"] == {"type": "uniform", "minMs": 5, "maxMs": 15, "seed": 42}
    method, params = worker.calls[-1]
    assert method == "session.open"
    assert params["userId"] == "alice" and params["role"] == "操作员"
    assert params["dwell"] == {"type": "uniform", "minMs": 5, "maxMs": 15}
    assert params["policy"] == {"allowedDomains": list(settings.allowed_domains)}
    assert runner.open_session("alice") == opened
    assert len(worker.calls) == 1
    assert runner.open_session("bob")["userId"] == "bob"
    assert len(runner.list_sessions()) == 2
    accounts = {item["userId"]: item for item in runner.accounts_public()}
    assert accounts["alice"]["session"]["sessionId"] == "session-1"
    assert accounts["bob"]["session"]["sessionId"] == "session-2"
    assert "hasPassword" in accounts["alice"] and accounts["alice"]["hasPassword"] is False
    assert runner.close_session("alice") is True
    assert runner.close_session("alice") is False
    assert runner.session_for("alice") is None
    with __import__("pytest").raises(KeyError):
        runner.open_session("nobody")


def test_run_records_two_log_layers_with_trusted_user_attribution(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch, {"type": "uniform", "minMs": 5, "maxMs": 15})
    run = runner.start_run("alice", "测试步骤日志", [{"title": "打开页面", "code": "await browser.goto(\"http://127.0.0.1:8765/demo/expense\");"}, {"title": "停留并读取", "code": "await browser.dwell(\"read\"); 1 + 1;"}])
    runner.wait_runs(5)
    detail = store.get_run_detail(run["runId"])
    assert detail is not None
    assert detail["status"] == "completed" and detail["error"] is None
    assert [(step["stepIndex"], step["title"], step["status"]) for step in detail["steps"]] == [(0, "打开页面", "completed"), (1, "停留并读取", "completed")]
    assert [(step["userId"], step["stepIndex"]) for step in detail["actions"]] == [("alice", 0), ("alice", 0), ("alice", 1), ("alice", 1)]
    assert [(action["action"], action["stepIndex"], action["id"] > 0) for action in detail["actions"]] == [("goto", 0, True), ("dwell", 0, True), ("goto", 1, True), ("dwell", 1, True)]
    assert all(action["userId"] == "alice" and action["role"] == "操作员" for action in detail["actions"])
    assert all(step["userId"] == "alice" and step["role"] == "操作员" for step in detail["steps"])
    assert all(action["stepLogId"] == detail["steps"][action["stepIndex"]]["id"] for action in detail["actions"])
    assert detail["actions"][1]["detail"] == {"sampledMs": 8, "seed": 42, "sampleIndex": 1, "distribution": "uniform"}
    serialized = str(detail)
    assert "secret value" not in serialized and "console output" not in serialized and "spoofed" not in serialized
    bob = runner.start_run("bob", "另一个用户", [{"title": "其他操作", "code": "1 + 1"}])
    runner.wait_runs(5)
    bob_detail = store.get_run_detail(bob["runId"])
    assert bob_detail is not None and all(action["userId"] == "bob" and action["role"] == "审核员" for action in bob_detail["actions"])
    assert [run["userId"] for run in store.list_runs()] == ["bob", "alice"]
    assert all(action["userId"] == "alice" for action in store.list_actions(detail["runId"]))
    assert store.list_actions(bob["runId"])[0]["action"] == "goto"
    assert len(store.list_user_actions("bob")) == 2


def test_failed_step_stops_run_and_preserves_error(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch)
    run = runner.start_run("alice", "失败样例", [{"title": "会失败的步骤", "code": "FAIL" }, {"title": "不会执行的步骤", "code": "1 + 1"}])
    runner.wait_runs(5)
    detail = store.get_run_detail(run["runId"])
    assert detail is not None
    assert detail["status"] == "failed"
    assert "missingThing" in detail["error"]
    assert len(detail["steps"]) == 1
    assert detail["steps"][0]["status"] == "failed"
    assert "missingThing" in detail["steps"][0]["detail"]["error"]
    assert len(detail["actions"]) == 2
    with __import__("pytest").raises(ValueError):
        runner.start_run("alice", "无效", [])
    with __import__("pytest").raises(ValueError):
        runner.start_run("alice", "", [{"title": "x", "code": "1"}])
    with __import__("pytest").raises(KeyError):
        runner.start_run("nobody", "x", [{"title": "x", "code": "1"}])


def test_batch_runs_release_sessions_and_log_each_account(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch, None, max_browsers=1)
    batch = runner.start_batch_runs(["alice", "bob"], "批量操作", [{"title": "批量步骤", "code": "1 + 1"}])
    assert batch["batchId"].startswith("batch-")
    assert [run["userId"] for run in batch["runs"]] == ["alice", "bob"]
    runner.wait_runs(5)
    for run in batch["runs"]:
        detail = store.get_run_detail(run["runId"])
        assert detail is not None and detail["status"] == "completed"
        assert [step["status"] for step in detail["steps"]] == ["completed"]
        assert [action["action"] for action in detail["actions"]] == ["goto", "dwell"]
        assert all(action["userId"] == detail["userId"] for action in detail["actions"])
    assert runner.list_sessions() == []
    with __import__("pytest").raises(ValueError, match="不能重复"):
        runner.start_batch_runs(["alice", "alice"], "x", [{"title": "t", "code": "1"}])
    with __import__("pytest").raises(ValueError, match="非空数组"):
        runner.start_batch_runs([], "x", [{"title": "t", "code": "1"}])
    with __import__("pytest").raises(KeyError):
        runner.start_batch_runs(["nobody"], "x", [{"title": "t", "code": "1"}])


def test_goal_run_ignores_legacy_step_cap_and_records_planner_code(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch)

    class Config:
        configured = True

    class FakePlanner:
        def __init__(self, config) -> None:
            self.config = config

        def run(self, *, goal, target_url, execute, max_steps=None):
            result = execute("查看页面标题", 'await browser.title();', {"turn": 1, "thought": "先确认页面"})
            assert result["ok"] is True
            return "只读查看完成"

    monkeypatch.setattr(runner_module, "load_planner_config", lambda _: Config())
    monkeypatch.setattr(runner_module, "LlmPlanner", FakePlanner)
    run = runner.start_run("alice", "只读查看", goal="查看页面标题", max_steps=999)
    runner.wait_runs(5)
    detail = store.get_run_detail(run["runId"])
    assert detail is not None and detail["status"] == "completed"
    assert len(detail["steps"]) == 1
    step = detail["steps"][0]
    assert step["title"] == "查看页面标题" and step["status"] == "completed"
    assert step["detail"]["source"] == "llm_planner"
    assert "code" not in step["detail"]
    assert step["detail"]["thought"] == "先确认页面"
    atoms = store.list_atomic_actions()
    assert len(atoms) == 1
    atom = atoms[0]
    assert atom["action"] == "goto" and atom["title"] == "查看页面标题" and atom["target"] == "http://127.0.0.1:8765/demo/expense"
    assert atom["payload"] == {"type": "goto", "url": "http://127.0.0.1:8765/demo/expense"}
    assert atom["successCount"] == 1


def test_manual_script_steps_do_not_enter_atomic_library(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch)
    run = runner.start_run("alice", "兼容手动步骤", [{"title": "手动打开首页", "code": "await browser.goto(\"http://127.0.0.1:8765/demo/expense\");"}])
    runner.wait_runs(5)
    detail = store.get_run_detail(run["runId"])
    assert detail is not None and detail["status"] == "completed"
    assert len(detail["actions"]) == 2 and detail["actions"][0]["action"] == "goto"
    assert store.list_atomic_actions() == []


def test_open_logged_in_session_logs_in_once_and_resets_on_close(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch)
    assert settings.login is not None
    runner._accounts["carol"] = Account("carol", "操作员", "王五", password="secret-pass")
    opened = runner.open_logged_in_session("carol")
    assert opened["loggedIn"] is True and opened["userId"] == "carol"
    login_calls = [params for method, params in worker.calls if method == "repl.eval"]
    assert len(login_calls) == 1 and "secret-pass" in login_calls[0]["code"]
    assert runner.session_for("carol")["loggedIn"] is True
    assert runner.list_sessions()[0]["loggedIn"] is True
    assert runner.accounts_public()[-1]["session"]["loggedIn"] is True
    again = runner.open_logged_in_session("carol")
    assert again["loggedIn"] is True and again["sessionId"] == opened["sessionId"]
    assert len([1 for method, _ in worker.calls if method == "repl.eval"]) == 1
    assert runner.close_session("carol") is True and runner.session_for("carol") is None
    reopened = runner.open_logged_in_session("carol")
    assert reopened["loggedIn"] is True and reopened["sessionId"] != opened["sessionId"]
    assert len([1 for method, _ in worker.calls if method == "repl.eval"]) == 2


def test_open_logged_in_session_failure_closes_session_and_redacts_credentials(tmp_path, monkeypatch) -> None:
    runner, store, worker, settings = make_runner(tmp_path, monkeypatch)
    runner._accounts["carol"] = Account("carol", "操作员", "王五", password="secret-pass")
    worker.repl_fail_predicate = lambda code: "登录后页面" in code
    with __import__("pytest").raises(RuntimeError) as raised:
        runner.open_logged_in_session("carol")
    message = str(raised.value)
    assert message.startswith("登录失败：") and "[redacted]" in message
    assert "secret-pass" not in message and "carol" not in message
    assert runner.session_for("carol") is None and worker.sessions == {}
    assert runner.list_sessions() == []


def test_login_code_shares_one_form_budget_and_keeps_post_submit_validation(tmp_path, monkeypatch) -> None:
    runner, _store, _worker, _settings = make_runner(tmp_path, monkeypatch)
    account = Account("carol", "操作员", "王五", password="secret-pass")
    code = runner._login_code(account)
    assert LOGIN_FORM_READY_BUDGET_MS == 75_000 and LOGIN_FORM_NOT_READY == "LOGIN_FORM_NOT_READY"
    assert code.index("const loginStartedAt = Date.now();") < code.index("await browser.goto(")
    assert "Math.max(0, 75000 - (Date.now() - loginStartedAt))" in code
    assert 'const loginReady = remainingForFormMs > 0 && await browser.waitForSelector("input[placeholder=\\"请输入账号\\"]", remainingForFormMs);' in code
    assert 'throw new Error("LOGIN_FORM_NOT_READY: ' in code
    assert ", 20000)" not in code
    # Only the pre-submit form wait changed: fill, submit, post-submit marker and timeout stay intact.
    assert code.index("browser.waitForSelector(") < code.index("browser.fill(") < code.index("browser.click(") < code.index("browser.waitFor(")
    assert 'browser.waitFor("location.href.indexOf(\\"/login\\") === -1", 30000)' in code
    assert 'throw new Error("登录后页面未在限定时间内离开登录页，请检查账号密码或页面验证要求");' in code
    assert "browser.goto(\"" + str(_settings.target_url) + "\", 45000)" in code
    redacted = runner._redact_login_error("first secret-pass at carol, retry 登录后页面", account)
    assert redacted == "first [redacted] at [redacted], retry 登录后页面"


def test_transient_login_error_predicate_only_allows_pre_submit_transport_failures() -> None:
    transient = [
        "Uncaught Error: Page.loadEventFired: timeout",
        "page.loadeventfired: TIMEOUT",
        "Uncaught Error: Page.readyState: navigation not ready (loadEventFired=timeout, committed=false, readyState=loading)",
        "Uncaught Error: Page.readyState: snapshot unavailable (Runtime.evaluate: CDP call timed out)",
        "Uncaught Error: LOGIN_FORM_NOT_READY: 等待账号输入框就绪超时（表单总预算=75000ms，已用=75000ms）",
        "Page.navigate: CDP connection closed",
        "Runtime.evaluate: CDP connection closed",
        "CDP websocket error: ws://127.0.0.1:1/devtools/browser/x",
        "CDP websocket timeout: ws://127.0.0.1:1/devtools/browser/x",
        "Uncaught Error: navigation failed: net::ERR_TIMED_OUT",
        "Uncaught Error: navigation failed: net::ERR_CONNECTION_TIMED_OUT",
    ]
    for message in transient:
        assert is_transient_login_error(message) is True, message

    non_transient = [
        None,
        "",
        403,
        "Uncaught Error: 登录后页面未在限定时间内离开登录页，请检查账号密码或页面验证要求",
        "Uncaught Error: 登录表单未找到或无法填写，请检查 --login 选择器配置",
        "Uncaught Error: 登录按钮不可点击，请检查 --login 选择器或页面弹窗",
        "登录失败：账号或密码错误",
        "需要完成验证码 / MFA 两步验证",
        "权限不足：403 Forbidden",
        "401 Unauthorized: permission denied",
        # Generic worker/CDP call timeouts can also happen after submit; not on the allowlist.
        "WORKER_TIMEOUT: repl.eval timed out after 180.0s",
        "Runtime.evaluate: CDP call timed out",
        "Error: password rejected after timeout while waiting for login success",
        "Invalid InterceptionId: -32602",
    ]
    for message in non_transient:
        assert is_transient_login_error(message) is False, message
