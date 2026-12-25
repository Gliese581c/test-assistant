"""Goal-directed read-only LLM planner for the local operation MVP."""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any, Callable

from .llm import LlmConfig, LlmGateway, extract_json_object, load_llm_config, validate_model_cell

LOGGER = logging.getLogger("test_assistant.planner")

class _NoSettings:
    def get_setting(self, key: str) -> None:
        return None

class PlannerError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

SYSTEM_PROMPT = """你是 test-assistant 的只读浏览器操作规划器。你通过持久 TypeScript REPL 中的 browser 能力，像真实业务用户一样在 目标系统 系统页面中导航、查看菜单/列表/详情/筛选，完成给定目标。

硬性安全边界（必须遵守）：
1. 当前只允许只读操作。绝不创建、修改、删除、保存、提交、审核、发布、导入、导出、上传、下载、启用、停用、授权、检出、检入任何数据。
2. 不使用浏览器内部接口网络请求（fetch/XMLHttpRequest/axios 等），不直接调用后端 API；每个业务动作必须像人一样通过页面 UI 点击/搜索/翻页/展开/查看。
3. 不要点击文本或 tooltip 包含「新建、创建、新增、编辑、修改、更新、保存、提交、确认、确定、删除、移除、发布、审核、审批、导出、导入、上传、下载、复制、移动、启用、停用、授权、同步、重置、清除、撤销、检出、检入、执行、运行、完成」等写操作含义的按钮/菜单。不确定时先用只读 evaluate 查看元素文本与标签，不要点击。
4. browser.fill 只能用于顶部/列表中的搜索、筛选、关键字输入框；不会向业务表单填写并提交。只允许在搜索框 fill 后紧接 browser.press("Enter") 提交搜索；不要使用 dblclick、select、hover，避免触发业务提交。
5. browser.evaluate 只用于读取页面 DOM/文本/属性/元素位置，不要修改 DOM、不要 dispatchEvent、不要调用 click()/submit()、不要访问 localStorage/cookie。
6. 凭据已由系统自动填写并登录，不要询问账号密码，也不要自行重新登录或退出。

可用 helper（都在 Node REPL 中执行，不是页面上下文；页面 DOM 必须放进 browser.evaluate("...") 的字符串）：
- await browser.goto(url, timeoutMs?) -> {url,title}；await browser.url() / await browser.title()
- await browser.evaluate(expression, awaitPromise?) -> 页面只读表达式结果；页面表达式抛错时该动作记为失败并返回 null，不会中断规划。例：await browser.evaluate("document.title")；复杂读取请用 (() => { ... return {...}; })()，并始终做空值保护：可能为 null 的 querySelector 结果先判断或用可选链，再调用 querySelectorAll 或读取属性（例如 const el = document.querySelector('.x'); if (!el) return []; return Array.from(el.querySelectorAll('li'))...）。
- await browser.text(selector) -> string|null；await browser.fill(selector, value) -> boolean（仅搜索/筛选框）；await browser.press("Enter") 只能紧跟在搜索框 fill 后用于提交搜索；await browser.clickText("可见控件的完整文字") -> boolean（按可见文字点击菜单/标签/查看按钮，内置写操作词拦截；导航、展开菜单、切页、查询请优先用它）；browser.click(selector) 仅用于确有必要且已确认安全的 CSS 选择器
- await browser.waitFor(conditionExpression, timeoutMs?, intervalMs?) -> boolean；await browser.waitForSelector(selector, timeoutMs?) -> boolean
- await browser.ax({...}) -> {nodes,text}；await browser.observe({includeAx?, includeScreenshot?}) -> 页面摘要；await browser.sleep(ms)
- 每个 REPL cell 只做一个可独立完成的原子 UI 操作：只调用一次 browser.*（如 browser.goto、browser.clickText、browser.evaluate、browser.text、browser.waitForSelector、browser.waitFor、browser.ax 或 browser.sleep）。不要在一个 cell 里串联多个 browser.* 动作；需要等待、点击后再观察时，在下一步再单独调用；成功的单个动作会被系统收集为可随机组合的原子动作。
- 每个 REPL cell 支持顶层 await；const/let/函数跨 cell 保留，请优先把每个 cell 写成 await (async () => { ... return {...}; })() 避免重复声明。
- 返回精简、可 JSON 序列化的对象/字符串（如页面标题、菜单文字、行摘要、少量元素信息），不要返回整页 HTML 或超长 AX 树。

工作方式：先用少量步骤观察当前页面与可见菜单，再根据目标规划真实 UI 路径；遇到找不到元素先读 DOM 诊断，不要盲猜；查看详情后可返回继续；避免不必要的重复请求。持续观察和操作，直到完成目标或确认无法继续时立即 finish。

每次回复必须是且仅是一个 JSON 对象（不要 Markdown 围栏或额外文字）：
- 执行一步：{"action":"repl","purpose":"中文短标题，说明这步像用户做什么","thought":"基于上一观察的简短推理","code":"TypeScript/JavaScript REPL 代码"}
- 结束：{"action":"finish","summary":"中文说明实际完成了哪些只读操作、观察到了什么；如未完成说明原因"}"""

