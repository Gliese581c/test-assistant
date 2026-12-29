from __future__ import annotations

import json
import threading
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

import test_assistant.server as server_module
from test_assistant.accounts import Account
from test_assistant.config import DEFAULT_TARGET_URL, Settings


class FakeWorker:
    def __init__(self, *args, **kwargs) -> None:
        self.calls: list[tuple[str, dict]] = []
        self.sessions: dict[str, dict] = {}
        self.next_session = 0
        self.handler = None
        self.lock = threading.Lock()

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def set_notification_handler(self, handler) -> None:
        self.handler = handler

    def pool_view(self) -> dict:
        return {"maxSessions": 2, "active": len(self.sessions), "waiting": 0, "sessions": []}

    def call(self, method: str, params: dict | None = None, *, timeout=None):
        params = params or {}
        with self.lock:
            self.calls.append((method, json.loads(json.dumps(params))))
        if method == "ping":
            return {"protocolVersion": 1, "pid": 1, "pool": self.pool_view()}
        if method == "diagnostics.browser":
            return {"found": True, "executable": "C:/fake/chrome.exe", "checked": ["C:/fake/chrome.exe"], "headless": True, "source": "explicit"}
        if method == "pool.setMaxSessions":
            return self.pool_view()
        if method == "session.open":
            with self.lock:
                self.next_session += 1
                session_id = f"session-{self.next_session}"
                self.sessions[session_id] = {"sessionId": session_id, **params}
                return {"sessionId": session_id, "headless": True, "artifactDir": f"C:/fake/artifacts/{session_id}"}
        if method == "session.close":
            with self.lock:
                self.sessions.pop(params.get("sessionId"), None)
            return {"closed": True}
        raise AssertionError(f"unexpected RPC {method}")

    def open_params(self) -> list[dict]:
        return [params for method, params in self.calls if method == "session.open"]


def json_request(base_url: str, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=8) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


def start_server(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    config: dict | None = None,
    config_bytes: bytes | None = None,
    login: str | None = "off",
    target_url: str | None = "https://initial.example.test/app",
):
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    monkeypatch.setattr(server_module, "WorkerClient", FakeWorker)
    repo = tmp_path / "repo"
    repo.mkdir(parents=True, exist_ok=True)
    if config_bytes is not None:
        (repo / "config.local.json").write_bytes(config_bytes)
    elif config is not None:
        (repo / "config.local.json").write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    settings = Settings.create(repo_root=repo, data_dir=tmp_path / "data", port=0, dwell="off", login=login, target_url=target_url)
    server, app = server_module.create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, app


def stop_server(server, app) -> None:
    server.shutdown()
    server.server_close()
    app.close()


