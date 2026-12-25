from __future__ import annotations

import json
import random
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

import test_assistant.server as server_module
from test_assistant.atomic_actions import public_atomic_action, sample_atomic_actions
from test_assistant.config import Settings
from test_assistant.standard_actions import load_standard_library
from test_assistant.store import Store


class FakeWorker:
    instances: list["FakeWorker"] = []

    def __init__(self, *args, **kwargs) -> None:
        self.handler = None
        self.env = dict(kwargs.get("env") or {})
        self.max_sessions = int(self.env.get("TEST_ASSISTANT_MAX_BROWSERS", "2"))
        self.calls: list[tuple[str, dict]] = []
        self.action_calls: list[tuple[str, dict]] = []
        self.sessions: dict[str, dict] = {}
        self.next_session = 0
        self.lock = threading.Lock()
        self.repl_error = None
        FakeWorker.instances.append(self)

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def set_notification_handler(self, handler) -> None:
        self.handler = handler

    def pool_view(self) -> dict:
        return {"maxSessions": self.max_sessions, "active": len(self.sessions), "waiting": 0, "sessions": []}

    @staticmethod
    def describe_action(action: dict) -> tuple[str, str, bool, str]:
        kind = str(action.get("type") or "unknown")
        if kind == "goto":
            return kind, str(action.get("url") or ""), True, ""
        if kind == "clickText":
            return kind, str(action.get("text") or ""), True, ""
        if kind == "evaluate":
            failed = action.get("expression") == "FAIL"
            return kind, "expression", not failed, "evaluate failed: test failure" if failed else ""
        if kind in {"title", "url", "ax", "observe", "screenshot"}:
            return kind, "page", True, ""
        if kind == "sleep":
            return kind, "timer", True, ""
        if kind == "text":
            return kind, str(action.get("selector") or ""), True, ""
        return kind, "page", True, ""

    def call(self, method: str, params: dict | None = None, *, timeout=None):
        params = params or {}
        with self.lock:
            self.calls.append((method, params))
        if method == "ping":
            return {"protocolVersion": 1, "pid": 1, "pool": self.pool_view()}
        if method == "pool.setMaxSessions":
            value = params.get("maxSessions")
            assert isinstance(value, int) and 1 <= value <= 64
            self.max_sessions = value
            return self.pool_view()
        if method == "session.open":
            with self.lock:
                self.next_session += 1
                session_id = f"session-{self.next_session}"
                self.sessions[session_id] = {"sessionId": session_id, "userId": params.get("userId"), "role": params.get("role"), "headless": True}
                return self.sessions[session_id]
        if method == "session.close":
            with self.lock:
                self.sessions.pop(params["sessionId"], None)
            return {"closed": True}
        if method == "repl.eval":
            if isinstance(self.repl_error, str):
                return {"ok": False, "output": "", "error": self.repl_error, "durationMs": 2}
            session = self.sessions.get(params["sessionId"])
            if session and self.handler:
                self.handler("browser.action", {"sessionId": params["sessionId"], "ts": "2026-12-22T00:00:00.000Z", "action": "goto", "target": "https://example.test/home", "ok": True, "durationMs": 2, "detail": {"title": "Demo"}, "atom": {"type": "goto", "url": "https://example.test/home"}})
            return {"ok": True, "output": "", "value": "done", "durationMs": 2}
        if method == "action.run":
            session_id = params["sessionId"]
            action = params.get("action")
            assert isinstance(action, dict)
            kind, target, ok, error = self.describe_action(action)
            with self.lock:
                self.action_calls.append((session_id, dict(action)))
            if self.handler:
                record = {"sessionId": session_id, "ts": "2026-12-22T00:00:00.000Z", "action": kind, "target": target, "ok": ok, "durationMs": 2, "detail": ({} if ok else {"error": error}), "atom": action}
                self.handler("browser.action", record)
            return {"ok": True} if ok else {"ok": False, "error": error}
        raise AssertionError(f"unexpected RPC {method}")


def api(base_url: str, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=8) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


def start_test_server(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **settings_kwargs):
    monkeypatch.delenv("TEST_ASSISTANT_MAX_BROWSERS", raising=False)
    monkeypatch.setattr(server_module, "WorkerClient", FakeWorker)
    kwargs = {"repo_root": tmp_path, "data_dir": tmp_path / "data", "port": 0, "dwell": "off", "target_url": "http://127.0.0.1:8765/demo/expense", "login": "off"}
    kwargs.update(settings_kwargs)
    settings = Settings.create(**kwargs)
    server, app = server_module.create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, app