_FORBIDDEN = [
    (re.compile(r"\bfetch\s*\("), "fetch"),
    (re.compile(r"XMLHttpRequest|sendBeacon|WebSocket|EventSource|\baxios\b"), "浏览器网络 API"),
    (re.compile(r"\.submit\s*\(|requestSubmit|\.dispatchEvent\s*\(|createEvent\s*\("), "提交/派发 DOM 事件"),
    (re.compile(r"\.innerHTML\s*=|\.outerHTML\s*=|\.textContent\s*=|\.innerText\s*=|appendChild\s*\(|removeChild\s*\(|insertAdjacentHTML|document\.write"), "修改 DOM"),
    (re.compile(r"\.setAttribute\s*\(|\.removeAttribute\s*\(|\.value\s*=|\.checked\s*=|\.selected\s*=|classList\.(?:add|remove|toggle)"), "修改元素状态"),
    (re.compile(r"localStorage|sessionStorage|indexedDB|document\.cookie"), "浏览器存储/Cookie"),
    (re.compile(r"browser\.(?:dblclick|select|hover)\s*\("), "当前只读阶段不允许该交互 helper"),
]

def load_planner_config(repo_root: Path) -> LlmConfig:
    config_path = repo_root / "config.local.json"
    return load_llm_config(_NoSettings(), config_path=config_path)

def validate_readonly_cell(code: str) -> str | None:
    reason = validate_model_cell(code)
    if reason is not None:
        return reason
    # UI 点击必须通过可信 browser.click；禁止在 evaluate 表达式里直接调用 DOM click。
    if re.search(r"browser\.click\s*\(", code):
        return "只读规划请使用 browser.clickText(\"可见控件文字\") 点击菜单/标签/只读查看按钮；不要使用 CSS selector 的 browser.click，避免误点写按钮"
    scrubbed = code.replace("browser.clickText(", "")
    if re.search(r"\.click\s*\(", scrubbed):
        return "禁止在页面表达式中直接调用 DOM click()；导航/筛选/查看请使用 browser.click(selector)"
    for pattern, label in _FORBIDDEN:
        if pattern.search(code):
            return f"只读阶段禁止使用：{label}"
    if "browser.fill(" in code:
        # 填写只能指向搜索/筛选输入；让模型显式声明用途，实际风险由页面选择器与提示共同约束。
        if not re.search(r"browser\.fill\s*\(\s*['\"][^'\"]*(?:search|filter|keyword|query|搜索|查询|筛选|关键字|关键词)", code, re.IGNORECASE):
            return "browser.fill 只允许填写搜索/筛选框，且 selector 或代码中需明确体现 search/搜索/筛选（例如 placeholder 含 搜索/筛选）"
    for args in re.findall(r"browser\.press\s*\(([^)]*)\)", code):
        if not re.fullmatch(r"\s*['\"]Enter['\"]\s*", args):
            return "只读阶段 browser.press 仅允许 Enter 用于提交搜索"
    if "browser.press(" in code:
        fill_pos = code.find("browser.fill(")
        press_pos = code.find("browser.press(")
        if fill_pos == -1 or press_pos < fill_pos:
            return "browser.press(\"Enter\") 只能紧跟在搜索框 browser.fill 后使用"
    return None

