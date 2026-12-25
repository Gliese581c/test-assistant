"""LLM-assisted repair proposals for failed read-only simulation macros."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any, Callable

from .llm import LlmConfig, LlmError, LlmGateway, extract_json_object, load_llm_config
from .planner import load_planner_config, validate_readonly_cell

LOGGER = logging.getLogger("test_assistant.self_heal")

SELF_HEAL_SYSTEM_PROMPT = """你是 test-assistant 的只读业务宏修复器。一个已登记的只读 目标系统 宏观脚本执行失败，请根据错误信息和当前页面摘要给出修复后的完整脚本。

硬性边界：
1. 只允许只读页面操作：browser.goto/url/title/text/evaluate/clickText/waitFor/waitForSelector/ax/observe/sleep。禁止填写、提交、保存、新建、编辑、删除、导出、上传、下载、审核、修订、检出/检入、下发、投料或任何写操作。
2. 不要使用 fetch/XMLHttpRequest/require/process/fs/child_process/import/globalThis/动态函数；不要调用 browser.click(selector)、dblclick、select、hover；不要修改 DOM、Cookie、localStorage。
3. 保持宏原来的业务目的和只读返回契约：脚本是一个可被 await 的 TypeScript/JavaScript REPL cell，以 return 返回简洁 JSON/字符串（不要 Markdown 围栏）。优先修正选择器、等待条件、空值保护和页面路径，不要扩大操作范围。
4. 如果无法在只读边界内修复，返回 code 为空字符串并说明原因。不要猜测凭据，不要重新登录。

只返回一个 JSON 对象：{"diagnosis":"中文简短诊断","confidence":"high|medium|low","code":"完整修复后的脚本，无法修复时为空字符串"}"""


class SelfHealRejected(ValueError):
    """The model response did not pass the read-only macro validation."""


class MacroHealer:
    """Proposes validated read-only macro repairs through the existing LLM gateway."""

    def __init__(self, repo_root: Path, gateway_factory: Callable[[LlmConfig], Any] | None = None) -> None:
        self.repo_root = repo_root
        self._gateway_factory = gateway_factory or (lambda config: LlmGateway(config, retries=0))

    def is_configured(self) -> bool:
        """Whether an LLM endpoint/key/model is available for self-healing."""
        try:
            return bool(load_planner_config(self.repo_root).configured)
        except Exception:
            return False

    def propose(self, *, macro: dict[str, Any], error: str, page_context: dict[str, Any] | None = None) -> dict[str, Any]:
        """Return {status, diagnosis, confidence, code, model, error}. Never executes code."""
        try:
            config = load_planner_config(self.repo_root)
        except Exception as exc:
            return {"status": "not_configured", "error": str(exc)[:300], "code": "", "diagnosis": "", "confidence": "", "model": ""}
        if not getattr(config, "configured", False):
            return {"status": "not_configured", "error": "LLM 尚未配置，跳过自愈修复", "code": "", "diagnosis": "", "confidence": "", "model": getattr(config, "model", "")}
        macro_id = str(macro.get("id") or "")
        title = str(macro.get("title") or "")
        original_code = str(macro.get("code") or "")[:20000]
        safe_context = page_context if isinstance(page_context, dict) else {}
        user_message = json.dumps({
            "macroId": macro_id,
            "title": title,
            "method": macro.get("method", ""),
            "error": str(error or "")[:2000],
            "page": {key: str(safe_context.get(key) or "")[:1500] for key in ("url", "title", "text")},
            "originalCode": original_code,
        }, ensure_ascii=False)
        try:
            gateway = self._gateway_factory(config)
            response = gateway.chat([
                {"role": "system", "content": SELF_HEAL_SYSTEM_PROMPT},
                {"role": "user", "content": user_message},
            ], temperature=0.1)
        except LlmError as exc:
            return {"status": "llm_error", "error": str(exc.message if hasattr(exc, "message") else exc)[:500], "code": "", "diagnosis": "", "confidence": "", "model": getattr(config, "model", "")}
        except Exception as exc:
            LOGGER.warning("macro self-heal LLM call failed: %s", str(exc)[:300])
            return {"status": "llm_error", "error": str(exc)[:500], "code": "", "diagnosis": "", "confidence": "", "model": getattr(config, "model", "")}
        try:
            payload = extract_json_object(response.content)
        except Exception as exc:
            return {"status": "invalid_response", "error": "模型返回不是合法 JSON：" + str(exc)[:200], "code": "", "diagnosis": "", "confidence": "", "model": getattr(response, "model", getattr(config, "model", ""))}
        diagnosis = str(payload.get("diagnosis") or "").strip()[:1000]
        confidence = str(payload.get("confidence") or "").strip().lower()
        if confidence not in {"high", "medium", "low"}: confidence = "low"
        raw_code = payload.get("code")
        if raw_code is None or (isinstance(raw_code, str) and raw_code.strip() == ""):
            return {"status": "unrepaired", "diagnosis": diagnosis, "confidence": confidence, "code": "", "error": "模型判断无法在只读边界内修复", "model": getattr(response, "model", getattr(config, "model", ""))}
        if not isinstance(raw_code, str):
            return {"status": "rejected", "diagnosis": diagnosis, "confidence": confidence, "code": "", "error": "修复脚本不是字符串", "model": getattr(response, "model", getattr(config, "model", ""))}
        code = raw_code.strip()
        if len(code) > 16000:
            return {"status": "rejected", "diagnosis": diagnosis, "confidence": confidence, "code": "", "error": "修复脚本超过 16000 字符", "model": getattr(response, "model", getattr(config, "model", ""))}
        rejection = validate_readonly_cell(code)
        if rejection is not None:
            return {"status": "rejected", "diagnosis": diagnosis, "confidence": confidence, "code": "", "error": "修复脚本未通过只读校验：" + rejection, "model": getattr(response, "model", getattr(config, "model", ""))}
        return {
            "status": "proposed", "diagnosis": diagnosis, "confidence": confidence, "code": code,
            "model": getattr(response, "model", getattr(config, "model", "")), "error": None,
        }