def test_target_settings_api_updates_services_catalog_diagnostics_accounts_and_sessions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    original_config = {
        "llm": {"baseUrl": "http://127.0.0.1:9999/v1", "apiKey": "fake-file-key", "model": "fake-model"},
        "targetUrl": "https://old.example.test/start",
        "custom": {"keep": True},
    }
    server, app = start_server(tmp_path, monkeypatch, config=original_config, target_url=None)
    base = app.base_url
    try:
        assert app.settings.target_url == "https://old.example.test/start"
        assert app.settings.target_url_source == "file"
        app.runner.add_account(Account(user_id="alice", role="操作员"))
        old_session = app.runner.open_session("alice")
        old_session_id = old_session["sessionId"]
        old_open = app.worker.open_params()[-1]
        assert old_open["policy"]["allowedDomains"] == list(app.settings.allowed_domains)
        assert "https://new.example.test" not in old_open["policy"]["allowedDomains"]

        status, initial_accounts = json_request(base, "GET", "/api/accounts")
        assert status == 200 and initial_accounts["targetUrl"] == "https://old.example.test/start"
        status, initial_diag = json_request(base, "GET", "/api/diagnostics")
        assert status == 200 and initial_diag["targetUrl"] == "https://old.example.test/start"

        new_target = "https://new.example.test/console?x=1#y"
        status, updated = json_request(base, "PUT", "/api/settings/target", {"targetUrl": new_target})
        assert status == 200
        assert updated == {"targetUrl": new_target, "allowedDomains": [], "loginEnabled": False}
        assert app.settings.target_url == new_target
        assert app.settings.target_url_source == "runtime"
        assert app.runner.settings is app.settings
        assert app.simulations.settings is app.settings
        assert app.residents.simulations.settings is app.settings
        assert "https://new.example.test" in app.settings.allowed_domains
        assert "https://old.example.test" not in app.settings.allowed_domains
        assert app.runner.list_sessions() == []
        assert any(method == "session.close" and params.get("sessionId") == old_session_id for method, params in app.worker.calls)
        assert app.worker.sessions == {}

        config_path = tmp_path / "repo" / "config.local.json"
        saved = json.loads(config_path.read_text(encoding="utf-8"))
        assert saved["targetUrl"] == new_target
        assert saved["llm"] == original_config["llm"]
        assert saved["custom"] == original_config["custom"]

        status, accounts = json_request(base, "GET", "/api/accounts")
        assert status == 200 and accounts["targetUrl"] == new_target
        status, diagnostics = json_request(base, "GET", "/api/diagnostics")
        assert status == 200 and diagnostics["targetUrl"] == new_target
        status, catalog = json_request(base, "GET", "/api/sim/catalog")
        assert status == 200 and catalog["limits"]["targetUrl"] == new_target

        reopened = app.runner.open_session("alice")
        assert reopened["sessionId"] != old_session_id
        new_open = app.worker.open_params()[-1]
        assert "https://new.example.test" in new_open["policy"]["allowedDomains"]
        assert "https://old.example.test" not in new_open["policy"]["allowedDomains"]

        restarted = Settings.create(
            repo_root=tmp_path / "repo", data_dir=tmp_path / "restart-data", port=0, dwell="off", login="off",
        )
        assert restarted.target_url == new_target
        assert restarted.target_url_source == "file"
        assert "https://new.example.test" in restarted.allowed_domains
    finally:
        stop_server(server, app)