def _truncate(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[:limit] + f"...（截断，共 {len(text)} 字符）"

def _result_summary(result: dict[str, Any]) -> str:
    if result.get("ok") is not True:
        err = _truncate(str(result.get("error") or "步骤失败"), 2000)
        return "REPL 执行失败：" + err
    parts = ["REPL 执行成功。"]
    if "value" in result and result.get("value") is not None:
        try:
            value_text = json.dumps(result["value"], ensure_ascii=False)
        except (TypeError, ValueError):
            value_text = str(result["value"])
        parts.append("返回值：" + _truncate(value_text, 14000))
    output = result.get("output")
    if isinstance(output, str) and output.strip() != "":
        parts.append("控制台输出：" + _truncate(output.strip(), 2000))
    return "\n".join(parts)

ExecuteFn = Callable[[str, str, dict[str, Any]], dict[str, Any]]

class LlmPlanner:
    def __init__(self, config: LlmConfig, gateway: LlmGateway | None = None) -> None:
        if not config.configured:
            raise PlannerError("LLM_NOT_CONFIGURED", "LLM 尚未配置：请在仓库根 config.local.json 或 TEST_ASSISTANT_LLM_* 环境变量中配置")
        self.config = config
        self.gateway = gateway or LlmGateway(config, retries=1)

    def run(self, *, goal: str, target_url: str, execute: ExecuteFn, max_steps: int | None = None) -> str:
        # max_steps is accepted only for backward API compatibility; planning continues until finish.
        del max_steps
        messages: list[dict[str, Any]] = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": "目标（只读）：" + goal + "\n目标系统：" + target_url + "（已用当前账号登录，会话就绪；可直接观察当前页面）\n请先观察真实页面，再逐步操作；持续执行直到完成目标或确认无法继续，然后输出 finish。"},
        ]
        executed = 0
        turn = 0
        while True:
            turn += 1
            response = self.gateway.chat(messages)
            messages.append({"role": "assistant", "content": response.content})
            try:
                raw = extract_json_object(response.content)
            except ValueError:
                messages.append({"role": "user", "content": "FORMAT_ERROR：上次回复不是合法 JSON 对象。请严格只返回 JSON 对象（action=repl 或 finish）。"})
                continue
            action = raw.get("action")
            if action == "finish":
                summary = str(raw.get("summary") or "").strip()
                LOGGER.info("LLM planner finished in %s turns: %s", turn, summary[:500])
                return summary or "LLM 已完成"
            if action != "repl":
                messages.append({"role": "user", "content": "FORMAT_ERROR：action 只能是 repl 或 finish。"})
                continue
            code = raw.get("code")
            if not isinstance(code, str) or code.strip() == "":
                messages.append({"role": "user", "content": "FORMAT_ERROR：repl 必须包含非空字符串 code。"})
                continue
            purpose = raw.get("purpose")
            title = (str(purpose).strip() if purpose is not None else "") or f"LLM 只读操作 {turn}"
            if len(title) > 180:
                title = title[:180]
            rejection = validate_readonly_cell(code)
            if rejection is not None:
                LOGGER.info("LLM step rejected: %s", rejection)
                messages.append({"role": "user", "content": "REPL_REJECTED（未执行）：" + rejection + "。请改用合规的只读 UI 操作。"})
                continue
            executed += 1
            thought = str(raw.get("thought") or "").strip()[:1000]
            result = execute(title, code, {"turn": turn, "thought": thought})
            messages.append({"role": "user", "content": f"第 {turn} 轮（已执行 REPL #{executed}）结果：\n" + _result_summary(result)})
