from __future__ import annotations

import json

from test_assistant.llm import LlmConfig, LlmResponse
from test_assistant.planner import LlmPlanner, validate_readonly_cell


def test_readonly_cell_validation_allows_safe_ui_ops_and_rejects_writes_or_bypasses() -> None:
    assert validate_readonly_cell('await browser.clickText("通用业务管理");') is None
    assert validate_readonly_cell('await browser.fill(\'span.search-inp input\', "DEMO000010403"); await browser.press("Enter");') is None
    assert validate_readonly_cell('(() => { const el=document.querySelector(".x"); return {x:el.getBoundingClientRect().x, text:el.innerText}; })()') is None
    rejected = [
        'await browser.evaluate("fetch(\'/api/write\', {method:\'POST\'})");',
        'await browser.evaluate("document.querySelector(\'#save\').click()");',
        'await browser.click("#save");',
        'await browser.fill("input[name=title]", "x");',
        'await browser.fill("input.search", "x"); await browser.press("Tab");',
        'await browser.press("Enter"); await browser.fill("input.search", "x");',
        'await browser.dblclick("#row");',
        'await browser.evaluate("localStorage.setItem(\'a\',\'b\')");',
        'await browser.evaluate("document.querySelector(\'#x\').innerHTML = \'y\'");',
        'import fs from "node:fs";',
    ]
    for code in rejected:
        assert validate_readonly_cell(code) is not None, code


class FakeGateway:
    def __init__(self, replies: list[str]) -> None:
        self.replies = list(replies)
        self.messages: list[list[dict]] = []

    def chat(self, messages, **kwargs) -> LlmResponse:
        self.messages.append(messages)
        return LlmResponse(content=self.replies.pop(0), model="fake", prompt_tokens=1, completion_tokens=1, total_tokens=2)


def test_planner_runs_repl_then_finish_and_skips_rejected_cell() -> None:
    config = LlmConfig(base_url="http://127.0.0.1", api_key="fake", model="fake")
    replies = [
        json.dumps({"action": "repl", "purpose": "非法写入", "thought": "x", "code": "await browser.click('#save');"}),
        json.dumps({"action": "repl", "purpose": "只读查看", "thought": "查看", "code": 'await browser.clickText("操作日志");'}),
        json.dumps({"action": "finish", "summary": "只读完成"}),
    ]
    gateway = FakeGateway(replies)
    executed: list[tuple[str, str, dict]] = []

    def execute(title: str, code: str, meta: dict) -> dict:
        executed.append((title, code, meta))
        return {"ok": True, "value": {"rows": 1}, "output": "", "durationMs": 5}

    planner = LlmPlanner(config, gateway=gateway)
    summary = planner.run(goal="只读查看操作日志", target_url="https://example.test/", execute=execute)
    assert summary == "只读完成"
    assert len(executed) == 1
    assert executed[0][0] == "只读查看" and "clickText" in executed[0][1]
    assert executed[0][2]["thought"] == "查看"
    assert "REPL_REJECTED" in gateway.messages[-1][-1]["content"] or any("REPL_REJECTED" in m["content"] for m in gateway.messages[-1] if m["role"] == "user")
    assert any("返回值" in m["content"] for m in gateway.messages[-1] if m["role"] == "user")

def test_planner_has_no_step_budget_and_keeps_planning_until_finish() -> None:
    config = LlmConfig(base_url="http://127.0.0.1", api_key="fake", model="fake")
    replies = [
        json.dumps({"action": "repl", "purpose": f"观察 {index}", "thought": "继续", "code": f'await browser.clickText("菜单{index}");'})
        for index in range(1, 26)
    ]
    replies.append(json.dumps({"action": "finish", "summary": "25 步后完成"}))
    gateway = FakeGateway(replies)
    executed: list[tuple[str, str, dict]] = []

    def execute(title: str, code: str, meta: dict) -> dict:
        executed.append((title, code, meta))
        return {"ok": True, "value": {"index": len(executed)}, "output": "", "durationMs": 1}

    planner = LlmPlanner(config, gateway=gateway)
    summary = planner.run(goal="持续查看只读菜单", target_url="https://example.test/", execute=execute, max_steps=3)
    assert summary == "25 步后完成"
    assert len(executed) == 25
    assert gateway.messages[-1][-2]["role"] == "assistant" or any("finish" in m["content"] for m in gateway.messages[-1] if m["role"] == "assistant")
    prompt_text = json.dumps(gateway.messages[0], ensure_ascii=False)
    assert "决策预算" not in prompt_text and "BUDGET_EXHAUSTED" not in prompt_text