def stop_test_server(server, app) -> None:
    server.shutdown()
    server.server_close()
    app.close()


def test_accounts_can_be_added_and_deleted_with_persistence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_test_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        status, created = api(base, "POST", "/api/accounts", {"userId": "alice", "role": "操作员", "displayName": "张三", "password": "secret-alice"})
        assert status == 201, created
        assert [item["userId"] for item in created["accounts"]] == ["alice"]
        assert created["accounts"][0]["hasPassword"] is True and created["accounts"][0]["displayName"] == "张三"
        assert "secret-alice" not in json.dumps(created)
        roster = app.settings.accounts_file.read_text(encoding="utf-8")
        assert "alice" in roster and "secret-alice" in roster
        status, duplicate = api(base, "POST", "/api/accounts", {"userId": "alice", "role": "审核员"})
        assert status == 409 and duplicate["error"]["code"] == "ACCOUNT_EXISTS"
        status, invalid = api(base, "POST", "/api/accounts", {"userId": "  "})
        assert status == 400 and invalid["error"]["code"] == "INVALID_ACCOUNT"
        status, second = api(base, "POST", "/api/accounts", {"userId": "bob"})
        assert status == 201 and [item["userId"] for item in second["accounts"]] == ["alice", "bob"]
        assert second["accounts"][1]["role"] == "未指定"
        status, _ = api(base, "POST", "/api/sessions", {"userId": "alice"})
        assert status == 200
        status, removed = api(base, "DELETE", "/api/accounts/alice")
        assert status == 200, removed
        assert [item["userId"] for item in removed["accounts"]] == ["bob"] and removed["sessions"] == []
        assert "alice" not in app.settings.accounts_file.read_text(encoding="utf-8")
        assert "secret-alice" not in app.settings.accounts_file.read_text(encoding="utf-8")
        status, missing = api(base, "DELETE", "/api/accounts/alice")
        assert status == 404 and missing["error"]["code"] == "ACCOUNT_NOT_FOUND"
        app.store.create_run("run-active", "bob", "未指定", "运行中")
        app.store.mark_run_running("run-active")
        status, refused = api(base, "DELETE", "/api/accounts/bob")
        assert status == 409 and refused["error"]["code"] == "ACCOUNT_IN_USE"
        app.store.finish_run("run-active", "completed")
        status, bob_open = api(base, "POST", "/api/accounts", {"userId": "alice", "role": "操作员"})
        assert status == 201 and [item["userId"] for item in bob_open["accounts"]] == ["bob", "alice"]
    finally:
        stop_test_server(server, app)


