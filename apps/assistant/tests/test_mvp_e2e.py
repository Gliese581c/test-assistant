from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from test_assistant.accounts import Account, save_accounts_file
from test_assistant.config import Settings
from test_assistant.server import create_server


TARGET_HTML = """<!doctype html><html><head><meta charset="utf-8"><title>Operation Target</title></head><body>
<input id="name" placeholder="name"><button id="go">Go</button><div id="out">idle</div>
<script>document.getElementById("go").addEventListener("click", function () {
  var value = document.getElementById("name").value;
  localStorage.setItem("seen", value);
  document.getElementById("out").textContent = "saved:" + value;
});</script></body></html>"""


class TargetHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        body = TARGET_HTML.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args) -> None:
        pass


def http_json(base_url: str, method: str, path: str, body: dict | None = None, timeout: float = 30.0) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    request = Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=timeout) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


def wait_run(base_url: str, run_id: str, timeout: float = 90.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status, detail = http_json(base_url, "GET", f"/api/runs/{run_id}")
        assert status == 200, detail
        if detail["status"] in {"completed", "failed"}:
            return detail
        time.sleep(0.15)
    raise AssertionError(f"run {run_id} did not finish in {timeout}s")


def test_real_worker_isolates_users_dwells_and_records_two_log_layers(tmp_path) -> None:
    target = ThreadingHTTPServer(("127.0.0.1", 0), TargetHandler)
    target_thread = threading.Thread(target=target.serve_forever, daemon=True)
    target_thread.start()
    target_origin = f"http://127.0.0.1:{target.server_address[1]}"
    data_dir = tmp_path / "data"
    settings = Settings.create(
        data_dir=data_dir,
        port=0,
        max_browsers=2,
        dwell=json.dumps({"type": "uniform", "minMs": 5, "maxMs": 20}),
        login="off",
        accounts_file=data_dir / "accounts.local.tsv",
    )
    save_accounts_file(settings.accounts_file, [
        Account("alice", "操作员", "张三", "pw-alice-secret"),
        Account("bob", "审核员", "李四", "pw-bob-secret"),
    ])
    server, app = create_server(settings)
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()
    base_url = app.base_url
    try:
        status, accounts = http_json(base_url, "GET", "/api/accounts")
        assert status == 200
        assert [item["userId"] for item in accounts["accounts"]] == ["alice", "bob"]
        assert accounts["dwell"] == {"type": "uniform", "minMs": 5, "maxMs": 20}
        assert accounts["maxBrowsers"] == 2
        public_text = json.dumps(accounts, ensure_ascii=False)
        assert "pw-alice-secret" not in public_text and "password" not in public_text
        assert all(item["session"] is None for item in accounts["accounts"])

        status, alice_session = http_json(base_url, "POST", "/api/sessions", {"userId": "alice"})
        assert status == 200, alice_session
        assert alice_session["userId"] == "alice" and alice_session["role"] == "操作员"
        assert alice_session["dwell"]["type"] == "uniform" and alice_session["dwell"]["seed"] >= 0
        status, bob_session = http_json(base_url, "POST", "/api/sessions", {"userId": "bob"})
        assert status == 200, bob_session
        assert bob_session["userId"] == "bob" and bob_session["sessionId"] != alice_session["sessionId"]
        status, again = http_json(base_url, "POST", "/api/sessions", {"userId": "alice"})
        assert status == 200 and again["sessionId"] == alice_session["sessionId"]

        alice_code = "\n".join([
            f"const page = await browser.goto({json.dumps(target_origin)});",
            "const ready = await browser.waitForSelector(\"#name\", 5000);",
            "if (!ready) throw new Error(\"target not ready\");",
            "const filled = await browser.fill(\"#name\", \"AliceValue\");",
            "const clicked = await browser.click(\"#go\");",
            "({ filled, clicked, title: page.title });",
        ])
        status, run = http_json(base_url, "POST", "/api/runs", {"userId": "alice", "title": "报销草稿录入", "code": alice_code})
        assert status == 202, run
        alice_run = wait_run(base_url, run["runId"])
        assert alice_run["status"] == "completed", alice_run
        assert alice_run["userId"] == "alice" and alice_run["role"] == "操作员"
        assert len(alice_run["steps"]) == 1 and alice_run["steps"][0]["status"] == "completed"
        assert alice_run["steps"][0]["userId"] == "alice" and alice_run["steps"][0]["role"] == "操作员"
        actions = alice_run["actions"]
        action_names = [item["action"] for item in actions]
        assert action_names[:3] == ["goto", "dwell", "waitForSelector"], action_names
        assert "fill" in action_names and "click" in action_names
        assert action_names.count("dwell") == 3, action_names
        assert all(item["userId"] == "alice" and item["role"] == "操作员" for item in actions)
        assert all(item["runId"] == run["runId"] and item["stepIndex"] == 0 for item in actions)
        fill_action = next(item for item in actions if item["action"] == "fill")
        assert fill_action["target"] == "#name" and fill_action["detail"] == {"valueLength": 10}
        dwells = [item for item in actions if item["action"] == "dwell"]
        assert [item["detail"]["sampleIndex"] for item in dwells] == [1, 2, 3]
        assert all(5 <= item["detail"]["sampledMs"] <= 20 and item["detail"]["seed"] == alice_session["dwell"]["seed"] for item in dwells)
        serialized = json.dumps(alice_run, ensure_ascii=False)
        for secret in ("AliceValue", "pw-alice-secret", "pw-bob-secret"):
            assert secret not in serialized
        assert "report" not in alice_run and "evidence" not in alice_run and "experiences" not in alice_run

        bob_code = "\n".join([
            f"await browser.goto({json.dumps(target_origin)});",
            "await browser.waitForSelector(\"#name\", 5000);",
            "await browser.fill(\"#name\", \"BobValue\");",
            "await browser.click(\"#go\");",
            "const out = await browser.text(\"#out\");",
            "if (out !== \"saved:BobValue\") throw new Error(\"bob write failed: \" + out);",
            "out;",
        ])
        status, bob_run_created = http_json(base_url, "POST", "/api/runs", {"userId": "bob", "title": "第二用户操作", "steps": [{"title": "填写并核对", "code": bob_code}]})
        assert status == 202, bob_run_created
        bob_run = wait_run(base_url, bob_run_created["runId"])
        assert bob_run["status"] == "completed", bob_run
        assert all(item["userId"] == "bob" and item["role"] == "审核员" for item in bob_run["steps"] + bob_run["actions"])
        assert {"goto", "waitForSelector", "fill", "click", "text", "dwell"} <= {item["action"] for item in bob_run["actions"]}

        # Each user keeps their own cookies/localStorage: Alice still sees her value after Bob wrote his.
        alice_check = "const value = await browser.evaluate(\"localStorage.getItem('seen')\"); if (value !== \"AliceValue\") throw new Error(\"isolation broken: \" + value); value;"
        status, check_created = http_json(base_url, "POST", "/api/runs", {"userId": "alice", "title": "隔离回读", "code": alice_check})
        assert status == 202, check_created
        alice_check_run = wait_run(base_url, check_created["runId"])
        assert alice_check_run["status"] == "completed", alice_check_run
        bob_check = "const value = await browser.evaluate(\"localStorage.getItem('seen')\"); if (value !== \"BobValue\") throw new Error(\"isolation broken: \" + value); value;"
        status, check_bob_created = http_json(base_url, "POST", "/api/runs", {"userId": "bob", "title": "隔离回读", "code": bob_check})
        assert status == 202, check_bob_created
        assert wait_run(base_url, check_bob_created["runId"])["status"] == "completed"

        status, listed = http_json(base_url, "GET", "/api/runs?userId=alice&limit=10")
        assert status == 200 and listed["runs"] and all(item["userId"] == "alice" for item in listed["runs"])
        status, typed_logs = http_json(base_url, "GET", "/api/actions?userId=bob&limit=100")
        assert status == 200 and typed_logs["actions"] and all(item["userId"] == "bob" for item in typed_logs["actions"])
        status, accounts_after = http_json(base_url, "GET", "/api/accounts")
        states = {item["userId"]: item["session"] for item in accounts_after["accounts"]}
        assert states["alice"]["sessionId"] == alice_session["sessionId"] and states["bob"]["sessionId"] == bob_session["sessionId"]

        status, closed = http_json(base_url, "DELETE", "/api/sessions/bob")
        assert status == 200 and closed["closed"] is True
        status, accounts_closed = http_json(base_url, "GET", "/api/accounts")
        states = {item["userId"]: item["session"] for item in accounts_closed["accounts"]}
        assert states["bob"] is None and states["alice"] is not None
        status, error = http_json(base_url, "GET", "/api/runs/run-missing")
        assert status == 404 and error["error"]["code"] == "RUN_NOT_FOUND"
    finally:
        http_json_quiet(base_url, "DELETE", "/api/sessions/alice")
        server.shutdown()
        server.server_close()
        app.close()
        target.shutdown()
        target.server_close()


def http_json_quiet(base_url: str, method: str, path: str) -> None:
    try:
        http_json(base_url, method, path, timeout=10)
    except Exception:
        pass


LOGIN_HTML = """<!doctype html><html><head><meta charset="utf-8"><title>目标系统 Login</title></head><body>
<form onsubmit="return false"><input placeholder="请输入账号"><input placeholder="请输入密码" type="password"><button type="submit" onclick="go(); return false;">登 录</button></form>
<div id="err"></div>
<script>function go(){ var u=document.querySelectorAll("input")[0].value; var p=document.querySelectorAll("input")[1].value;
if(u==="alice" && p==="pw-login-secret"){ window.location.href="/app/home"; } else { document.getElementById("err").textContent="账号或密码错误"; }}</script>
</body></html>"""


class LoginTargetHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        if self.path == "/app/home":
            body = "<!doctype html><html><head><title>目标系统 Home</title></head><body><h1 id=\"home\">登录成功</h1></body></html>".encode("utf-8")
        else:
            body = LOGIN_HTML.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args) -> None:
        pass


