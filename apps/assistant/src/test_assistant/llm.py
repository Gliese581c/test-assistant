"""Configurable OpenAI-compatible LLM gateway and prompt utilities for the exploration pilot.

Only the Python control plane talks to the model. API keys stay in local process memory/DB
settings and are never returned by public config APIs, written to reports or logged.
"""

from __future__ import annotations

import json
import logging
import os
import re
import socket
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Mapping
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_BASE_URL = "https://api.deepseek.com"
DEFAULT_MODEL = "deepseek-chat"
DEFAULT_TEMPERATURE = 0.2
DEFAULT_TIMEOUT_SECONDS = 60.0
SETTING_BASE_URL = "llm_base_url"
SETTING_MODEL = "llm_model"
SETTING_API_KEY = "llm_api_key"
FENCE = chr(96) * 3
LOGGER = logging.getLogger("test_assistant.llm")


class LlmConfigError(ValueError):
    """Invalid local LLM configuration input."""


class LlmError(RuntimeError):
    """A model call failed; code/message are safe to surface to the local user."""

    def __init__(self, code: str, message: str, *, status_code: int | None = None, retryable: bool = False) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.retryable = retryable


@dataclass(frozen=True, slots=True)
class LlmConfig:
    base_url: str
    api_key: str
    model: str
    api_key_source: str = "none"
    temperature: float = DEFAULT_TEMPERATURE
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS
    max_tokens: int | None = None
    config_file: str = ""
    config_error: str | None = None

    @property
    def configured(self) -> bool:
        return self.api_key != "" and self.base_url != "" and self.model != ""

    @property
    def endpoint(self) -> str:
        base = self.base_url.rstrip("/")
        if base.endswith("/chat/completions"):
            return base
        return base + "/chat/completions"

    def safe_label(self) -> str:
        return f"{self.model} @ {self.base_url}"


@dataclass(frozen=True, slots=True)
class LlmResponse:
    content: str
    model: str
    prompt_tokens: int
    completion_tokens: int
    total_tokens: int


def _first_nonempty(*values: str | None) -> str:
    for value in values:
        if isinstance(value, str) and value.strip() != "":
            return value.strip()
    return ""


def _read_local_llm_config(config_path: Path | None) -> tuple[dict[str, Any], str | None]:
    if config_path is None:
        return {}, None
    path = Path(config_path)
    if not path.is_file():
        return {}, None
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError as error:
        return {}, f"无法读取配置文件 {path}: {error}"
    try:
        document = json.loads(raw)
    except json.JSONDecodeError as error:
        return {}, f"配置文件 JSON 无效（{path} 第 {error.lineno} 行）：{error.msg}"
    if not isinstance(document, dict):
        return {}, f"配置文件顶层必须是 JSON 对象：{path}"
    llm_section = document.get("llm", {})
    if not isinstance(llm_section, dict):
        return {}, f"配置文件 llm 字段必须是 JSON 对象：{path}"
    values: dict[str, Any] = {}
    errors: list[str] = []
    try:
        if isinstance(llm_section.get("baseUrl"), str) and llm_section["baseUrl"].strip() != "":
            values["baseUrl"] = _validated_base_url(llm_section["baseUrl"])
        elif llm_section.get("baseUrl") not in (None, ""):
            errors.append("llm.baseUrl 必须是非空字符串")
    except LlmConfigError as error:
        errors.append("llm.baseUrl: " + str(error))
    try:
        if isinstance(llm_section.get("model"), str) and llm_section["model"].strip() != "":
            values["model"] = _validated_model(llm_section["model"])
        elif llm_section.get("model") not in (None, ""):
            errors.append("llm.model 必须是非空字符串")
    except LlmConfigError as error:
        errors.append("llm.model: " + str(error))
    if "apiKey" in llm_section and llm_section["apiKey"] is not None:
        key_raw = llm_section["apiKey"]
        if isinstance(key_raw, str):
            if len(key_raw.strip()) > 1000:
                errors.append("llm.apiKey 过长")
            elif key_raw.strip() != "":
                values["apiKey"] = key_raw.strip()
        else:
            errors.append("llm.apiKey 必须是字符串")
    error_text = "；".join(errors) if errors else None
    if error_text is not None:
        LOGGER.warning("invalid local config %s: %s", path, error_text)
    return values, error_text

