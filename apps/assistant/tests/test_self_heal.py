from __future__ import annotations

from pathlib import Path

from test_assistant.llm import LlmConfig, LlmResponse
from test_assistant.self_heal import MacroHealer


class FakeGateway:
    def __init__(self, content: str) -> None:
        self.content = content
        self.calls: list[list[dict]] = []

    def chat(self, messages, **_kwargs):
        self.calls.append(messages)
        return LlmResponse(content=self.content, model="fake-model", prompt_tokens=1, completion_tokens=1, total_tokens=2)


def _config() -> LlmConfig:
    return LlmConfig(base_url="http://127.0.0.1:1/v1", api_key="test-key", model="fake-model")


def test_macro_healer_accepts_valid_read_only_repair_and_includes_page_context(monkeypatch) -> None:
    import test_assistant.self_heal as self_heal
    import json
    gateway = FakeGateway(json.dumps({"diagnosis": "等待列表加载", "confidence": "high", "code": "await browser.goto('https://app.example.invalid/api/sample/items', 30000); return 'ok';"}, ensure_ascii=False))
    healer = MacroHealer(Path("."), gateway_factory=lambda _config: gateway)
    monkeypatch.setattr(self_heal, "load_planner_config", lambda _root: _config())
    result = healer.propose(macro={"id": "ACT-0004", "title": "通用查询", "method": "listItems", "code": "old-code"}, error="ACT-0004 只读列表未加载", page_context={"url": "https://app.example.invalid/api/x", "title": "示例页面", "text": "loading"})
    assert result["status"] == "proposed" and "sample/items" in result["code"]
    assert result["diagnosis"] == "等待列表加载" and result["confidence"] == "high" and result["model"] == "fake-model"
    user_message = gateway.calls[0][1]["content"]
    assert "ACT-0004 只读列表未加载" in user_message and "https://app.example.invalid/api/x" in user_message and "old-code" in user_message


def test_macro_healer_rejects_write_or_host_escape_repairs(monkeypatch) -> None:
    import test_assistant.self_heal as self_heal
    import json
    monkeypatch.setattr(self_heal, "load_planner_config", lambda _root: _config())
    for dangerous in [
        'await browser.fill("#name", "x"); await browser.clickText("保存");',
        'await fetch("https://example.com")',
        'const p = console.log.constructor("return process")(); return "x"',
    ]:
        gateway = FakeGateway(json.dumps({"diagnosis": "尝试", "confidence": "high", "code": dangerous}, ensure_ascii=False))
        healer = MacroHealer(Path("."), gateway_factory=lambda _config, g=gateway: g)
        result = healer.propose(macro={"id": "ACT-0004", "code": "old"}, error="failed")
        assert result["status"] == "rejected", (dangerous, result)
        assert result["code"] == "" and result["error"]


def test_macro_healer_skips_when_llm_not_configured_or_returns_empty_code(monkeypatch) -> None:
    import test_assistant.self_heal as self_heal
    monkeypatch.setattr(self_heal, "load_planner_config", lambda _root: LlmConfig(base_url="", api_key="", model=""))
    healer = MacroHealer(Path("."), gateway_factory=lambda _config: FakeGateway("{}"))
    assert healer.is_configured() is False
    assert healer.propose(macro={"id": "ACT-0004", "code": "old"}, error="failed")["status"] == "not_configured"
    monkeypatch.setattr(self_heal, "load_planner_config", lambda _root: _config())
    empty = MacroHealer(Path("."), gateway_factory=lambda _config: FakeGateway('{"diagnosis":"无法修复","confidence":"low","code":""}'))
    result = empty.propose(macro={"id": "ACT-0004", "code": "old"}, error="failed")
    assert result["status"] == "unrepaired" and result["code"] == ""
