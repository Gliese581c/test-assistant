from __future__ import annotations

import base64
import io
import json
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import openpyxl
import pytest

import test_assistant.server as server_module
from test_assistant.config import Settings


class FakeWorker:
    def __init__(self, *args, **kwargs) -> None:
        self.handler = None
        self.lock = threading.Lock()
        self.next_session = 0
        self.sessions: dict[str, str] = {}
        self.active = 0
        self.max_active = 0

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def set_notification_handler(self, handler) -> None:
        self.handler = handler

    def call(self, method: str, params: dict | None = None, *, timeout=None):
        params = params or {}
        if method == "ping":
            return {"protocolVersion": 1, "pid": 1, "pool": {"maxSessions": 1, "active": 0, "waiting": 0, "sessions": []}}
        if method == "session.open":
            with self.lock:
                assert not self.sessions, "batch should release the previous session before opening the next account"
                self.next_session += 1
                session_id = f"session-{self.next_session}"
                self.sessions[session_id] = params["userId"]
                self.active += 1
                self.max_active = max(self.max_active, self.active)
                return {"sessionId": session_id, "userId": params["userId"], "role": params["role"], "headless": True}
        if method == "session.close":
            with self.lock:
                assert self.sessions.pop(params["sessionId"], None) is not None
                self.active -= 1
                return {"closed": True}
        if method == "repl.eval":
            session_id = params["sessionId"]
            with self.lock:
                user_id = self.sessions[session_id]
            assert self.handler is not None
            self.handler("browser.action", {"sessionId": session_id, "ts": "2026-12-21T00:00:00.000Z", "action": "goto", "target": "http://127.0.0.1:8765/demo/expense", "ok": True, "durationMs": 12, "detail": {"title": "Demo"}})
            self.handler("browser.action", {"sessionId": session_id, "ts": "2026-12-21T00:00:00.050Z", "action": "dwell", "target": "goto", "ok": True, "durationMs": 8, "detail": {"sampledMs": 8, "seed": 42, "sampleIndex": 1, "distribution": "uniform"}})
            return {"ok": True, "output": "", "value": user_id, "durationMs": 20}
        raise AssertionError(f"unexpected RPC {method}")


def api(base_url: str, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=8) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


def test_excel_upload_and_batch_runs_api(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(server_module, "WorkerClient", FakeWorker)
    settings = Settings.create(repo_root=tmp_path, data_dir=tmp_path / "data", port=0, max_browsers=1, dwell="off", target_url="http://127.0.0.1:8765/demo/expense", login="off")
    server, app = server_module.create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = app.base_url
    try:
        workbook = openpyxl.Workbook()
        sheet = workbook.active
        sheet.append(["角色", "账号", "姓名", "密码"])
        sheet.append(["操作员", "alice", "张三", "secret-alice"])
        sheet.append(["审核员", "bob", "李四", "secret-bob"])
        sheet.append(["财务审核", "carol", "王五", None])
        buffer = io.BytesIO()
        workbook.save(buffer)
        upload = base64.b64encode(buffer.getvalue()).decode("ascii")
        status, accounts = api(base_url, "POST", "/api/accounts/import", {"filename": "账号清单.xlsx", "contentBase64": upload})
        assert status == 200, accounts
        assert [item["userId"] for item in accounts["accounts"]] == ["alice", "bob", "carol"]
        assert "secret-alice" not in json.dumps(accounts) and "secret-bob" not in json.dumps(accounts)
        assert settings.accounts_file.is_file()

        status, created = api(base_url, "POST", "/api/runs/batch", {"userIds": ["alice", "bob", "carol"], "title": "批量运行", "code": "1 + 1"})
        assert status == 202, created
        assert created["batchId"].startswith("batch-")
        assert [run["userId"] for run in created["runs"]] == ["alice", "bob", "carol"]
        app.runner.wait_runs(8)
        for run in created["runs"]:
            status, detail = api(base_url, "GET", "/api/runs/" + run["runId"])
            assert status == 200 and detail["status"] == "completed"
            assert detail["userId"] == run["userId"]
            assert [step["status"] for step in detail["steps"]] == ["completed"]
            assert [action["action"] for action in detail["actions"]] == ["goto", "dwell"]
            assert all(action["userId"] == run["userId"] for action in detail["actions"])
        assert app.runner.list_sessions() == []
        assert app.worker.max_active == 1

        status, bad = api(base_url, "POST", "/api/runs/batch", {"userIds": [], "title": "x", "code": "1"})
        assert status == 400 and bad["error"]["code"] == "INVALID_BATCH"
        status, missing = api(base_url, "POST", "/api/runs/batch", {"userIds": ["nobody"], "title": "x", "code": "1"})
        assert status == 404 and missing["error"]["code"] == "ACCOUNT_NOT_FOUND"
        status, invalid_file = api(base_url, "POST", "/api/accounts/import", {"filename": "broken.xlsx", "contentBase64": base64.b64encode(b"not-xlsx").decode("ascii")})
        assert status == 400 and invalid_file["error"]["code"] == "INVALID_ACCOUNTS"
        assert "secret-alice" not in json.dumps(invalid_file)

        match_book = openpyxl.Workbook()
        match_sheet = match_book.active
        match_sheet.append(["姓名"])
        match_sheet.append(["张三"])
        match_sheet.append(["bob"])
        match_sheet.append(["不存在"])
        match_buffer = io.BytesIO()
        match_book.save(match_buffer)
        match_upload = base64.b64encode(match_buffer.getvalue()).decode("ascii")
        status, matched = api(base_url, "POST", "/api/accounts/match", {"filename": "选人名单.xlsx", "contentBase64": match_upload})
        assert status == 200, matched
        assert matched["matchedUserIds"] == ["alice", "bob"]
        assert matched["matchedCount"] == 2 and matched["missingCount"] == 1 and matched["duplicateCount"] == 0
        status, pasted_match = api(base_url, "POST", "/api/accounts/match", {"content": "账号\n王五\nbob\nalice\n"})
        assert status == 200, pasted_match
        assert pasted_match["matchedUserIds"] == ["carol", "bob", "alice"]
        assert pasted_match["rowCount"] == 3 and pasted_match["missingCount"] == 0
        status, unmatched = api(base_url, "POST", "/api/accounts/match", {"content": "不存在\n"})
        assert status == 200 and unmatched["matchedUserIds"] == [] and unmatched["missingCount"] == 1
        status, unchanged = api(base_url, "GET", "/api/accounts")
        assert status == 200 and [item["userId"] for item in unchanged["accounts"]] == ["alice", "bob", "carol"]
        assert "secret-alice" not in json.dumps(pasted_match) and "secret-bob" not in json.dumps(pasted_match)
    finally:
        server.shutdown()
        server.server_close()
        app.close()