def load_llm_config(store: Any, env: Mapping[str, str] | None = None, config_path: Path | None = None) -> LlmConfig:
    environ = os.environ if env is None else env
    file_llm, file_error = _read_local_llm_config(config_path)
    env_key = str(environ.get("TEST_ASSISTANT_LLM_API_KEY", "") or "").strip()
    file_key = str(file_llm.get("apiKey", "") or "").strip()
    stored_key = str(store.get_setting(SETTING_API_KEY) or "").strip()
    if env_key != "":
        api_key, api_key_source = env_key, "env"
    elif file_key != "":
        api_key, api_key_source = file_key, "file"
    elif stored_key != "":
        api_key, api_key_source = stored_key, "db"
    else:
        api_key, api_key_source = "", "none"
    file_base = str(file_llm.get("baseUrl", "") or "")
    base_url = _first_nonempty(environ.get("TEST_ASSISTANT_LLM_BASE_URL"), file_base, store.get_setting(SETTING_BASE_URL), DEFAULT_BASE_URL).rstrip("/")
    file_model = str(file_llm.get("model", "") or "")
    model = _first_nonempty(environ.get("TEST_ASSISTANT_LLM_MODEL"), file_model, store.get_setting(SETTING_MODEL), DEFAULT_MODEL)
    config_file = str(Path(config_path).resolve()) if config_path is not None else ""
    return LlmConfig(base_url=base_url, api_key=api_key, model=model, api_key_source=api_key_source, config_file=config_file, config_error=file_error)


def public_llm_config(config: LlmConfig) -> dict[str, Any]:
    return {
        "baseUrl": config.base_url,
        "model": config.model,
        "apiKeyConfigured": config.api_key != "",
        "apiKeySource": config.api_key_source,
        "provider": "openai-compatible",
        "configFile": config.config_file,
        "configError": config.config_error,
        "defaults": {"baseUrl": DEFAULT_BASE_URL, "model": DEFAULT_MODEL},
    }