def test_runtime_max_browsers_updates_worker_runner_and_persists(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    FakeWorker.instances.clear()
    server, app = start_test_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        assert app.max_browsers == 2 and app.runner.max_browsers == 2
        status, updated = api(base, "PUT", "/api/settings/runtime", {"maxBrowsers": 5})
        assert status == 200 and updated["maxBrowsers"] == 5
        assert ("pool.setMaxSessions", {"maxSessions": 5}) in app.worker.calls
        assert app.runner.max_browsers == 5
        assert api(base, "GET", "/api/accounts")[1]["maxBrowsers"] == 5
        assert json.loads((app.settings.data_dir / "runtime.local.json").read_text(encoding="utf-8"))["maxBrowsers"] == 5
        for bad in (0, 65, "3", True, None):
            status, invalid = api(base, "PUT", "/api/settings/runtime", {"maxBrowsers": bad})
            assert status == 400 and invalid["error"]["code"] == "INVALID_RUNTIME"
        assert app.runner.max_browsers == 5
    finally:
        stop_test_server(server, app)
    server2, app2 = start_test_server(tmp_path, monkeypatch)
    try:
        assert app2.max_browsers == 5 and app2.runner.max_browsers == 5
        assert app2.worker.env["TEST_ASSISTANT_MAX_BROWSERS"] == "5"
    finally:
        stop_test_server(server2, app2)
    server3, app3 = start_test_server(tmp_path, monkeypatch, max_browsers=3)
    try:
        assert app3.max_browsers == 3 and app3.runner.max_browsers == 3
    finally:
        stop_test_server(server3, app3)


def seed_atoms(app) -> dict[str, dict]:
    specs = [
        ("goto", "https://example.test/home", "打开首页", {"type": "goto", "url": "https://example.test/home", "timeoutMs": 10000}),
        ("title", "page", "读取页面标题", {"type": "title", "pageUrl": "https://example.test/home"}),
        ("sleep", "timer", "阅读停留", {"type": "sleep", "ms": 5}),
        ("clickText", "所有", "展开所有分类", {"type": "clickText", "text": "所有", "exact": True, "pageUrl": "https://example.test/home"}),
        ("evaluate", "expression", "读取标题表达式", {"type": "evaluate", "expression": "document.title", "awaitPromise": False, "pageUrl": "https://example.test/home"}),
    ]
    atoms = {}
    for action, target, title, payload in specs:
        atom = app.store.upsert_atomic_action(action=action, target=target, title=title, payload=payload, run_id="run-source", user_id="alice", step_index=1)
        atoms[action] = atom
    return atoms


def test_atomic_library_is_sanitized_deduplicated_and_deletable(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_test_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        atoms = seed_atoms(app)
        duplicate = app.store.upsert_atomic_action(
            action="evaluate", target="expression", title="读取标题表达式 · 再次成功",
            payload=atoms["evaluate"]["payload"], run_id="run-source-2", user_id="bob", step_index=2,
        )
        assert duplicate["id"] == atoms["evaluate"]["id"] and duplicate["successCount"] == 2
        status, listed = api(base, "GET", "/api/atomic-actions")
        assert status == 200 and len(listed["atoms"]) == 5
        serialized = json.dumps(listed, ensure_ascii=False)
        assert "document.title" not in serialized and "awaitPromise" not in serialized and "payload" not in serialized
        assert "https://example.test/home" not in serialized.replace(atoms["goto"]["target"], "")
        evaluate = next(atom for atom in listed["atoms"] if atom["action"] == "evaluate")
        assert evaluate["successCount"] == 2 and evaluate["title"] == "读取标题表达式 · 再次成功"
        assert set(public_atomic_action(atoms["fill"]).keys()) >= {"id", "action", "target", "title", "successCount"} if "fill" in atoms else True
        status, deleted = api(base, "DELETE", "/api/atomic-actions/" + atoms["sleep"]["id"])
        assert status == 200 and deleted["deleted"] is True
        status, gone = api(base, "DELETE", "/api/atomic-actions/" + atoms["sleep"]["id"])
        assert status == 404 and gone["error"]["code"] == "ATOM_NOT_FOUND"
        assert len(api(base, "GET", "/api/atomic-actions")[1]["atoms"]) == 4
    finally:
        stop_test_server(server, app)


def test_random_atomic_trajectory_runs_per_account_and_continues_after_failure(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_test_server(tmp_path, monkeypatch, max_browsers=1)
    base = app.base_url
    try:
        for user_id, role in [("alice", "操作员"), ("bob", "审核员")]:
            assert api(base, "POST", "/api/accounts", {"userId": user_id, "role": role})[0] == 201
        atoms = seed_atoms(app)
        all_ids = [atom["id"] for atom in atoms.values()]
        status, created = api(base, "POST", "/api/runs/atomic", {"userIds": ["alice", "bob"], "atomIds": all_ids, "count": 3})
        assert status == 202, created
        assert created["batchId"].startswith("batch-") and [run["userId"] for run in created["runs"]] == ["alice", "bob"]
        assert all(run["title"] == "随机动作轨迹 · 3 个动作" for run in created["runs"])
        app.runner.wait_runs(8)
        for run in created["runs"]:
            status, detail = api(base, "GET", "/api/runs/" + run["runId"])
            assert status == 200 and detail["status"] == "completed" and detail["title"] == "随机动作轨迹 · 3 个动作"
            assert [step["status"] for step in detail["steps"]] == ["completed"] * 3
            atom_ids = [step["detail"]["atomId"] for step in detail["steps"]]
            assert len(set(atom_ids)) == 3 and set(atom_ids) <= set(all_ids)
            assert all(step["detail"]["source"] == "atomic_replay" for step in detail["steps"])
            assert len(detail["actions"]) == 3 and all(action["ok"] for action in detail["actions"])
        assert app.runner.list_sessions() == []
        assert len(app.worker.action_calls) == 6

        status, defaulted = api(base, "POST", "/api/runs/atomic", {"userIds": ["alice"], "atomIds": all_ids[:2]})
        assert status == 202 and defaulted["runs"][0]["title"] == "随机动作轨迹 · 2 个动作"
        app.runner.wait_runs(8)
        detail = api(base, "GET", "/api/runs/" + defaulted["runs"][0]["runId"])[1]
        assert detail["status"] == "completed" and len(detail["steps"]) == 2 and {s["detail"]["atomId"] for s in detail["steps"]} == set(all_ids[:2])

        failing = app.store.upsert_atomic_action(action="evaluate", target="expression", title="可能失败的表达式", payload={"type": "evaluate", "expression": "FAIL", "awaitPromise": False, "pageUrl": "https://example.test/home"}, run_id="run-source", user_id="alice", step_index=3)
        status, mixed = api(base, "POST", "/api/runs/atomic", {"userIds": ["alice"], "atomIds": [all_ids[0], all_ids[1], failing["id"]], "count": 3})
        assert status == 202
        app.runner.wait_runs(8)
        detail = api(base, "GET", "/api/runs/" + mixed["runs"][0]["runId"])[1]
        assert detail["status"] == "failed" and "1/3 个原子动作执行失败" in detail["error"]
        assert [step["status"] for step in detail["steps"]].count("completed") == 2
        assert [step["status"] for step in detail["steps"]].count("failed") == 1
        assert len(detail["actions"]) == 3 and [action["ok"] for action in detail["actions"]].count(False) == 1
        assert all(action["runId"] == detail["runId"] for action in detail["actions"])

        for bad_body, expected_status, expected_code in [
            ({"userIds": [], "atomIds": all_ids}, 400, "INVALID_ATOMIC_RUN"),
            ({"userIds": ["alice"], "atomIds": []}, 400, "INVALID_ATOMIC_RUN"),
            ({"userIds": ["alice", "alice"], "atomIds": all_ids}, 400, "INVALID_ATOMIC_RUN"),
            ({"userIds": ["alice"], "atomIds": [all_ids[0], all_ids[0]]}, 400, "INVALID_ATOMIC_RUN"),
            ({"userIds": ["alice"], "atomIds": all_ids, "count": 0}, 400, "INVALID_ATOMIC_RUN"),
            ({"userIds": ["alice"], "atomIds": all_ids, "count": len(all_ids) + 1}, 400, "INVALID_ATOMIC_RUN"),
            ({"userIds": ["alice"], "atomIds": all_ids, "count": True}, 400, "INVALID_ATOMIC_RUN"),
            ({"userIds": ["nobody"], "atomIds": all_ids}, 404, "ACCOUNT_NOT_FOUND"),
            ({"userIds": ["alice"], "atomIds": ["atom-missing"]}, 404, "ATOM_NOT_FOUND"),
        ]:
            status, invalid = api(base, "POST", "/api/runs/atomic", bad_body)
            assert status == expected_status and invalid["error"]["code"] == expected_code, (bad_body, invalid)
    finally:
        stop_test_server(server, app)


def test_sample_atomic_actions_is_random_without_replacement() -> None:
    atoms = [{"id": f"atom-{i}", "payload": {"type": "title"}} for i in range(6)]
    picked = sample_atomic_actions(atoms, 4, rng=random.Random(7))
    assert len(picked) == 4 and len({atom["id"] for atom in picked}) == 4
    full = sample_atomic_actions(atoms, None, rng=random.Random(11))
    assert len(full) == 6 and {atom["id"] for atom in full} == {f"atom-{i}" for i in range(6)}
    assert [atom["id"] for atom in full] != [f"atom-{i}" for i in range(6)]
    with pytest.raises(ValueError):
        sample_atomic_actions(atoms, 0)
    with pytest.raises(ValueError):
        sample_atomic_actions(atoms, 7)
    with pytest.raises(ValueError):
        sample_atomic_actions([], 1)


def test_opening_account_performs_login_and_reports_logged_in_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    login = json.dumps({"usernameSelector": "#user", "passwordSelector": "#pass", "submitSelector": "#go", "successPathExcludes": "/login", "timeoutMs": 1000})
    server, app = start_test_server(tmp_path, monkeypatch, login=login)
    base = app.base_url
    try:
        assert api(base, "POST", "/api/accounts", {"userId": "alice", "role": "操作员", "password": "secret-alice"})[0] == 201
        assert api(base, "POST", "/api/accounts", {"userId": "bob", "role": "审核员", "password": "secret-bob"})[0] == 201
        status, opened = api(base, "POST", "/api/sessions", {"userId": "alice"})
        assert status == 200 and opened["loggedIn"] is True
        evals = [params for method, params in app.worker.calls if method == "repl.eval"]
        assert len(evals) == 1 and "secret-alice" in evals[0]["code"]
        payload = api(base, "GET", "/api/accounts")[1]
        assert payload["loginEnabled"] is True
        alice = next(account for account in payload["accounts"] if account["userId"] == "alice")
        assert alice["session"]["loggedIn"] is True and "secret-alice" not in json.dumps(payload)
        again = api(base, "POST", "/api/sessions", {"userId": "alice"})
        assert again[0] == 200 and again[1]["loggedIn"] is True
        assert len([1 for method, _ in app.worker.calls if method == "repl.eval"]) == 1
        assert api(base, "DELETE", "/api/sessions/alice")[0] == 200
        closed = api(base, "GET", "/api/accounts")[1]
        assert next(account for account in closed["accounts"] if account["userId"] == "alice")["session"] is None
        app.worker.repl_error = "Error: login rejected for bob secret-bob"
        status, failed = api(base, "POST", "/api/sessions", {"userId": "bob"})
        assert status == 409 and failed["error"]["code"] == "SESSION_OPEN_FAILED"
        message = failed["error"]["message"]
        assert message.startswith("登录失败：") and "[redacted]" in message
        assert "secret-bob" not in message and "bob" not in message
        after = api(base, "GET", "/api/accounts")[1]
        assert next(account for account in after["accounts"] if account["userId"] == "bob")["session"] is None
        assert app.worker.sessions == {}
    finally:
        stop_test_server(server, app)


def test_opening_account_without_credentials_keeps_plain_open_state(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_test_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        assert api(base, "POST", "/api/accounts", {"userId": "nopass", "role": "审核员"})[0] == 201
        status, opened = api(base, "POST", "/api/sessions", {"userId": "nopass"})
        assert status == 200 and opened["loggedIn"] is False
        assert not any(method == "repl.eval" for method, _ in app.worker.calls)
        payload = api(base, "GET", "/api/accounts")[1]
        assert payload["loginEnabled"] is False and payload["accounts"][0]["session"]["loggedIn"] is False
    finally:
        stop_test_server(server, app)


def _standard_action(action_id: str, name: str, method: str, code: str, nature: str, type_name: str, module: str, usage: int) -> dict:
    return {
        "action_id": action_id, "action_name": name, "method": method, "action_key": method + "::" + name,
        "nature": nature, "action_type": type_name, "action_type_code": code, "data_impact": "只读/分析/导出" if nature == "读取/分析/导出" else "修改业务数据",
        "business_module": module, "business_modules": [module], "controller": "com.example." + module + "Controller",
        "primary_license_category": "业务许可", "license_packages": ["module_d"],
        "primary_license_function": "module_d3", "license_functions": ["module_d3"],
        "usage_count": usage, "usage_share_pct": 0.0,
        "success_count": usage - 1, "failure_count": 1, "success_rate_pct": round((usage - 1) * 100 / usage, 4),
        "user_count": 5, "first_seen": "2026-10-01 10:00:00", "last_seen": "2026-12-21 09:00:00",
        "duration_ms_avg": 12.5, "duration_ms_p95": 20.0, "duration_ms_max": 30, "top_users": "alice（10条）",
        "common_failures": "", "tags": ["查询" if nature == "读取/分析/导出" else "新增"],
    }


def _standard_payload(extra_action: bool = False) -> dict:
    actions = [
        _standard_action("ACT-0001", "根据ID查询CASE变更", "readById", "READ_DETAIL", "读取/分析/导出", "详情查询", "CaseChange", 10),
        _standard_action("ACT-0002", "查询ITEMLIST状态", "status", "READ_LIST_OR_STATUS", "读取/分析/导出", "列表/检索/状态查询", "SamplePart", 8),
        _standard_action("ACT-0043", "创建CASE变更", "create", "WRITE_CREATE_ADD", "核心写入", "新增/创建/复制/添加", "CaseChange", 5),
        _standard_action("ACT-0156", "删除CASE变更", "delete", "WRITE_DELETE_REMOVE", "核心写入", "删除/移除/解除关联", "CaseChange", 2),
    ]
    if extra_action:
        actions.append(_standard_action("ACT-0999", "测试新增动作", "probe", "READ_DETAIL", "读取/分析/导出", "详情查询", "Probe", 1))
    taxonomy = [
        {"code": "READ_DETAIL", "nature": "读取/分析/导出", "name": "详情查询"},
        {"code": "READ_LIST_OR_STATUS", "nature": "读取/分析/导出", "name": "列表/检索/状态查询"},
        {"code": "WRITE_CREATE_ADD", "nature": "核心写入", "name": "新增/创建/复制/添加"},
        {"code": "WRITE_DELETE_REMOVE", "nature": "核心写入", "name": "删除/移除/解除关联"},
    ]
    total_usage = sum(action["usage_count"] for action in actions)
    for action in actions:
        action["usage_share_pct"] = round(action["usage_count"] * 100 / total_usage, 3)
    for entry in taxonomy:
        entry["action_entries"] = sum(1 for action in actions if action["action_type_code"] == entry["code"])
        entry["usage_count"] = sum(action["usage_count"] for action in actions if action["action_type_code"] == entry["code"])
    return {"schema_version": "1.0", "name": "系统操作动作库", "description": "测试标准动作库", "source": {"file": "fixture.xlsx", "rows": 25}, "totals": {"action_entries": len(actions)}, "taxonomy": taxonomy, "actions": actions}


def _write_standard(path: Path, payload: dict) -> Path:
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def test_standard_library_loader_rejects_corrupt_and_inconsistent_payloads(tmp_path: Path) -> None:
    good = _write_standard(tmp_path / "good.json", _standard_payload())
    library = load_standard_library(good)
    assert len(library["actions"]) == 4 and len(library["taxonomy"]) == 4 and len(library["source_sha256"]) == 64
    duplicate = _standard_payload()
    duplicate["actions"][1]["action_id"] = "ACT-0001"
    with pytest.raises(ValueError, match="action_id 重复"):
        load_standard_library(_write_standard(tmp_path / "duplicate.json", duplicate))
    wrong_nature = _standard_payload()
    wrong_nature["actions"][0]["nature"] = "核心写入"
    with pytest.raises(ValueError, match="nature"):
        load_standard_library(_write_standard(tmp_path / "nature.json", wrong_nature))
    missing_taxonomy = _standard_payload()
    missing_taxonomy["actions"][0]["action_type_code"] = "NOT_DEFINED"
    with pytest.raises(ValueError, match="taxonomy"):
        load_standard_library(_write_standard(tmp_path / "taxonomy.json", missing_taxonomy))
    bad_totals = _standard_payload()
    bad_totals["totals"]["action_entries"] = 99
    with pytest.raises(ValueError, match="action_entries"):
        load_standard_library(_write_standard(tmp_path / "totals.json", bad_totals))
    bad_json = tmp_path / "bad.json"
    bad_json.write_text("{not-json", encoding="utf-8")
    with pytest.raises(ValueError, match="无法解析"):
        load_standard_library(bad_json)
    with pytest.raises(ValueError, match="schema_version"):
        load_standard_library(_write_standard(tmp_path / "schema.json", {**_standard_payload(), "schema_version": "9.0"}))


def test_standard_library_import_versions_sets_and_preserves_runtime_actions(tmp_path: Path) -> None:
    store = Store(tmp_path / "operations.sqlite")
    store.upsert_atomic_action(action="evaluate", target="expression", title="旧标准动作", payload={"type": "evaluate", "expression": "1"}, run_id="old", user_id="alice", step_index=1)
    assert len(store.list_atomic_actions()) == 1
    library = load_standard_library(_write_standard(tmp_path / "library.json", _standard_payload()))
    meta = store.import_standard_library(library, source_file="library.json")
    assert meta["actionCount"] == 4 and meta["schemaVersion"] == "1.0" and meta["sourceSha256"] == library["source_sha256"]
    # Runtime lower-level executable actions are a separate concept and must remain available for random trajectories/audit.
    assert len(store.list_atomic_actions()) == 1
    page = store.list_standard_actions(limit=2)
    assert page["total"] == 4 and len(page["actions"]) == 2 and page["actions"][0]["actionId"] == "ACT-0001"
    assert page["facets"]["natures"] == [{"value": "读取/分析/导出", "count": 2}, {"value": "核心写入", "count": 2}] or {item["value"]: item["count"] for item in page["facets"]["natures"]} == {"读取/分析/导出": 2, "核心写入": 2}
    assert len(page["facets"]["types"]) == 4 and {item["value"] for item in page["facets"]["modules"]} == {"CaseChange", "SamplePart"}
    assert store.list_standard_actions(q="readById")["total"] == 1
    assert store.list_standard_actions(q="%")["total"] == 0
    assert store.list_standard_actions(nature="核心写入")["total"] == 2
    assert store.list_standard_actions(action_type="WRITE_DELETE_REMOVE")["total"] == 1
    assert store.list_standard_actions(module="SamplePart")["total"] == 1
    assert store.list_standard_actions(limit=1, offset=2)["actions"][0]["actionId"] == "ACT-0043"
    # Re-importing the same source hash is idempotent; new runtime atoms remain available.
    store.upsert_atomic_action(action="observe", target="page", title="新可执行动作", payload={"type": "observe"}, run_id="new", user_id="alice", step_index=1)
    same = store.import_standard_library(library)
    assert same["setId"] == meta["setId"] and len(store.list_atomic_actions()) == 2
    # A new source replaces the old set only after all new rows are staged; a failed stage keeps the old active set.
    next_library = load_standard_library(_write_standard(tmp_path / "library-v2.json", _standard_payload(extra_action=True)))
    broken = {**next_library, "source_sha256": "f" * 64, "actions": [{"action_id": "BROKEN"}]}
    with pytest.raises(KeyError):
        store.import_standard_library(broken)
    assert store.standard_library_meta()["setId"] == meta["setId"] and store.list_standard_actions()["total"] == 4
    updated = store.import_standard_library(next_library)
    assert updated["setId"] > meta["setId"] and updated["actionCount"] == 5
    assert store.list_standard_actions()["total"] == 5 and len(store.list_atomic_actions()) == 2
    assert store.list_standard_actions(q="probe")["total"] == 1


def test_standard_actions_api_lists_filters_paginates_and_syncs_with_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    source = _write_standard(tmp_path / "action-library.json", _standard_payload())
    server, app = start_test_server(tmp_path, monkeypatch, standard_actions_file=source)
    base = app.base_url
    try:
        status, page = api(base, "GET", "/api/standard-actions?limit=2&offset=0")
        assert status == 200 and page["total"] == 4 and len(page["actions"]) == 2 and page["library"]["actionCount"] == 4
        assert page["actions"][0]["actionId"] == "ACT-0001" and "raw_json" not in json.dumps(page)
        assert page["facets"]["natures"] and len(page["facets"]["types"]) == 4
        status, filtered = api(base, "GET", "/api/standard-actions?nature=" + __import__("urllib.parse").parse.quote("核心写入") + "&limit=10")
        assert status == 200 and filtered["total"] == 2 and {a["actionTypeCode"] for a in filtered["actions"]} == {"WRITE_CREATE_ADD", "WRITE_DELETE_REMOVE"}
        assert api(base, "GET", "/api/standard-actions?q=ITEMLIST")[1]["total"] == 1
        assert api(base, "GET", "/api/standard-actions?module=CaseChange&type=READ_DETAIL")[1]["total"] == 1
        for query in ("limit=0", "limit=201", "offset=-1", "limit=x"):
            status, invalid = api(base, "GET", "/api/standard-actions?" + query)
            assert status == 400 and invalid["error"]["code"] == "INVALID_PAGINATION"
        # A broken source must not replace an already active library.
        source.write_text("{broken", encoding="utf-8")
        status, failed = api(base, "POST", "/api/standard-actions/sync", {})
        assert status == 422 and failed["error"]["code"] == "INVALID_STANDARD_LIBRARY"
        assert api(base, "GET", "/api/standard-actions")[1]["total"] == 4
        _write_standard(source, _standard_payload(extra_action=True))
        status, synced = api(base, "POST", "/api/standard-actions/sync", {})
        assert status == 200 and synced["library"]["actionCount"] == 5 and synced["syncError"] is None
        assert api(base, "GET", "/api/standard-actions")[1]["total"] == 5
    finally:
        stop_test_server(server, app)