def test_auto_login_runs_once_per_session_and_never_logs_password(tmp_path) -> None:
    target = ThreadingHTTPServer(("127.0.0.1", 0), LoginTargetHandler)
    threading.Thread(target=target.serve_forever, daemon=True).start()
    origin = f"http://127.0.0.1:{target.server_address[1]}"
    data_dir = tmp_path / "login-data"
    settings = Settings.create(
        data_dir=data_dir,
        port=0,
        max_browsers=2,
        target_url=origin + "/app/login?redirect=%2Findex",
        dwell="off",
        login=json.dumps({"timeoutMs": 3500}),
        accounts_file=data_dir / "accounts.local.tsv",
    )
    save_accounts_file(settings.accounts_file, [
        Account("alice", "操作员", "张三", "pw-login-secret"),
        Account("mallory", "外部人员", "测试", "wrong-login-secret"),
    ])
    server, app = create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = app.base_url
    try:
        status, accounts = http_json(base_url, "GET", "/api/accounts")
        assert status == 200 and accounts["targetUrl"] == origin + "/app/login?redirect=%2Findex"
        assert all(item["hasPassword"] for item in accounts["accounts"])
        assert "pw-login-secret" not in json.dumps(accounts) and "wrong-login-secret" not in json.dumps(accounts)

        user_code = "const title = await browser.title(); if (title !== \"目标系统 Home\") throw new Error(\"not logged in: \" + title); title;"
        status, created = http_json(base_url, "POST", "/api/runs", {"userId": "alice", "title": "自动登录后读取", "code": user_code})
        assert status == 202, created
        first = wait_run(base_url, created["runId"])
        assert first["status"] == "completed", first
        assert [(step["stepIndex"], step["title"], step["status"]) for step in first["steps"]] == [(0, "登录目标系统", "completed"), (1, "自动登录后读取", "completed")]
        assert all(step["userId"] == "alice" and step["role"] == "操作员" for step in first["steps"])
        assert all(action["userId"] == "alice" and action["role"] == "操作员" for action in first["actions"])
        login_actions = [action for action in first["actions"] if action["stepIndex"] == 0]
        user_actions = [action for action in first["actions"] if action["stepIndex"] == 1]
        assert [action["action"] for action in login_actions[:5]] == ["goto", "waitForSelector", "fill", "fill", "click"], login_actions
        assert [action["detail"].get("valueLength") for action in login_actions if action["action"] == "fill"] == [5, 15]
        assert [action["action"] for action in user_actions] == ["title"]
        serialized = json.dumps(first, ensure_ascii=False)
        assert "pw-login-secret" not in serialized and "wrong-login-secret" not in serialized
        assert "browser.fill" not in serialized
        # The selectors may appear as action targets, but password values and REPL code are never stored.
        assert all(set(action["detail"]) <= {"title", "valueLength", "url", "nodes", "resultLength", "expressionLength", "error"} for action in first["actions"])

        status, second_created = http_json(base_url, "POST", "/api/runs", {"userId": "alice", "title": "复用已登录会话", "code": "await browser.url();"})
        assert status == 202, second_created
        second = wait_run(base_url, second_created["runId"])
        assert second["status"] == "completed", second
        assert [(step["stepIndex"], step["title"]) for step in second["steps"]] == [(0, "复用已登录会话")]
        assert all(action["stepIndex"] == 0 and action["action"] == "url" for action in second["actions"])

        status, failed_created = http_json(base_url, "POST", "/api/runs", {"userId": "mallory", "title": "登录失败验证", "code": "await browser.title();"})
        assert status == 202, failed_created
        failed = wait_run(base_url, failed_created["runId"])
        assert failed["status"] == "failed"
        assert len(failed["steps"]) == 1 and failed["steps"][0]["title"] == "登录目标系统" and failed["steps"][0]["status"] == "failed"
        failed_text = json.dumps(failed, ensure_ascii=False)
        assert "wrong-login-secret" not in failed_text and "mallory" in failed_text
        assert "离开登录页" in failed["error"]
        assert failed["actions"] and all(action["stepIndex"] == 0 for action in failed["actions"])
        # User steps never ran when login failed.
        assert all(step["title"] == "登录目标系统" for step in failed["steps"])
    finally:
        http_json_quiet(base_url, "DELETE", "/api/sessions/alice")
        http_json_quiet(base_url, "DELETE", "/api/sessions/mallory")
        server.shutdown()
        server.server_close()
        app.close()
        target.shutdown()
        target.server_close()