def _validated_base_url(value: Any) -> str:
    if not isinstance(value, str) or value.strip() == "":
        raise LlmConfigError("Base URL 不能为空")
    url = value.strip().rstrip("/")
    parsed = urlsplit(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise LlmConfigError("Base URL 必须是 http(s):// 开头的完整地址")
    return url


def _validated_model(value: Any) -> str:
    if not isinstance(value, str) or value.strip() == "":
        raise LlmConfigError("Model 不能为空")
    model = value.strip()
    if len(model) > 200:
        raise LlmConfigError("Model 名称过长")
    return model


def _update_config_file(config_path: Path, updates: dict[str, Any], new_key: str | None, clear_key: bool) -> None:
    path = Path(config_path)
    document: dict[str, Any] = {}
    if path.exists():
        try:
            existing = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise LlmConfigError(f"无法更新现有配置文件 {path}：{error}") from error
        if not isinstance(existing, dict):
            raise LlmConfigError(f"现有配置文件顶层不是 JSON 对象：{path}")
        document = existing
    llm_section = document.get("llm", {})
    if not isinstance(llm_section, dict):
        raise LlmConfigError(f"现有配置文件 llm 字段不是 JSON 对象：{path}")
    if "baseUrl" in updates:
        llm_section["baseUrl"] = updates["baseUrl"]
    if "model" in updates:
        llm_section["model"] = updates["model"]
    if clear_key:
        llm_section["apiKey"] = ""
    elif new_key is not None:
        llm_section["apiKey"] = new_key
    document["llm"] = llm_section
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8", newline="\n")
    except OSError as error:
        raise LlmConfigError(f"无法写入配置文件 {path}：{error}") from error

def update_llm_config(store: Any, payload: Mapping[str, Any], config_path: Path | None = None) -> dict[str, Any]:
    updates: dict[str, Any] = {}
    if "baseUrl" in payload and payload["baseUrl"] is not None:
        updates["baseUrl"] = _validated_base_url(payload["baseUrl"])
    if "model" in payload and payload["model"] is not None:
        updates["model"] = _validated_model(payload["model"])
    clear_key = payload.get("clearApiKey") is True
    new_key: str | None = None
    if not clear_key:
        raw_key = payload.get("apiKey")
        if raw_key is not None and not isinstance(raw_key, str):
            raise LlmConfigError("API Key 必须是字符串")
        if isinstance(raw_key, str) and raw_key.strip() != "":
            new_key = raw_key.strip()
            if len(new_key) > 1000:
                raise LlmConfigError("API Key 过长")
    if config_path is not None and (updates or clear_key or new_key is not None):
        _update_config_file(config_path, updates, new_key, clear_key)
    if "baseUrl" in updates:
        store.set_setting(SETTING_BASE_URL, updates["baseUrl"])
    if "model" in updates:
        store.set_setting(SETTING_MODEL, updates["model"])
    if clear_key:
        store.delete_setting(SETTING_API_KEY)
    elif new_key is not None:
        store.set_setting(SETTING_API_KEY, new_key)
    return public_llm_config(load_llm_config(store, config_path=config_path))


def _redact(text: str, secret: str) -> str:
    if secret == "":
        return text
    return text.replace(secret, "***")


def _provider_error_message(body: str) -> str:
    try:
        parsed = json.loads(body)
    except json.JSONDecodeError:
        return body.strip()[:500]
    if isinstance(parsed, dict):
        error = parsed.get("error")
        if isinstance(error, dict) and isinstance(error.get("message"), str):
            return error["message"][:500]
        if isinstance(error, str):
            return error[:500]
        if isinstance(parsed.get("message"), str):
            return parsed["message"][:500]
    return body.strip()[:500]


def extract_json_object(text: str) -> dict[str, Any]:
    stripped = text.strip()
    if stripped.startswith(FENCE):
        lines = stripped.splitlines()
        if lines and lines[0].startswith(FENCE):
            lines = lines[1:]
        if lines and lines[-1].strip().startswith(FENCE):
            lines = lines[:-1]
        stripped = "\n".join(lines).strip()
    decoder = json.JSONDecoder()
    for index, char in enumerate(stripped):
        if char != "{":
            continue
        try:
            value, _end = decoder.raw_decode(stripped, index)
        except json.JSONDecodeError:
            continue
        if isinstance(value, dict):
            return value
    raise ValueError("模型响应中没有可解析的 JSON 对象")


class LlmGateway:
    def __init__(self, config: LlmConfig, *, retries: int = 1, retry_backoff_seconds: float = 0.8) -> None:
        self.config = config
        self.retries = max(0, retries)
        self.retry_backoff_seconds = max(0.0, retry_backoff_seconds)

    def chat(self, messages: list[dict[str, Any]], *, max_tokens: int | None = None, temperature: float | None = None) -> LlmResponse:
        if not self.config.configured:
            raise LlmError("LLM_NOT_CONFIGURED", "LLM API 尚未配置：请在设置中填写 Base URL、Model 与 API Key")
        last_error: LlmError | None = None
        for attempt in range(self.retries + 1):
            try:
                return self._request(messages, max_tokens=max_tokens, temperature=temperature)
            except LlmError as error:
                last_error = error
                if not error.retryable or attempt >= self.retries:
                    raise
                time.sleep(self.retry_backoff_seconds * (2 ** attempt))
        raise last_error or LlmError("LLM_ERROR", "模型调用失败")

    def _request(self, messages: list[dict[str, Any]], *, max_tokens: int | None, temperature: float | None) -> LlmResponse:
        config = self.config
        payload: dict[str, Any] = {
            "model": config.model,
            "messages": messages,
            "temperature": config.temperature if temperature is None else temperature,
            "stream": False,
        }
        token_limit = max_tokens if max_tokens is not None else config.max_tokens
        if token_limit is not None:
            payload["max_tokens"] = token_limit
        request = urllib.request.Request(
            config.endpoint,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "application/json", "Authorization": "Bearer " + config.api_key},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=config.timeout_seconds) as response:
                raw = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as error:
            try:
                body = error.read().decode("utf-8", errors="replace")
            except OSError:
                body = ""
            detail = _redact(_provider_error_message(body) or str(error.reason), config.api_key)
            if error.code in {401, 403}:
                raise LlmError("LLM_AUTH_ERROR", f"LLM 认证失败（HTTP {error.code}）：请检查 API Key 是否有权限。{detail}", status_code=error.code) from error
            if error.code == 429:
                raise LlmError("LLM_RATE_LIMIT", f"LLM 请求被限流（HTTP 429）：{detail}", status_code=error.code, retryable=True) from error
            if error.code in {408, 409, 425, 500, 502, 503, 504}:
                raise LlmError("LLM_PROVIDER_UNAVAILABLE", f"LLM 服务暂时不可用（HTTP {error.code}）：{detail}", status_code=error.code, retryable=True) from error
            raise LlmError("LLM_REQUEST_REJECTED", f"LLM 请求被拒绝（HTTP {error.code}）：{detail}", status_code=error.code) from error
        except (TimeoutError, socket.timeout) as error:
            raise LlmError("LLM_TIMEOUT", f"LLM 请求超时（{int(config.timeout_seconds)} 秒）", retryable=True) from error
        except urllib.error.URLError as error:
            reason = _redact(str(error.reason), config.api_key)
            raise LlmError("LLM_NETWORK_ERROR", f"无法连接 LLM API：{reason}", retryable=True) from error
        except OSError as error:
            raise LlmError("LLM_NETWORK_ERROR", _redact(f"LLM 网络错误：{error}", config.api_key), retryable=True) from error
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError as error:
            raise LlmError("LLM_BAD_RESPONSE", "LLM API 返回了非 JSON 响应，请检查 Base URL 是否为兼容 Chat Completions 的地址") from error
        if not isinstance(parsed, dict):
            raise LlmError("LLM_BAD_RESPONSE", "LLM API 返回格式无效")
        choices = parsed.get("choices")
        if not isinstance(choices, list) or len(choices) == 0 or not isinstance(choices[0], dict):
            raise LlmError("LLM_BAD_RESPONSE", "LLM API 响应缺少 choices")
        message = choices[0].get("message")
        if not isinstance(message, dict) or not isinstance(message.get("content"), str):
            raise LlmError("LLM_BAD_RESPONSE", "LLM API 响应缺少 message.content")
        content = message["content"].strip()
        if content == "":
            finish_reason = choices[0].get("finish_reason")
            reasoning = message.get("reasoning_content")
            reasoning_chars = len(reasoning) if isinstance(reasoning, str) else 0
            raise LlmError(
                "LLM_EMPTY_RESPONSE",
                f"LLM API 返回了空内容（finish_reason={finish_reason!s}，reasoning_chars={reasoning_chars}）；推理模型可能把输出预算耗尽在推理阶段，将自动重试",
                retryable=True,
            )
        usage = parsed.get("usage") if isinstance(parsed.get("usage"), dict) else {}
        def _int(name: str) -> int:
            value = usage.get(name)
            return int(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0 else 0
        return LlmResponse(
            content=content,
            model=str(parsed.get("model") or config.model),
            prompt_tokens=_int("prompt_tokens"),
            completion_tokens=_int("completion_tokens"),
            total_tokens=_int("total_tokens") or _int("prompt_tokens") + _int("completion_tokens"),
        )


def test_llm_config(config: LlmConfig) -> dict[str, Any]:
    started = time.monotonic()
    # Do not force a tiny max_tokens: reasoning models may spend all tokens on hidden
    # reasoning_content and return an empty final content, which looks like a failed probe.
    response = LlmGateway(config, retries=0).chat(
        [{"role": "user", "content": "Connectivity check from test-assistant. Reply with exactly: OK"}],
        temperature=0.0,
    )
    return {
        "ok": True,
        "model": response.model,
        "latencyMs": int((time.monotonic() - started) * 1000),
        "usage": {"promptTokens": response.prompt_tokens, "completionTokens": response.completion_tokens, "totalTokens": response.total_tokens},
        "replyPreview": response.content[:80],
    }


# -- Prompt & response normalization ------------------------------------------------

SYSTEM_PROMPT = """你是一个对抗性的业务探索测试员，操作一个真实浏览器寻找能否推翻“业务正常”这一假设的证据、反例与边界问题。
你的目标不是证明系统没问题，而是像谨慎的人类测试员一样发现：与常见业务预期矛盾的结果、错误边界、数据校验/持久化/状态流转问题、误导性提示和未覆盖范围。用户给的只有一段目标和地址；这只是待验证的假设，既不是完整验收规格，也不保证准确。

你通过持久 TypeScript REPL 控制浏览器，只能使用注入的 browser 能力：
- await browser.goto(url, timeoutMs?) -> {url,title}；只允许访问目标授权地址
- await browser.url() / browser.title()
- await browser.evaluate(expression, awaitPromise?) -> 在页面执行 JS 并返回值
- await browser.text(selector) -> string|null；await browser.fill(selector, value) -> boolean；await browser.click(selector) -> boolean（真实可信左键，被遮挡返回 false）；await browser.hover(selector) -> boolean；await browser.dblclick(selector) -> boolean；await browser.press(key, selector?) -> boolean（Enter/Tab/Escape/Backspace/Delete/Space/方向键/ASCII 字符）；await browser.select(selector, valueOrLabel) -> boolean
- await browser.waitFor(conditionExpression, timeoutMs?, intervalMs?) -> boolean；await browser.waitForSelector(selector, timeoutMs?) -> boolean
- await browser.ax(options?) -> {nodes,text}；await browser.observe({includeAx?, includeScreenshot?}) -> {url,title,viewport,ax,screenshot?}
- await browser.sleep(ms)
重要运行环境：code 在 Node REPL 中执行，不是页面上下文——没有 document、window、location、HTMLElement 等 DOM 全局；页面 JS/DOM 必须放在 browser.evaluate("(() => { ... })()") 的字符串里（注意正确转义引号），或使用 browser.text/fill/click/evaluate。每次 cell 支持顶层 await；const/let/函数会跨 cell 持久保留，所以再次声明同名 const/let 会报 SyntaxError：优先把整个 cell 包在 `await (async () => { const ...; return {...}; })()` 里，或使用 var/唯一变量名；最后表达式应是简洁、可 JSON 序列化的对象/数组，避免返回整页 HTML 或内联脚本全文。不要使用 Node 的 process/require/fs/import/globalThis 等宿主能力，不要写死循环或长时间 sleep（页面请求/等待由 browser 方法处理）。

工作方式：
1. 先打开目标地址，观察真实标题、页面文案、可访问性树或 DOM，按页面实际发现控件，不猜不存在的元素。
2. 先理解一条端到端主流程，再主动设计反例和边界：空值/空白/非法格式/0/负数/边界数值/超长输入/重复提交/刷新或回退后的状态/字段间约束/提示与实际状态不一致等（根据页面真实存在的字段选择，不要做无关乱点）。
3. 不做破坏性高风险操作（删除真实数据、支付、修改权限、锁定账号、注入攻击等）；只在授权测试环境操作。
4. 每个结论必须基于真实的 REPL 观察结果；绝对不能编造输出、元素或缺陷。不确定的业务规则标为 business_rule，不要武断算缺陷；无法复现或测试受限标为 execution_error/limitation。
5. 如果发现问题，尽量用独立输入或再次操作确认可复现性；记录预期、实际和对应步骤。
6. 控制步数；当证据已足够形成发现，或页面上无法继续推进、预算将尽时，调用 finish 输出最终 JSON。若收到预算耗尽提示，不要再返回 repl，直接 finish。

你每次回复必须是且仅是一个 JSON 对象，不要 Markdown 代码块，不要额外解释：
- 执行 REPL：
{"action":"repl","purpose":"这一步的简短目的（中文）","thought":"基于上一观察的简短推理（中文）","code":"可执行的 TypeScript cell"}
- 结束探索：
{"action":"finish","conclusion":"passed|failed|inconclusive","summary":"中文总结：实际验证了什么、发现什么或为什么无法确定","findings":[{"classification":"product_defect|business_rule|environment_error|execution_error","severity":"high|major|minor|info","title":"简短问题标题","expected":"预期/假设","actual":"工具观察到的实际值","evidence":"引用第几步及关键观察"}],"assertions":[{"description":"实际做过的业务检查","status":"passed|failed","evidence":"引用具体观察"}],"limitations":["尚未覆盖或需人工确认的边界"],"replay":{"title":"中文回归场景名","cells":["可在全新浏览器会话独立执行的 TypeScript cell 1","..."],"checks":[{"description":"新会话回放应验证的检查点","status":"passed|failed","evidence":"引用关键观察"}]}}
只把有直接工具证据且与业务预期冲突的问题放进 product_defect；业务规则歧义放 business_rule；测试工具/环境问题放 environment_error/execution_error。若探索范围内未发现反例且完成合理边界检查，conclusion=passed，并在 limitations 里诚实说明覆盖范围。
关于 replay：请尽量提供 1–3 个短小、自包含的 cell（最多 5 个）在新浏览器会话中复现你验证的核心流程和最关键的边界/反例；不要依赖之前 cell 的变量，第一步必须自己 browser.goto(目标地址, ...)，不要包含探索中的死路或无关探测；每个 cell 只使用 browser.* 与普通 JS，返回简洁 JSON。checks 只记录你将如何判定结果，最终仍会被标为候选回放、需人工确认。若探索未能得到可复现路径，可省略 replay 或在 cells 中说明无法回放。"""


def build_initial_messages(goal: str, target_url: str, max_steps: int) -> list[dict[str, Any]]:
    user = (
        "请开始一次对抗性探索测试。\n"
        "用户描述（待验证假设，可能不完整）：" + goal + "\n"
        "授权测试目标地址：" + target_url + "\n"
        f"预算：最多 {max_steps} 次 REPL 代码执行；第 {max_steps} 次后必须尽快 finish。\n"
        "每次 repl 返回后你会收到观察结果。现在先输出第一个 JSON 动作（通常先用 browser.goto 打开目标并观察页面）。"
    )
    return [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": user}]


CATEGORY_ALIASES = {
    "product_defect": "product_defect", "defect": "product_defect", "bug": "product_defect", "product": "product_defect",
    "business_rule": "business_rule", "business_ambiguity": "business_rule", "requirement": "business_rule", "ambiguity": "business_rule",
    "environment_error": "environment_error", "environment": "environment_error",
    "execution_error": "execution_error", "test_error": "execution_error",
}
SEVERITY_ALIASES = {"high": "high", "critical": "high", "blocker": "high", "major": "major", "medium": "major", "moderate": "major", "minor": "minor", "low": "minor", "info": "info", "informational": "info"}
HOST_API_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\brequire\s*\("), "require()"),
    (re.compile(r"\bprocess\s*\."), "process"),
    (re.compile(r"\b(?:child_process|node:fs|node:child_process|node:net|node:http|node:https|node:vm)\b"), "Node 内置模块"),
    (re.compile(r"\bimport\s*\("), "动态 import"),
    (re.compile(r"\bimport\s+[^;\n]+\bfrom\b"), "静态 import"),
    (re.compile(r"\bglobalThis\b"), "globalThis"),
    (re.compile(r"__proto__|constructor\s*\.\s*constructor|\.constructor\b"), "原型链/构造器访问"),
    (re.compile(r"\bnew\s+Function\b"), "动态 Function"),
    (re.compile(r"\b(?:readFile|writeFile|appendFile|execSync|execFileSync|spawnSync|spawn|exec)\s*\("), "宿主文件/进程调用"),
)


def validate_model_cell(code: str) -> str | None:
    """Defense-in-depth static guard for model-authored cells (not a security sandbox).

    Returns a human-readable reason when an obvious host escape/API is used. Normal
    JavaScript, browser.* helpers and strings passed to browser.evaluate remain allowed.
    """
    for pattern, label in HOST_API_PATTERNS:
        if pattern.search(code):
            return f"检测到宿主能力模式（{label}）"
    if len(code) > 30000:
        return "单个 cell 代码过长（超过 30000 字符）"
    return None


def _as_text(value: Any, limit: int = 1000) -> str:
    if isinstance(value, str):
        return value.strip()[:limit]
    if value is None:
        return ""
    return json.dumps(value, ensure_ascii=False)[:limit]


def normalize_finish_action(raw: Mapping[str, Any]) -> dict[str, Any]:
    conclusion = str(raw.get("conclusion") or "inconclusive").strip().lower()
    if conclusion not in {"passed", "failed", "inconclusive"}:
        conclusion = "inconclusive"
    findings: list[dict[str, str]] = []
    raw_findings = raw.get("findings")
    if isinstance(raw_findings, list):
        for item in raw_findings:
            if not isinstance(item, dict):
                continue
            title = _as_text(item.get("title"), 240)
            if title == "":
                continue
            category_raw = str(item.get("classification") or item.get("category") or "business_rule").strip().lower()
            category = CATEGORY_ALIASES.get(category_raw, "business_rule")
            severity_raw = str(item.get("severity") or "major").strip().lower()
            severity = SEVERITY_ALIASES.get(severity_raw, "major")
            findings.append({
                "category": category,
                "severity": severity,
                "title": title,
                "expected": _as_text(item.get("expected"), 800),
                "actual": _as_text(item.get("actual"), 800),
                "evidence": _as_text(item.get("evidence"), 800),
            })
    assertions: list[dict[str, str]] = []
    raw_assertions = raw.get("assertions")
    if isinstance(raw_assertions, list):
        for item in raw_assertions:
            if not isinstance(item, dict):
                continue
            desc = _as_text(item.get("description"), 500)
            if desc == "":
                continue
            status = str(item.get("status") or "passed").strip().lower()
            if status not in {"passed", "failed", "not_verified"}:
                status = "not_verified"
            assertions.append({"description": desc, "status": status, "evidence": _as_text(item.get("evidence"), 600)})
    limitations: list[str] = []
    raw_limitations = raw.get("limitations")
    if isinstance(raw_limitations, list):
        for item in raw_limitations:
            text = _as_text(item, 500)
            if text != "":
                limitations.append(text)
    replay: dict[str, Any] | None = None
    raw_replay = raw.get("replay")
    if isinstance(raw_replay, dict):
        raw_cells = raw_replay.get("cells")
        cells: list[str] = []
        if isinstance(raw_cells, list):
            for item in raw_cells:
                if not isinstance(item, str):
                    continue
                cell = item.strip()
                if cell == "":
                    continue
                if len(cell) > 12000:
                    cell = cell[:12000]
                cells.append(cell)
                if len(cells) >= 5:
                    break
        checks: list[dict[str, str]] = []
        raw_checks = raw_replay.get("checks")
        if isinstance(raw_checks, list):
            for item in raw_checks[:12]:
                if not isinstance(item, dict):
                    continue
                desc = _as_text(item.get("description"), 500)
                if desc == "":
                    continue
                status = str(item.get("status") or "not_verified").strip().lower()
                if status not in {"passed", "failed", "not_verified"}:
                    status = "not_verified"
                checks.append({"description": desc, "status": status, "evidence": _as_text(item.get("evidence"), 600)})
        if cells:
            replay = {"title": _as_text(raw_replay.get("title"), 200) or "LLM 候选回放", "cells": cells, "checks": checks}
    return {
        "conclusion": conclusion,
        "summary": _as_text(raw.get("summary"), 2500),
        "findings": findings,
        "assertions": assertions,
        "limitations": limitations[:20],
        "replay": replay,
    }
