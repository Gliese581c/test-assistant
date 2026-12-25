from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

import test_assistant.server as server_module
from test_assistant.config import Settings
from test_assistant.llm import LlmError


class FakeWorker:
    def __init__(self, *args, **kwargs) -> None:
        pass

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def set_notification_handler(self, handler) -> None:
        pass

    def call(self, method: str, params: dict | None = None, *, timeout=None):
        if method == "ping":
            return {"protocolVersion": 1, "pid": 1, "pool": {"maxSessions": 2, "active": 0, "waiting": 0, "sessions": []}}
        raise AssertionError(f"unexpected RPC {method}")


def json_request(base_url: str, method: str, path: str, body: dict | None = None) -> tuple[int, dict | str]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=5) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


def test_llm_settings_api_saves_tests_redacts_and_validates(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("TEST_ASSISTANT_LLM_BASE_URL", "TEST_ASSISTANT_LLM_API_KEY", "TEST_ASSISTANT_LLM_MODEL", "TEST_ASSISTANT_LLM_MAX_STEPS"):
        monkeypatch.delenv(name, raising=False)
    config_file = tmp_path / "config.local.json"
    config_file.write_text(json.dumps({"llm": {"baseUrl": "http://127.0.0.1:9999/v1", "apiKey": "secret-file-key", "model": "fake-model", "maxSteps": 6}}), encoding="utf-8")
    monkeypatch.setattr(server_module, "WorkerClient", FakeWorker)
    settings = Settings.create(repo_root=tmp_path, data_dir=tmp_path / "data", port=0, dwell="off", target_url="http://127.0.0.1:8765/demo/expense")
    server, app = server_module.create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base_url = app.base_url
    try:
        status, initial = json_request(base_url, "GET", "/api/settings/llm")
        assert status == 200 and isinstance(initial, dict)
        assert initial["configured"] is True and initial["model"] == "fake-model" and "maxSteps" not in initial
        assert initial["apiKeyConfigured"] is True and initial["apiKeySource"] == "file"
        assert "secret-file-key" not in json.dumps(initial)

        status, updated = json_request(base_url, "PUT", "/api/settings/llm", {"baseUrl": "http://127.0.0.1:7777/v1", "model": "new-model", "maxSteps": 9, "apiKey": "secret-new-key"})
        assert status == 200 and isinstance(updated, dict)
        assert updated["baseUrl"] == "http://127.0.0.1:7777/v1" and updated["model"] == "new-model" and "maxSteps" not in updated
        assert updated["apiKeyConfigured"] is True and "secret-new-key" not in json.dumps(updated) and "secret-file-key" not in json.dumps(updated)
        saved = json.loads(config_file.read_text(encoding="utf-8"))["llm"]
        assert saved["apiKey"] == "secret-new-key" and saved["model"] == "new-model"

        status, failed = json_request(base_url, "PUT", "/api/settings/llm", {"baseUrl": "ftp://invalid"})
        assert status == 400 and isinstance(failed, dict) and failed["error"]["code"] == "INVALID_LLM_CONFIG"
        assert json.loads(config_file.read_text(encoding="utf-8"))["llm"]["model"] == "new-model"

        seen: list[str] = []
        def fake_test(config) -> dict:
            if not config.configured:
                raise LlmError("LLM_NOT_CONFIGURED", "LLM 尚未配置")
            seen.append(config.model)
            assert config.api_key == "secret-new-key"
            return {"ok": True, "model": config.model, "latencyMs": 12, "usage": {"totalTokens": 2}, "replyPreview": "OK"}
        monkeypatch.setattr(server_module, "test_llm_config", fake_test)
        status, tested = json_request(base_url, "POST", "/api/settings/llm/test", {})
        assert status == 200 and isinstance(tested, dict) and tested["ok"] is True and seen == ["new-model"]
        assert "secret-new-key" not in json.dumps(tested)

        status, cleared = json_request(base_url, "PUT", "/api/settings/llm", {"clearApiKey": True})
        assert status == 200 and isinstance(cleared, dict) and cleared["configured"] is False and cleared["apiKeyConfigured"] is False
        assert json.loads(config_file.read_text(encoding="utf-8"))["llm"]["apiKey"] == ""
        status, no_key = json_request(base_url, "POST", "/api/settings/llm/test", {})
        assert status == 400 and isinstance(no_key, dict) and no_key["error"]["code"] == "LLM_NOT_CONFIGURED"

        def failing_test(config) -> dict:
            raise LlmError("LLM_HTTP_ERROR", "upstream rejected the probe")
        monkeypatch.setattr(server_module, "test_llm_config", failing_test)
        json_request(base_url, "PUT", "/api/settings/llm", {"apiKey": "secret-another"})
        status, upstream = json_request(base_url, "POST", "/api/settings/llm/test", {})
        assert status == 502 and isinstance(upstream, dict) and upstream["error"]["code"] == "LLM_HTTP_ERROR"
        assert "secret-another" not in json.dumps(upstream)
    finally:
        server.shutdown()
        server.server_close()
        app.close()