def test_target_settings_api_reports_login_enabled(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_server(tmp_path, monkeypatch, login=None)
    base = app.base_url
    try:
        status, updated = json_request(base, "PUT", "/api/settings/target", {"targetUrl": "https://login.example.test/app"})
        assert status == 200
        assert updated == {"targetUrl": "https://login.example.test/app", "allowedDomains": [], "loginEnabled": True}
    finally:
        stop_server(server, app)


def test_target_settings_api_idn_target_adds_punycode_origin(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        status, updated = json_request(base, "PUT", "/api/settings/target", {"targetUrl": "https://例子.测试/app"})
        assert status == 200
        assert updated["targetUrl"] == "https://例子.测试/app"
        assert "https://xn--fsqu00a.xn--0zwm56d" in app.settings.allowed_domains
        saved = json.loads((tmp_path / "repo" / "config.local.json").read_text(encoding="utf-8"))
        assert saved["targetUrl"] == "https://例子.测试/app"
    finally:
        stop_server(server, app)


def test_target_settings_api_rejects_invalid_targets_without_touching_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config = {"llm": {"model": "fake-model"}, "targetUrl": "https://old.example.test/app"}
    server, app = start_server(tmp_path, monkeypatch, config=config, target_url=None)
    base = app.base_url
    config_path = tmp_path / "repo" / "config.local.json"
    original = config_path.read_bytes()
    try:
        bad_payloads = (
            {"targetUrl": "https://example.invalid/x"},
            {"targetUrl": "https://app.example.invalid/index"},
            {"targetUrl": "ftp://bad.example.test/x"},
            {"targetUrl": "https://user:pass@app.example.test/x"},
            {"targetUrl": "https://app.example.test/a b"},
            {"targetUrl": "https://app.example.test/" + "a" * 2100},
            {"targetUrl": "https://app.example.test/a\nnext"},
            {"targetUrl": 123},
            {},
        )
        for payload in bad_payloads:
            status, body = json_request(base, "PUT", "/api/settings/target", payload)
            assert status == 400, payload
            assert body["error"]["code"] == "INVALID_TARGET_URL"
        assert config_path.read_bytes() == original
        assert app.settings.target_url == "https://old.example.test/app"
    finally:
        stop_server(server, app)


def test_target_settings_api_rejects_update_while_task_active(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config = {"llm": {"model": "fake-model"}, "targetUrl": "https://old.example.test/app"}
    server, app = start_server(tmp_path, monkeypatch, config=config, target_url=None)
    base = app.base_url
    config_path = tmp_path / "repo" / "config.local.json"
    original = config_path.read_bytes()
    try:
        app.runner.add_account(Account(user_id="alice", role="操作员"))
        app.runner.open_session("alice")
        monkeypatch.setattr(app.store, "active_runtime_tasks", lambda: [{"id": "sim-1", "kind": "simulation", "title": "正在运行"}])
        status, body = json_request(base, "PUT", "/api/settings/target", {"targetUrl": "https://new.example.test/app"})
        assert status == 409
        assert body["error"]["code"] == "TARGET_UPDATE_FAILED"
        assert config_path.read_bytes() == original
        assert app.settings.target_url == "https://old.example.test/app"
        assert app.runner.settings is app.settings and app.runner.settings.target_url == "https://old.example.test/app"
        assert app.simulations.settings is app.settings
        assert len(app.runner.list_sessions()) == 1
        assert not any(method == "session.close" for method, _ in app.worker.calls)

        monkeypatch.setattr(app.store, "active_runtime_tasks", lambda: [])
        app.store.create_run("run-active", "alice", "操作员", "运行中的手工任务")
        status, body = json_request(base, "PUT", "/api/settings/target", {"targetUrl": "https://new.example.test/app"})
        assert status == 409
        assert body["error"]["code"] == "TARGET_UPDATE_FAILED"
        assert config_path.read_bytes() == original
    finally:
        stop_server(server, app)


def test_target_settings_api_write_failure_is_409_and_keeps_memory_and_sessions(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    broken_config = b"{not-json"
    server, app = start_server(tmp_path, monkeypatch, config_bytes=broken_config)
    base = app.base_url
    try:
        app.runner.add_account(Account(user_id="alice", role="操作员"))
        app.runner.open_session("alice")
        status, body = json_request(base, "PUT", "/api/settings/target", {"targetUrl": "https://new.example.test/app"})
        assert status == 409
        assert body["error"]["code"] == "TARGET_UPDATE_FAILED"
        assert (tmp_path / "repo" / "config.local.json").read_bytes() == broken_config
        assert app.settings.target_url == "https://initial.example.test/app"
        assert app.runner.settings is app.settings and app.runner.settings.target_url == "https://initial.example.test/app"
        assert app.simulations.settings is app.settings and app.simulations.settings.target_url == "https://initial.example.test/app"
        assert len(app.runner.list_sessions()) == 1
        assert not any(method == "session.close" for method, _ in app.worker.calls)
    finally:
        stop_server(server, app)


def test_target_settings_api_close_failure_is_409(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        def fail_close() -> None:
            raise RuntimeError("close failed")

        monkeypatch.setattr(app.runner, "close_all_sessions", fail_close)
        status, body = json_request(base, "PUT", "/api/settings/target", {"targetUrl": "https://new.example.test/app"})
        assert status == 409
        assert body["error"]["code"] == "TARGET_UPDATE_FAILED"
        assert app.settings.target_url == "https://new.example.test/app"
        saved = json.loads((tmp_path / "repo" / "config.local.json").read_text(encoding="utf-8"))
        assert saved["targetUrl"] == "https://new.example.test/app"
    finally:
        stop_server(server, app)


def test_target_settings_api_initial_settings_still_default_without_saved_target(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_server(tmp_path, monkeypatch, target_url=None)
    base = app.base_url
    try:
        assert app.settings.target_url == DEFAULT_TARGET_URL
        status, catalog = json_request(base, "GET", "/api/sim/catalog")
        assert status == 200 and catalog["limits"]["targetUrl"] == DEFAULT_TARGET_URL
    finally:
        stop_server(server, app)


def test_allowed_domains_api_normalizes_persists_applies_and_can_be_cleared(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config = {"targetUrl": "https://old.example.test/app", "custom": {"keep": True}}
    server, app = start_server(tmp_path, monkeypatch, config=config, target_url=None)
    base = app.base_url
    config_path = tmp_path / "repo" / "config.local.json"
    try:
        app.runner.add_account(Account(user_id="alice", role="操作员"))
        old_session = app.runner.open_session("alice")
        old_session_id = old_session["sessionId"]
        requested = ["gateway.example.test", "https://*.example.test", "https://gateway.example.test"]
        expected = ["https://gateway.example.test", "https://*.example.test"]
        new_target = "https://new.example.test/app"
        status, updated = json_request(base, "PUT", "/api/settings/target", {"targetUrl": new_target, "allowedDomains": requested})
        assert status == 200
        assert updated == {"targetUrl": new_target, "allowedDomains": expected, "loginEnabled": False}
        assert app.settings.custom_allowed_domains == tuple(expected)
        assert tuple(expected) == app.settings.custom_allowed_domains
        for pattern in [*expected, "https://new.example.test"]:
            assert pattern in app.settings.allowed_domains
        assert "https://old.example.test" not in app.settings.allowed_domains
        saved = json.loads(config_path.read_text(encoding="utf-8"))
        assert saved["targetUrl"] == new_target
        assert saved["allowedDomains"] == expected
        assert saved["custom"] == {"keep": True}
        assert any(method == "session.close" and params.get("sessionId") == old_session_id for method, params in app.worker.calls)
        reopened = app.runner.open_session("alice")
        assert reopened["sessionId"] != old_session_id
        new_open = app.worker.open_params()[-1]
        for pattern in expected:
            assert pattern in new_open["policy"]["allowedDomains"]

        status, catalog = json_request(base, "GET", "/api/sim/catalog")
        assert status == 200 and catalog["limits"]["allowedDomains"] == expected
        status, accounts = json_request(base, "GET", "/api/accounts")
        assert status == 200 and accounts["allowedDomains"] == expected
        status, diagnostics = json_request(base, "GET", "/api/diagnostics")
        assert status == 200 and diagnostics["allowedDomains"] == expected

        restarted = Settings.create(
            repo_root=tmp_path / "repo", data_dir=tmp_path / "restart-extra", port=0, dwell="off", login="off",
        )
        assert restarted.custom_allowed_domains == tuple(expected)
        assert restarted.target_url == new_target
        for pattern in [*expected, "https://new.example.test"]:
            assert pattern in restarted.allowed_domains

        # Updating only targetUrl keeps the saved manual allowlist.
        next_target = "https://next.example.test/app"
        status, updated = json_request(base, "PUT", "/api/settings/target", {"targetUrl": next_target})
        assert status == 200
        assert updated == {"targetUrl": next_target, "allowedDomains": expected, "loginEnabled": False}
        saved = json.loads(config_path.read_text(encoding="utf-8"))
        assert saved["targetUrl"] == next_target and saved["allowedDomains"] == expected
        for pattern in [*expected, "https://next.example.test"]:
            assert pattern in app.settings.allowed_domains
        assert "https://new.example.test" not in app.settings.allowed_domains

        # Clearing the list removes saved extras while keeping the target origin.
        status, updated = json_request(base, "PUT", "/api/settings/target", {"targetUrl": next_target, "allowedDomains": []})
        assert status == 200
        assert updated == {"targetUrl": next_target, "allowedDomains": [], "loginEnabled": False}
        saved = json.loads(config_path.read_text(encoding="utf-8"))
        assert "allowedDomains" not in saved
        assert app.settings.custom_allowed_domains == ()
        for pattern in expected:
            assert pattern not in app.settings.allowed_domains
        assert "https://next.example.test" in app.settings.allowed_domains
    finally:
        stop_server(server, app)


def test_target_settings_api_rejects_invalid_allowed_domains_without_touching_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config = {"targetUrl": "https://old.example.test/app"}
    server, app = start_server(tmp_path, monkeypatch, config=config, target_url=None)
    base = app.base_url
    config_path = tmp_path / "repo" / "config.local.json"
    original = config_path.read_bytes()
    try:
        bad_values = (
            ["ftp://bad.example.test"],
            ["https://user:pass@bad.example.test"],
            ["https://bad.example.test/path"],
            ["*"],
            ["https://*.test"],
            [123],
            "https://bad.example.test",
        )
        for value in bad_values:
            status, body = json_request(base, "PUT", "/api/settings/target", {"targetUrl": "https://new.example.test/app", "allowedDomains": value})
            assert status == 400, value
            assert body["error"]["code"] == "INVALID_ALLOWED_DOMAINS", value
        assert config_path.read_bytes() == original
        assert app.settings.target_url == "https://old.example.test/app"
        assert app.settings.custom_allowed_domains == ()
    finally:
        stop_server(server, app)
