"""Versioned action-asset center: pack validation, diff preview, apply/restore, modules and active runtime."""

from __future__ import annotations

import copy
import difflib
import hashlib
import io
import json
import logging
import os
import re
import secrets
import threading
import time
import zipfile
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any, Mapping

from .action_asset_runtime import ActionAssetRuntime, build_builtin_snapshot
from .script_guard import JsSyntaxChecker, find_script_issue_line, readonly_script_problem, write_script_problem
from .standard_actions import MAX_STANDARD_ACTIONS, validate_standard_library
from .store import Store, now_iso

LOGGER = logging.getLogger("test_assistant.action_assets")

SCHEMA_VERSION = "1.0"
PACK_KIND = "test-assistant-action-pack"
MAX_UPLOAD_BYTES = 64 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
MAX_PACK_FILE_BYTES = 32 * 1024 * 1024
MAX_ZIP_ENTRIES = 32
MAX_COMPRESSION_RATIO = 100
MAX_MODULES = 200
MAX_MACROS = 5000
MAX_SCENARIOS = 200
UPLOAD_TTL_SECONDS = 45 * 60
MAX_PENDING_UPLOADS = 16
MODULE_COLORS = ("blue", "teal", "purple", "orange", "green", "pink")
MODULE_ID_RE = re.compile(r"^[a-z][a-z0-9_]{1,39}$")
INTENSITY_IDS = ("light", "standard", "peak")
REQUIRED_PACK_KEYS = ("modules", "actionLibrary", "macros", "scenarios")
DEFAULT_PACK_FILES = {"modules": "modules.json", "actionLibrary": "action-library.json", "macros": "macros.json", "scenarios": "scenarios.json"}
LICENSE_FIELDS = {
    "license_tags", "primary_license_tag", "license_tag_status", "license_packages",
    "primary_license_category", "primary_license_function", "license_functions",
}


class ActionAssetError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class _ZipLimitExceeded(Exception):
    pass


# ---------------------------------------------------------------------------
# shared helpers
# ---------------------------------------------------------------------------

def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _issue(code: str, location: str, asset_type: str, message: str, suggestion: str = "", **extra: Any) -> dict[str, Any]:
    item: dict[str, Any] = {"code": code, "location": location, "assetType": asset_type, "message": message, "suggestion": suggestion}
    if extra.get("macroId") is not None:
        item["macroId"] = extra["macroId"]
    if extra.get("line") is not None:
        item["line"] = extra["line"]
    return item


def _add_error(staged: dict[str, list[dict[str, Any]]], stage: str, issue: dict[str, Any]) -> None:
    staged[stage].append(issue)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _sanitize_filename(filename: Any) -> str:
    raw = str(filename or "").strip().replace("\\", "/")
    name = raw.rsplit("/", 1)[-1]
    name = "".join(ch for ch in name if ch.isprintable() and ch not in '<>:"|?*')
    name = name.replace("..", "_").strip(". ")
    return (name or "action-pack.zip")[:160]


def _safe_member_name(raw: str) -> str | None:
    if not isinstance(raw, str) or raw == "" or "\x00" in raw:
        return None
    name = raw.replace("\\", "/")
    if name.startswith("/") or re.match(r"^[A-Za-z]:", name):
        return None
    parts = [part for part in name.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        return None
    return "/".join(parts)


# ---------------------------------------------------------------------------
# ZIP reading (bounded, never extracts to disk)
# ---------------------------------------------------------------------------

def _read_zip_files(data: bytes) -> tuple[dict[str, bytes] | None, list[dict[str, Any]]]:
    if len(data) > MAX_UPLOAD_BYTES:
        return None, [_issue("ZIP_TOO_LARGE", "上传文件", "数据包", "数据包超过 64 MiB 上传上限", "请精简数据包后重新上传")]
    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, OSError, ValueError) as error:
        return None, [_issue("INVALID_ZIP", "上传文件", "数据包", "不是有效的 ZIP 文件：" + str(error)[:120], "请重新导出并上传 .zip 数据包")]
    errors: list[dict[str, Any]] = []
    with archive:
        infos = archive.infolist()
        seen: set[str] = set()
        entries: list[tuple[zipfile.ZipInfo, str]] = []
        declared_total = 0
        for info in infos:
            raw_name = info.filename
            if info.flag_bits & 0x1:
                errors.append(_issue("UNSAFE_ZIP_ENTRY", raw_name[:80], "数据包", "不支持加密 ZIP 条目", "请使用未加密的标准 ZIP"))
                continue
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                errors.append(_issue("UNSAFE_ZIP_ENTRY", raw_name[:80], "数据包", "ZIP 内不允许符号链接条目", "请移除符号链接后重新打包"))
                continue
            safe = _safe_member_name(raw_name)
            if safe is None:
                errors.append(_issue("UNSAFE_ZIP_PATH", raw_name[:80], "数据包", "ZIP 内包含不安全的路径（路径穿越/绝对路径/空字节）", "请使用根目录或单层包名目录"))
                continue
            if raw_name.endswith("/") or safe == "":
                continue
            if safe in seen:
                errors.append(_issue("DUPLICATE_ZIP_ENTRY", safe[:80], "数据包", "ZIP 内存在重复路径：" + safe[:80], "请移除重复条目"))
                continue
            seen.add(safe)
            if len(entries) >= MAX_ZIP_ENTRIES:
                errors.append(_issue("ZIP_TOO_MANY_FILES", "上传文件", "数据包", f"ZIP 内文件数量超过上限 {MAX_ZIP_ENTRIES}", "请只保留需要的数据文件"))
                break
            if info.file_size > MAX_PACK_FILE_BYTES:
                errors.append(_issue("ZIP_FILE_TOO_LARGE", safe[:80], "数据包", "单个文件超过上限 32 MiB", "请精简数据文件"))
                continue
            declared_total += int(info.file_size)
            if declared_total > MAX_UNCOMPRESSED_BYTES:
                errors.append(_issue("ZIP_TOO_LARGE", "上传文件", "数据包", "ZIP 解压后总大小超过上限 64 MiB", "请精简数据包"))
                break
            compress_size = int(info.compress_size)
            if info.file_size > 1024 * 1024 and (compress_size <= 0 or info.file_size / max(1, compress_size) > MAX_COMPRESSION_RATIO):
                errors.append(_issue("ZIP_BOMB_DETECTED", safe[:80], "数据包", "压缩比异常（疑似 ZIP 炸弹）", "请使用正常压缩的数据包"))
                continue
            entries.append((info, safe))
        if errors:
            return None, errors
        contents: dict[str, bytes] = {}
        total_read = 0
        for info, safe in entries:
            chunks: list[bytes] = []
            size_read = 0
            try:
                with archive.open(info, "r") as handle:
                    while True:
                        chunk = handle.read(65536)
                        if not chunk:
                            break
                        size_read += len(chunk)
                        total_read += len(chunk)
                        if size_read > MAX_PACK_FILE_BYTES or total_read > MAX_UNCOMPRESSED_BYTES:
                            raise _ZipLimitExceeded()
                        chunks.append(chunk)
            except _ZipLimitExceeded:
                errors.append(_issue("ZIP_TOO_LARGE", safe[:80], "数据包", "ZIP 解压后超过大小上限（疑似 ZIP 炸弹）", "请精简数据包"))
                return None, errors
            except (zipfile.BadZipFile, OSError, RuntimeError, ValueError) as error:
                errors.append(_issue("INVALID_ZIP", safe[:80], "数据包", "ZIP 条目无法解压：" + str(error)[:120], "请重新打包后上传"))
                return None, errors
            contents[safe] = b"".join(chunks)
    return contents, errors


def _locate_pack_entries(contents: dict[str, bytes]) -> tuple[dict[str, bytes] | None, dict[str, Any] | None]:
    if "manifest.json" in contents:
        prefix = ""
    else:
        if any("/" not in name for name in contents):
            return None, _issue("MISSING_FILE", "数据包", "数据包", "缺少必需的 manifest.json", "请确认数据包根目录包含 manifest.json")
        tops = {name.split("/", 1)[0] for name in contents}
        if len(tops) != 1:
            return None, _issue("INVALID_PACK_LAYOUT", "数据包", "数据包", "只允许根目录或单层包名目录，且所有文件需位于同一目录", "请重新打包为单层目录结构")
        prefix = next(iter(tops)) + "/"
    relative = {name[len(prefix):]: payload for name, payload in contents.items()}
    if "manifest.json" not in relative:
        return None, _issue("MISSING_FILE", "数据包", "数据包", "缺少必需的 manifest.json", "请确认数据包根目录包含 manifest.json")
    nested = [name for name in relative if "/" in name]
    if nested:
        return None, _issue("INVALID_PACK_LAYOUT", "数据包", "数据包", "只允许单层目录，发现更深层级文件：" + nested[0][:80], "请重新打包为单层目录结构")
    return relative, None


def _parse_json_file(data: bytes, filename: str, staged: dict[str, list[dict[str, Any]]]) -> dict[str, Any] | None:
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        _add_error(staged, "schema", _issue("INVALID_JSON", filename, "数据包", f"{filename} 不是 UTF-8 编码", "请使用 UTF-8 编码重新导出"))
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as error:
        _add_error(staged, "schema", _issue("INVALID_JSON", filename, "数据包", f"{filename} JSON 无法解析：第 {error.lineno} 行 {error.msg}", "请检查 JSON 语法后重新打包"))
        return None
    except (RecursionError, ValueError, MemoryError):
        _add_error(staged, "schema", _issue("INVALID_JSON", filename, "数据包", f"{filename} JSON 嵌套过深或结构非法", "请精简 JSON 嵌套层级后重新打包"))
        return None
    if not isinstance(parsed, dict):
        _add_error(staged, "schema", _issue("INVALID_JSON", filename, "数据包", f"{filename} 根节点必须是 JSON 对象", "请检查数据包格式"))
        return None
    return parsed


# ---------------------------------------------------------------------------
# pack validation
# ---------------------------------------------------------------------------

def _validate_manifest(manifest: dict[str, Any], staged: dict[str, list[dict[str, Any]]]) -> dict[str, str]:
    location = "manifest.json"
    def bad(code: str, message: str, suggestion: str = "请修正 manifest.json 后重新打包") -> None:
        _add_error(staged, "schema", _issue(code, location, "数据包", message, suggestion))
    if manifest.get("schemaVersion") != SCHEMA_VERSION:
        bad("UNSUPPORTED_SCHEMA", f"不支持的 schemaVersion：{manifest.get('schemaVersion')!r}（仅支持 1.0）")
    if manifest.get("kind") != PACK_KIND:
        bad("UNSUPPORTED_PACK_KIND", f"kind 必须为 {PACK_KIND}")
    for key, limit in (("packId", 100), ("name", 120), ("version", 64)):
        value = manifest.get(key)
        if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
            bad("INVALID_MANIFEST_FIELD", f"manifest.{key} 必须是 1–{limit} 个字符的非空字符串")
    if not isinstance(manifest.get("description", ""), str):
        bad("INVALID_MANIFEST_FIELD", "manifest.description 必须是字符串")
    if manifest.get("macroFormat") != "script":
        bad("UNSUPPORTED_MACRO_FORMAT", f"不支持的 macroFormat：{manifest.get('macroFormat')!r}（仅支持 script）")
    if manifest.get("defaultImportMode") not in ("replace_all", "merge"):
        bad("UNSUPPORTED_IMPORT_MODE", "defaultImportMode 必须是 replace_all 或 merge")
    scope = manifest.get("restoreScope")
    if not isinstance(scope, list) or any(not isinstance(item, str) for item in scope) or len(scope) != len(set(scope)) or set(scope) != set(REQUIRED_PACK_KEYS):
        bad("UNSUPPORTED_RESTORE_SCOPE", "restoreScope 必须且只能包含 actionLibrary、modules、macros、scenarios", "仅支持恢复动作库、模块、宏与场景")
    counts = manifest.get("counts")
    if not isinstance(counts, dict) or any(not _is_int(counts.get(key)) or counts.get(key, -1) < 0 for key in ("modules", "actions", "macros", "scenarios")):
        bad("INVALID_COUNTS", "manifest.counts 必须包含非负整数 modules/actions/macros/scenarios")
    if manifest.get("desensitized") is not True:
        bad("DESENSITIZATION_REQUIRED", "manifest.desensitized 必须为 true（数据包必须已完成脱敏）", "请先完成脱敏并标记 desensitized=true")
    files = manifest.get("files")
    resolved: dict[str, str] = {}
    if not isinstance(files, dict):
        bad("INVALID_MANIFEST_FILES", "manifest.files 必须是对象，映射四类数据文件")
        files = {}
    used: set[str] = set()
    for key in REQUIRED_PACK_KEYS:
        if key not in files:
            bad("INVALID_MANIFEST_FILES", f"manifest.files 缺少 {key} 映射")
            resolved[key] = DEFAULT_PACK_FILES[key]
            continue
        name = files.get(key)
        if not isinstance(name, str) or not name or "/" in name or "\\" in name or name in (".", "..") or not name.lower().endswith(".json"):
            bad("INVALID_MANIFEST_FILES", f"manifest.files.{key} 必须是单层 .json 文件名")
            name = DEFAULT_PACK_FILES[key]
        if name in used:
            bad("INVALID_MANIFEST_FILES", f"manifest.files 中文件名重复：{name}")
        used.add(name)
        resolved[key] = name
    checksums = manifest.get("checksums")
    if not isinstance(checksums, dict):
        bad("INVALID_MANIFEST_CHECKSUMS", "manifest.checksums 必须是对象")
        checksums = {}
    for name in resolved.values():
        value = checksums.get(name)
        if not isinstance(value, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", value):
            bad("INVALID_MANIFEST_CHECKSUMS", f"manifest.checksums 缺少 {name} 的有效 SHA-256")
    return resolved


def _validate_modules_payload(payload: dict[str, Any], staged: dict[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    if payload.get("schemaVersion") != SCHEMA_VERSION:
        _add_error(staged, "schema", _issue("UNSUPPORTED_SCHEMA", "modules.json", "模块", "modules.json schemaVersion 不支持（仅支持 1.0）", "请使用 schema 1.0"))
    raw_modules = payload.get("modules")
    output: list[dict[str, Any]] = []
    if not isinstance(raw_modules, list):
        _add_error(staged, "schema", _issue("INVALID_MODULES", "modules.json", "模块", "modules 必须是数组", "请修正 modules.json"))
        return output
    if len(raw_modules) > MAX_MODULES:
        _add_error(staged, "schema", _issue("MODULE_LIMIT_EXCEEDED", "modules.json", "模块", f"模块数量超过上限 {MAX_MODULES}", "请精简模块"))
    seen: set[str] = set()
    duplicates: list[str] = []
    for index, raw in enumerate(raw_modules[:MAX_MODULES]):
        where = f"modules.json · 索引 {index}"
        if not isinstance(raw, dict):
            _add_error(staged, "schema", _issue("INVALID_MODULE", where, "模块", "模块条目必须是对象", "请修正 modules.json"))
            continue
        module_id = raw.get("id")
        if not isinstance(module_id, str) or not MODULE_ID_RE.fullmatch(module_id):
            _add_error(staged, "schema", _issue("INVALID_MODULE_ID", where, "模块", "模块 id 必须匹配 ^[a-z][a-z0-9_]{1,39}$", "请修正模块 id"))
            continue
        if module_id in seen:
            duplicates.append(module_id)
            continue
        seen.add(module_id)
        name = raw.get("name")
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 60:
            _add_error(staged, "schema", _issue("INVALID_MODULE_NAME", where, "模块", "模块 name 必须是 1–60 个字符", "请修正模块名称"))
            name = (name.strip()[:60] if isinstance(name, str) else "") or module_id
        description = raw.get("description", "")
        if description is None:
            description = ""
        if not isinstance(description, str) or len(description) > 500:
            _add_error(staged, "schema", _issue("INVALID_MODULE_DESCRIPTION", where, "模块", "模块 description 必须是不超过 500 字符的字符串", "请精简模块说明"))
            description = description[:500] if isinstance(description, str) else ""
        color = raw.get("color", "blue")
        if color in (None, ""):
            color = "blue"
        if not isinstance(color, str) or color not in MODULE_COLORS:
            _add_error(staged, "schema", _issue("INVALID_MODULE_COLOR", where, "模块", "模块 color 必须是 " + " / ".join(MODULE_COLORS), "请选择允许的颜色标签"))
            color = "blue"
        order = raw.get("order")
        if not _is_int(order) or order < 1 or order > 1000:
            _add_error(staged, "schema", _issue("INVALID_MODULE_ORDER", where, "模块", "模块 order 必须是 1–1000 的整数", "请修正模块排序"))
            order = index + 1
        output.append({"id": module_id, "name": name.strip()[:60], "order": int(order), "description": description.strip()[:500], "color": color})
    if duplicates:
        _add_error(staged, "references", _issue("DUPLICATE_MODULE_ID", "modules.json", "模块", "模块 id 重复：" + ", ".join(dict.fromkeys(duplicates)), "请确保模块 id 唯一"))
    return output


def _validate_macros_payload(payload: dict[str, Any], staged: dict[str, list[dict[str, Any]]], module_ids: set[str] | None) -> list[tuple[int, dict[str, Any], str, Any]]:
    if payload.get("schemaVersion") != SCHEMA_VERSION:
        _add_error(staged, "schema", _issue("UNSUPPORTED_SCHEMA", "macros.json", "宏", "macros.json schemaVersion 不支持（仅支持 1.0）", "请使用 schema 1.0"))
    if payload.get("macroMode") != "script":
        _add_error(staged, "schema", _issue("UNSUPPORTED_MACRO_FORMAT", "macros.json", "宏", f"macroMode 必须为 script（当前 {payload.get('macroMode')!r}）", "请导出完整脚本模式的数据包"))
    raw_macros = payload.get("macros")
    output: list[tuple[int, dict[str, Any], str, Any]] = []
    if not isinstance(raw_macros, list):
        _add_error(staged, "schema", _issue("INVALID_MACROS", "macros.json", "宏", "macros 必须是数组", "请修正 macros.json"))
        return output
    if len(raw_macros) > MAX_MACROS:
        _add_error(staged, "schema", _issue("MACRO_LIMIT_EXCEEDED", "macros.json", "宏", f"宏数量超过上限 {MAX_MACROS}", "请精简宏"))
    seen: set[str] = set()
    duplicates: list[str] = []
    for index, raw in enumerate(raw_macros[:MAX_MACROS]):
        where = f"macros.json · 索引 {index}"
        if not isinstance(raw, dict):
            _add_error(staged, "schema", _issue("INVALID_MACRO", where, "宏", "宏条目必须是对象", "请修正 macros.json"))
            continue
        raw_id = raw.get("id")
        if not isinstance(raw_id, str) or not raw_id.strip() or len(raw_id.strip()) > 64:
            _add_error(staged, "schema", _issue("INVALID_MACRO_ID", where, "宏", "宏 id 必须是 1–64 个字符的字符串", "请修正宏 id"))
            continue
        macro_id = raw_id.strip()
        if macro_id in seen:
            duplicates.append(macro_id)
            continue
        seen.add(macro_id)
        raw_action = raw.get("actionId")
        if not isinstance(raw_action, str) or not raw_action.strip() or len(raw_action.strip()) > 64:
            _add_error(staged, "schema", _issue("INVALID_MACRO_ACTION_ID", where, "宏", f"{macro_id} 缺少有效的 actionId", "请填写动作库中的 action_id", macroId=macro_id))
            action_id = macro_id
        else:
            action_id = raw_action.strip()
        title = raw.get("title")
        if not isinstance(title, str) or not title.strip() or len(title.strip()) > 200:
            _add_error(staged, "schema", _issue("INVALID_MACRO_TITLE", where, "宏", f"{macro_id} 缺少有效的 title（1–200 字符）", "请修正宏标题", macroId=macro_id))
            title = title.strip()[:200] if isinstance(title, str) and title.strip() else macro_id
        description = raw.get("description", "")
        if description is None:
            description = ""
        if not isinstance(description, str) or len(description) > 2000:
            _add_error(staged, "schema", _issue("INVALID_MACRO_DESCRIPTION", where, "宏", f"{macro_id} description 必须是不超过 2000 字符的字符串", "请精简宏说明", macroId=macro_id))
            description = description[:2000] if isinstance(description, str) else ""
        batch = raw.get("batch")
        if not isinstance(batch, str) or not batch.strip() or len(batch.strip()) > 32:
            _add_error(staged, "schema", _issue("INVALID_MACRO_BATCH", where, "宏", f"{macro_id} batch 必须是 1–32 个字符", "请修正批次", macroId=macro_id))
            batch = "write" if raw.get("kind") == "write" else "G0"
        batch = batch.strip()
        kind = raw.get("kind")
        if kind not in ("read", "write"):
            _add_error(staged, "schema", _issue("INVALID_MACRO_KIND", where, "宏", f"{macro_id} kind 必须是 read 或 write", "请修正宏类型", macroId=macro_id))
            kind = "write" if raw.get("readOnly") is False else "read"
        if kind == "write" and batch != "write":
            _add_error(staged, "schema", _issue("INVALID_MACRO_BATCH", where, "宏", f"写入宏 {macro_id} 的 batch 必须为 write", "请修正写入宏批次", macroId=macro_id))
        if kind == "read" and batch == "write":
            _add_error(staged, "schema", _issue("INVALID_MACRO_BATCH", where, "宏", f"只读宏 {macro_id} 的 batch 不能为 write", "请修正只读宏批次", macroId=macro_id))
        read_only = raw.get("readOnly")
        if not isinstance(read_only, bool) or read_only != (kind == "read"):
            _add_error(staged, "schema", _issue("INVALID_MACRO_READONLY", where, "宏", f"{macro_id} readOnly 必须与 kind 一致（read=true / write=false）", "请修正 readOnly", macroId=macro_id))
        method = raw.get("method")
        if not isinstance(method, str) or not method.strip() or len(method.strip()) > 128:
            _add_error(staged, "schema", _issue("INVALID_MACRO_METHOD", where, "宏", f"{macro_id} method 必须是 1–128 个字符", "请修正方法名", macroId=macro_id))
            method = method.strip()[:128] if isinstance(method, str) else ""
        calibrated = raw.get("calibrated", False)
        if not isinstance(calibrated, bool):
            _add_error(staged, "schema", _issue("INVALID_MACRO_FLAG", where, "宏", f"{macro_id} calibrated 必须是布尔值", "请修正校准标记", macroId=macro_id))
            calibrated = bool(calibrated)
        review = raw.get("review", False)
        if not isinstance(review, bool):
            _add_error(staged, "schema", _issue("INVALID_MACRO_FLAG", where, "宏", f"{macro_id} review 必须是布尔值", "请修正待复核标记", macroId=macro_id))
            review = bool(review)
        action_type = raw.get("actionType", "")
        if action_type is None:
            action_type = ""
        if not isinstance(action_type, str) or len(action_type) > 100:
            _add_error(staged, "schema", _issue("INVALID_MACRO_FIELD", where, "宏", f"{macro_id} actionType 必须是不超过 100 字符的字符串", "请修正 actionType", macroId=macro_id))
            action_type = action_type[:100] if isinstance(action_type, str) else ""
        route = raw.get("route", "")
        if route is None:
            route = ""
        if not isinstance(route, str) or len(route) > 200:
            _add_error(staged, "schema", _issue("INVALID_MACRO_FIELD", where, "宏", f"{macro_id} route 必须是不超过 200 字符的字符串", "请修正 route", macroId=macro_id))
            route = route[:200] if isinstance(route, str) else ""
        module = raw.get("module", "")
        module = module.strip()[:100] if isinstance(module, str) and module.strip() else ""
        script = raw.get("script")
        script_value: str = script if isinstance(script, str) else ""
        raw_requires_isolation = raw.get("requiresIsolation")
        raw_requires_confirm = raw.get("requiresConfirm")
        if kind == "read":
            raw_module_id = raw.get("moduleId")
            if not isinstance(raw_module_id, str) or not raw_module_id.strip():
                _add_error(staged, "references", _issue("MACRO_MODULE_MISSING", where, "宏", f"只读宏 {macro_id} 缺少 moduleId", "请为只读宏指定所属模块", macroId=macro_id))
                module_id = ""
            else:
                module_id = raw_module_id.strip()
                if module_ids is not None and module_id not in module_ids:
                    _add_error(staged, "references", _issue("MACRO_MODULE_UNKNOWN", where, "宏", f"只读宏 {macro_id} 引用了不存在的模块：{module_id}", "请检查模块引用或补充对应模块", macroId=macro_id))
            requires_isolation = bool(raw_requires_isolation) if isinstance(raw_requires_isolation, bool) else False
            requires_confirm = bool(raw_requires_confirm) if isinstance(raw_requires_confirm, bool) else False
        else:
            raw_module_id = raw.get("moduleId")
            if raw_module_id not in (None, ""):
                _add_error(staged, "references", _issue("WRITE_MACRO_HAS_MODULE", where, "宏", f"写入宏 {macro_id} 不能带 moduleId（写入宏不参与功能模块）", "请移除写入宏的 moduleId", macroId=macro_id))
            if raw_requires_isolation is not True or raw_requires_confirm is not True:
                _add_error(staged, "references", _issue("WRITE_MACRO_MISSING_ISOLATION", where, "宏", f"写入宏 {macro_id} 必须设置 requiresIsolation=true 且 requiresConfirm=true", "请补充隔离与确认标记", macroId=macro_id))
            module_id = ""
            requires_isolation = True
            requires_confirm = True
        normalized: dict[str, Any] = {
            "id": macro_id, "actionId": action_id, "title": title.strip()[:200], "description": description.strip()[:2000],
            "batch": batch, "kind": kind, "readOnly": kind == "read", "method": method.strip()[:128],
            "calibrated": calibrated, "review": review, "actionType": action_type.strip()[:100], "route": route.strip()[:200],
            "requiresIsolation": requires_isolation, "requiresConfirm": requires_confirm, "script": script_value,
        }
        if module:
            normalized["module"] = module
        if kind == "read":
            normalized["moduleId"] = module_id
        output.append((index, normalized, kind, script))
    if duplicates:
        _add_error(staged, "references", _issue("DUPLICATE_MACRO_ID", "macros.json", "宏", "宏 id 重复：" + ", ".join(dict.fromkeys(duplicates)), "请确保宏 id 唯一"))
    return output


def _validate_scenarios_payload(payload: dict[str, Any], staged: dict[str, list[dict[str, Any]]], macros_by_id: dict[str, dict[str, Any]], check_macros: bool = True) -> list[dict[str, Any]]:
    if payload.get("schemaVersion") != SCHEMA_VERSION:
        _add_error(staged, "schema", _issue("UNSUPPORTED_SCHEMA", "scenarios.json", "场景", "scenarios.json schemaVersion 不支持（仅支持 1.0）", "请使用 schema 1.0"))
    raw_scenarios = payload.get("scenarios")
    output: list[dict[str, Any]] = []
    if not isinstance(raw_scenarios, list):
        _add_error(staged, "schema", _issue("INVALID_SCENARIOS", "scenarios.json", "场景", "scenarios 必须是数组", "请修正 scenarios.json"))
        return output
    if len(raw_scenarios) > MAX_SCENARIOS:
        _add_error(staged, "schema", _issue("SCENARIO_LIMIT_EXCEEDED", "scenarios.json", "场景", f"场景数量超过上限 {MAX_SCENARIOS}", "请精简场景"))
    seen: set[str] = set()
    duplicates: list[str] = []
    for index, raw in enumerate(raw_scenarios[:MAX_SCENARIOS]):
        where = f"scenarios.json · 索引 {index}"
        if not isinstance(raw, dict):
            _add_error(staged, "schema", _issue("INVALID_SCENARIO", where, "场景", "场景条目必须是对象", "请修正 scenarios.json"))
            continue
        raw_id = raw.get("id")
        if not isinstance(raw_id, str) or not raw_id.strip() or len(raw_id.strip()) > 64:
            _add_error(staged, "schema", _issue("INVALID_SCENARIO_ID", where, "场景", "场景 id 必须是 1–64 个字符的字符串", "请修正场景 id"))
            continue
        scenario_id = raw_id.strip()
        if scenario_id in seen:
            duplicates.append(scenario_id)
            continue
        seen.add(scenario_id)
        def _text(key: str, limit: int, required: bool = False, default: str = "") -> str:
            value = raw.get(key, default)
            if value is None:
                value = ""
            if not isinstance(value, str) or (required and not value.strip()) or len(value) > limit:
                _add_error(staged, "schema", _issue("INVALID_SCENARIO_FIELD", where, "场景", f"场景 {scenario_id} 的 {key} 必须是{'非空' if required else ''}不超过 {limit} 字符的字符串", "请修正场景字段"))
                return value.strip()[:limit] if isinstance(value, str) else ""
            return value.strip()
        title = _text("title", 120, required=True) or scenario_id
        version = _text("version", 64)
        tag = _text("tag", 32)
        profiles = _text("profiles", 100)
        description = _text("description", 2000)
        highlights_raw = raw.get("highlights", [])
        highlights: list[str] = []
        if not isinstance(highlights_raw, list) or len(highlights_raw) > 20 or any(not isinstance(item, str) or len(item) > 200 for item in highlights_raw):
            _add_error(staged, "schema", _issue("INVALID_SCENARIO_FIELD", where, "场景", f"场景 {scenario_id} 的 highlights 必须是最多 20 条、每条不超过 200 字符的字符串数组", "请修正场景亮点"))
        else:
            highlights = [item.strip() for item in highlights_raw]
        recommended = raw.get("recommendedUsers", 0)
        if not _is_int(recommended) or recommended < 0 or recommended > 1000000:
            _add_error(staged, "schema", _issue("INVALID_SCENARIO_FIELD", where, "场景", f"场景 {scenario_id} 的 recommendedUsers 必须是非负整数", "请修正推荐人数"))
            recommended = 0
        intensity = raw.get("defaultIntensity", "standard")
        if intensity not in INTENSITY_IDS:
            _add_error(staged, "schema", _issue("INVALID_SCENARIO_FIELD", where, "场景", f"场景 {scenario_id} 的 defaultIntensity 必须是 light / standard / peak", "请修正默认强度"))
            intensity = "standard"
        requires_write = raw.get("requiresWrite", False)
        if not isinstance(requires_write, bool):
            _add_error(staged, "schema", _issue("INVALID_SCENARIO_FIELD", where, "场景", f"场景 {scenario_id} 的 requiresWrite 必须是布尔值", "请修正 requiresWrite"))
            requires_write = bool(requires_write)
        ready = raw.get("ready", True)
        if not isinstance(ready, bool):
            ready = True
        raw_ids = raw.get("macroIds")
        macro_ids: list[str] = []
        if not isinstance(raw_ids, list) or not raw_ids or any(not isinstance(item, str) or not item.strip() for item in raw_ids):
            _add_error(staged, "references", _issue("SCENARIO_MACRO_INVALID", where, "场景", f"场景 {scenario_id} 的 macroIds 必须是非空字符串数组", "请为场景指定宏集合"))
        else:
            macro_ids = [item.strip() for item in raw_ids]
            if len(set(macro_ids)) != len(macro_ids):
                dupes = [item for item, count in Counter(macro_ids).items() if count > 1]
                _add_error(staged, "references", _issue("SCENARIO_MACRO_DUPLICATE", where, "场景", f"场景 {scenario_id} 的 macroIds 包含重复宏：" + ", ".join(dupes[:5]), "请移除重复宏引用"))
            for macro_id in macro_ids:
                if not check_macros:
                    continue
                macro = macros_by_id.get(macro_id)
                if macro is None:
                    _add_error(staged, "references", _issue("SCENARIO_MACRO_MISSING", where, "场景", f"场景 {scenario_id} 引用了不存在的宏：{macro_id}", "请检查场景宏集合引用", macroId=macro_id))
                elif requires_write and macro.get("kind") != "write":
                    _add_error(staged, "references", _issue("SCENARIO_MACRO_KIND_MISMATCH", where, "场景", f"写入场景 {scenario_id} 不能包含只读宏：{macro_id}", "写入场景仅允许写入宏", macroId=macro_id))
                elif not requires_write and macro.get("kind") != "read":
                    _add_error(staged, "references", _issue("SCENARIO_MACRO_KIND_MISMATCH", where, "场景", f"只读场景 {scenario_id} 不能包含写入宏：{macro_id}", "只读场景仅允许只读宏", macroId=macro_id))
        output.append({
            "id": scenario_id, "version": version, "title": title, "tag": tag, "profiles": profiles,
            "description": description, "highlights": highlights, "recommendedUsers": int(recommended),
            "defaultIntensity": intensity, "macroIds": macro_ids, "requiresWrite": bool(requires_write),
            "ready": bool(ready), "unavailableReason": str(raw.get("unavailableReason") or "")[:300],
        })
    if duplicates:
        _add_error(staged, "references", _issue("DUPLICATE_SCENARIO_ID", "scenarios.json", "场景", "场景 id 重复：" + ", ".join(dict.fromkeys(duplicates)), "请确保场景 id 唯一"))
    return output


def _pack_public(manifest: Mapping[str, Any] | None, filename: str, size_bytes: int, sha256: str) -> dict[str, Any]:
    manifest = manifest if isinstance(manifest, Mapping) else {}
    counts = manifest.get("counts") if isinstance(manifest.get("counts"), Mapping) else {}
    def _count(key: str) -> int:
        value = counts.get(key)
        return int(value) if _is_int(value) and value >= 0 else 0
    return {
        "packId": str(manifest.get("packId") or ""), "name": str(manifest.get("name") or ""),
        "version": str(manifest.get("version") or ""), "schemaVersion": str(manifest.get("schemaVersion") or ""),
        "kind": str(manifest.get("kind") or ""), "description": str(manifest.get("description") or ""),
        "createdAt": str(manifest.get("createdAt") or ""),
        "source": dict(manifest.get("source")) if isinstance(manifest.get("source"), Mapping) else {},
        "macroFormat": str(manifest.get("macroFormat") or ""),
        "defaultImportMode": str(manifest.get("defaultImportMode") or ""),
        "counts": {"modules": _count("modules"), "actions": _count("actions"), "macros": _count("macros"), "scenarios": _count("scenarios")},
        "sha256": sha256, "desensitized": manifest.get("desensitized") is True,
        "filename": filename, "sizeBytes": size_bytes,
    }


def _build_checks(staged: dict[str, list[dict[str, Any]]], file_count: int, valid: bool) -> list[dict[str, Any]]:
    def status(stage: str) -> str:
        return "pass" if not staged.get(stage) else "fail"
    def message(stage: str) -> str:
        errors = staged.get(stage) or []
        return f"{len(errors)} 个阻断" if errors else ""
    return [
        {"id": "read", "label": "读取与解包", "status": status("read"), "message": message("read") if staged.get("read") else f"{file_count} 个文件"},
        {"id": "schema", "label": "Schema 校验", "status": status("schema"), "message": message("schema")},
        {"id": "references", "label": "引用完整性", "status": status("references"), "message": message("references")},
        {"id": "scripts", "label": "脚本安全检查", "status": status("scripts"), "message": message("scripts")},
        {"id": "diff", "label": "差异计算", "status": "pass" if valid else "pending", "message": "" if valid else "修复后计算"},
    ]


def validate_action_pack_bytes(data: bytes, filename: str = "", *, syntax_checker: JsSyntaxChecker | None = None) -> dict[str, Any]:
    """Validate one raw .zip action pack completely in memory (never executes scripts).

    Returns {valid, pack, errors, warnings, checks, parsed}. parsed is only set when
    valid is true and holds the normalized snapshot used by preview/apply.
    """
    raw = data if isinstance(data, (bytes, bytearray)) else b""
    raw = bytes(raw)
    safe_filename = _sanitize_filename(filename)
    sha256 = _sha256_hex(raw)
    staged: dict[str, list[dict[str, Any]]] = {"read": [], "schema": [], "references": [], "scripts": []}
    warnings: list[dict[str, Any]] = []
    def result(valid: bool, pack: dict[str, Any] | None, file_count: int, parsed: dict[str, Any] | None = None) -> dict[str, Any]:
        errors = [*staged["read"], *staged["schema"], *staged["references"], *staged["scripts"]]
        return {"valid": valid, "pack": pack, "errors": errors, "warnings": warnings, "checks": _build_checks(staged, file_count, valid), "parsed": parsed}
    if len(raw) == 0:
        _add_error(staged, "read", _issue("EMPTY_UPLOAD", "上传文件", "数据包", "上传内容为空", "请选择 .zip 数据包后重试"))
        return result(False, None, 0)
    if len(raw) > MAX_UPLOAD_BYTES:
        _add_error(staged, "read", _issue("ZIP_TOO_LARGE", "上传文件", "数据包", "数据包超过 64 MiB 上传上限", "请精简数据包后重新上传"))
        return result(False, None, 0)
    contents, zip_errors = _read_zip_files(raw)
    if contents is None:
        staged["read"].extend(zip_errors)
        return result(False, None, 0)
    relative, layout_error = _locate_pack_entries(contents)
    if relative is None:
        staged["read"].append(layout_error or _issue("INVALID_PACK_LAYOUT", "数据包", "数据包", "数据包目录结构无效", "请使用单层目录结构"))
        return result(False, None, len(contents))
    manifest = _parse_json_file(relative["manifest.json"], "manifest.json", staged)
    if manifest is None:
        return result(False, None, len(relative))
    pack = _pack_public(manifest, safe_filename, len(raw), sha256)
    files_map = _validate_manifest(manifest, staged)
    file_bytes: dict[str, bytes] = {}
    for key, name in files_map.items():
        if name in relative:
            file_bytes[key] = relative[name]
        else:
            _add_error(staged, "read", _issue("MISSING_FILE", "数据包", "数据包", f"缺少必需文件：{name}", "请确认数据包包含 manifest.json、modules.json、action-library.json、macros.json、scenarios.json"))
    checksums = manifest.get("checksums") if isinstance(manifest.get("checksums"), Mapping) else {}
    file_hashes: dict[str, str] = {}
    for key, name in files_map.items():
        if key not in file_bytes:
            continue
        actual = _sha256_hex(file_bytes[key])
        file_hashes[name] = actual
        expected = checksums.get(name)
        if isinstance(expected, str) and re.fullmatch(r"[0-9a-fA-F]{64}", expected) and expected.lower() != actual:
            _add_error(staged, "schema", _issue("CHECKSUM_MISMATCH", name, "数据包", f"{name} 校验和不一致，文件可能被修改或损坏", "请重新导出数据包后重试"))
    modules_payload = _parse_json_file(file_bytes["modules"], files_map["modules"], staged) if "modules" in file_bytes else None
    action_payload = _parse_json_file(file_bytes["actionLibrary"], files_map["actionLibrary"], staged) if "actionLibrary" in file_bytes else None
    macros_payload = _parse_json_file(file_bytes["macros"], files_map["macros"], staged) if "macros" in file_bytes else None
    scenarios_payload = _parse_json_file(file_bytes["scenarios"], files_map["scenarios"], staged) if "scenarios" in file_bytes else None
    modules_out: list[dict[str, Any]] = _validate_modules_payload(modules_payload, staged) if modules_payload is not None else []
    action_library: dict[str, Any] | None = None
    if action_payload is not None:
        try:
            action_library = validate_standard_library(action_payload)
            action_library["source_sha256"] = file_hashes.get(files_map["actionLibrary"], "")
            action_library["source_file"] = None
        except ValueError as error:
            _add_error(staged, "schema", _issue("ACTION_LIBRARY_INVALID", files_map["actionLibrary"], "动作库", "标准动作库校验失败：" + str(error)[:300], "请使用通过标准动作库校验的 action-library.json"))
    actions: list[dict[str, Any]] = list(action_library.get("actions") or []) if action_library else []
    action_by_id = {str(action.get("action_id")): action for action in actions if isinstance(action, dict) and isinstance(action.get("action_id"), str)}
    module_ids = {module["id"] for module in modules_out}
    macros_out = _validate_macros_payload(macros_payload, staged, module_ids if modules_payload is not None else None) if macros_payload is not None else []
    macros_by_id = {normalized["id"]: normalized for _index, normalized, _kind, _script in macros_out}
    scenarios_out = _validate_scenarios_payload(scenarios_payload, staged, macros_by_id, macros_payload is not None) if scenarios_payload is not None else []
    if isinstance(manifest.get("counts"), Mapping):
        declared = manifest.get("counts") or {}
        actual = {
            "modules": len(modules_out) if modules_payload is not None else None,
            "actions": len(actions) if action_payload is not None else None,
            "macros": len(macros_out) if macros_payload is not None else None,
            "scenarios": len(scenarios_out) if scenarios_payload is not None else None,
        }
        labels = {"modules": "模块", "actions": "动作", "macros": "宏", "scenarios": "场景"}
        for key, actual_count in actual.items():
            declared_count = declared.get(key)
            if actual_count is not None and _is_int(declared_count) and declared_count != actual_count:
                _add_error(staged, "schema", _issue("COUNT_MISMATCH", "manifest.json", "数据包", f"manifest.counts.{key}={declared_count} 与实际{labels[key]}数量 {actual_count} 不一致", "请重新导出并同步 counts"))
    checker = syntax_checker or JsSyntaxChecker()
    syntax_pairs: list[tuple[int, str]] = []
    for index, normalized, _kind, script in macros_out:
        if not isinstance(script, str):
            _add_error(staged, "scripts", _issue("SCRIPT_TYPE", f"macros.json · 索引 {index}", "宏脚本", f"{normalized['id']} 脚本必须是字符串", "请提供完整的脚本文本", macroId=normalized["id"], line=1))
        elif script.strip() == "":
            _add_error(staged, "scripts", _issue("SCRIPT_EMPTY", f"macros.json · 索引 {index}", "宏脚本", f"{normalized['id']} 脚本不能为空", "请补充完整可执行脚本", macroId=normalized["id"], line=1))
        else:
            syntax_pairs.append((index, script))
    invalid_syntax = checker.check([(str(index), code) for index, code in syntax_pairs])
    script_by_index = {index: (normalized, kind, script) for index, normalized, kind, script in macros_out}
    for index, _code in syntax_pairs:
        normalized, kind, script = script_by_index[index]
        problem = invalid_syntax.get(str(index))
        if problem is not None:
            line = problem.get("line")
            _add_error(staged, "scripts", _issue("SCRIPT_SYNTAX", f"macros.json · 索引 {index}", "宏脚本", f"{normalized['id']} 脚本语法错误：{problem.get('message')}", "修正脚本后重新打包", macroId=normalized["id"], line=line))
            continue
        guard = readonly_script_problem(script) if kind == "read" else write_script_problem(script)
        if guard is not None:
            line = find_script_issue_line(script, kind)
            if kind == "read":
                _add_error(staged, "scripts", _issue("SCRIPT_FORBIDDEN", f"macros.json · 索引 {index}", "宏脚本", f"{normalized['id']} 只读脚本未通过只读护栏（禁止/越权）：{guard}", "只读宏仅允许只读浏览器操作（点击查看/搜索/读取页面），不得写 DOM 或调用网络/宿主 API", macroId=normalized["id"], line=line))
            else:
                _add_error(staged, "scripts", _issue("SCRIPT_FORBIDDEN", f"macros.json · 索引 {index}", "宏脚本", f"{normalized['id']} 写入脚本未通过隔离护栏（禁止/越权）：{guard}", "写入宏仅允许访问本机 /write-lab（可使用 __WRITE_LAB_URL__ 占位符）并回读，不得访问外部地址或宿主/网络 API", macroId=normalized["id"], line=line))
    review_ids = [normalized["id"] for _i, normalized, _k, _s in macros_out if normalized.get("review") is True]
    if review_ids:
        warnings.append(_issue("MACRO_REVIEW", "macros.json", "宏", f"{len(review_ids)} 个宏标记为待复核：" + "、".join(review_ids[:10]) + (" 等" if len(review_ids) > 10 else ""), "建议导入后校准", macroId=review_ids[0]))
    macro_only = [(normalized["id"], normalized["actionId"]) for _i, normalized, _k, _s in macros_out if normalized["actionId"] not in action_by_id]
    if macro_only and action_payload is not None:
        warnings.append(_issue("MACRO_ONLY", "macros.json", "宏", f"{len(macro_only)} 个宏在动作库中找不到对应动作（仅宏）：" + "、".join(f"{mid}({aid})" for mid, aid in macro_only[:8]) + (" 等" if len(macro_only) > 8 else ""), "确认仅宏可接受，或在动作库中补充对应动作", macroId=macro_only[0][0]))
    if action_payload is not None and macros_payload is not None:
        bound_actions = {normalized["actionId"] for _i, normalized, _k, _s in macros_out if normalized["actionId"] in action_by_id}
        only_dictionary = [action_id for action_id in action_by_id if action_id not in bound_actions]
        if only_dictionary:
            warnings.append(_issue("DICTIONARY_ONLY", files_map["actionLibrary"], "动作", f"{len(only_dictionary)} 个动作字典条目没有绑定宏（仅字典）：" + "、".join(only_dictionary[:8]) + (" 等" if len(only_dictionary) > 8 else ""), "如需在轨迹模拟中执行，请为其补充只读宏"))
    errors_all = [*staged["read"], *staged["schema"], *staged["references"], *staged["scripts"]]
    valid = not errors_all
    parsed: dict[str, Any] | None = None
    if valid and modules_payload is not None and action_library is not None and macros_payload is not None and scenarios_payload is not None:
        snapshot = {
            "schemaVersion": SCHEMA_VERSION,
            "origin": {"packId": pack["packId"], "packName": pack["name"], "packVersion": pack["version"], "sha256": sha256, "filename": safe_filename},
            "actionLibrary": action_library,
            "modules": modules_out,
            "macros": [normalized for _i, normalized, _k, _s in macros_out],
            "scenarios": scenarios_out,
        }
        parsed = {"snapshot": snapshot, "defaultImportMode": pack["defaultImportMode"] or "replace_all", "pack": pack}
    return result(valid, pack, len(relative), parsed)

# ---------------------------------------------------------------------------
# canonical asset shapes + diff
# ---------------------------------------------------------------------------

_MACRO_METADATA_KEYS = ("title", "description", "batch", "method", "moduleId", "actionId", "actionType", "route", "requiresIsolation", "requiresConfirm", "kind", "readOnly", "calibrated", "review")
_MACRO_LABELS = {
    "title": "标题", "description": "说明", "batch": "批次", "method": "方法", "moduleId": "模块归属",
    "actionId": "动作绑定", "actionType": "动作类型", "route": "路由", "requiresIsolation": "隔离标记",
    "requiresConfirm": "确认标记", "kind": "类型", "readOnly": "只读标记", "calibrated": "校准状态", "review": "待复核标记",
}
_MODULE_LABELS = {"name": "名称", "description": "说明", "color": "颜色", "order": "排序"}
_SCENARIO_INFO_KEYS = ("title", "version", "tag", "profiles", "description", "highlights", "recommendedUsers", "defaultIntensity", "requiresWrite")


def _snapshot_actions(snapshot: Mapping[str, Any]) -> list[dict[str, Any]]:
    library = snapshot.get("actionLibrary") if isinstance(snapshot, Mapping) else None
    raw = library.get("actions") if isinstance(library, Mapping) else None
    return [action for action in raw if isinstance(action, dict) and isinstance(action.get("action_id"), str)] if isinstance(raw, list) else []


def _snapshot_list(snapshot: Mapping[str, Any], key: str) -> list[dict[str, Any]]:
    raw = snapshot.get(key) if isinstance(snapshot, Mapping) else None
    return [item for item in raw if isinstance(item, dict) and isinstance(item.get("id"), str)] if isinstance(raw, list) else []


def macro_canonical_fields(macro: Mapping[str, Any]) -> dict[str, Any]:
    kind = "write" if macro.get("kind") == "write" else "read"
    return {
        "id": str(macro.get("id") or ""),
        "actionId": str(macro.get("actionId") or macro.get("id") or ""),
        "moduleId": "" if kind == "write" else str(macro.get("moduleId") or ""),
        "title": str(macro.get("title") or ""),
        "description": str(macro.get("description") or ""),
        "batch": str(macro.get("batch") or ("write" if kind == "write" else "")),
        "kind": kind,
        "readOnly": kind == "read",
        "method": str(macro.get("method") or ""),
        "calibrated": bool(macro.get("calibrated", False)),
        "review": bool(macro.get("review", False)),
        "actionType": str(macro.get("actionType") or ""),
        "route": str(macro.get("route") or ""),
        "requiresIsolation": True if kind == "write" else bool(macro.get("requiresIsolation", False)),
        "requiresConfirm": True if kind == "write" else bool(macro.get("requiresConfirm", False)),
        "script": str(macro.get("script") or ""),
    }


def module_canonical_fields(module: Mapping[str, Any]) -> dict[str, Any]:
    order = module.get("order")
    return {
        "id": str(module.get("id") or ""), "name": str(module.get("name") or ""),
        "order": int(order) if _is_int(order) else 0,
        "description": str(module.get("description") or ""), "color": str(module.get("color") or "blue"),
    }


def scenario_canonical_fields(scenario: Mapping[str, Any]) -> dict[str, Any]:
    raw_ids = scenario.get("macroIds") if isinstance(scenario.get("macroIds"), list) else scenario.get("macros")
    ids = [str(item) for item in raw_ids] if isinstance(raw_ids, list) else []
    highlights = scenario.get("highlights") if isinstance(scenario.get("highlights"), list) else []
    recommended = scenario.get("recommendedUsers")
    return {
        "id": str(scenario.get("id") or ""), "version": str(scenario.get("version") or ""),
        "title": str(scenario.get("title") or ""), "tag": str(scenario.get("tag") or ""),
        "profiles": str(scenario.get("profiles") or ""), "description": str(scenario.get("description") or ""),
        "highlights": [str(item) for item in highlights],
        "recommendedUsers": int(recommended) if _is_int(recommended) else 0,
        "defaultIntensity": str(scenario.get("defaultIntensity") or "standard"),
        "macroIds": ids, "requiresWrite": bool(scenario.get("requiresWrite", False)),
    }


def snapshot_counts(snapshot: Mapping[str, Any]) -> dict[str, int]:
    macros = [item for item in (snapshot.get("macros") or []) if isinstance(item, Mapping)]
    readonly = sum(1 for item in macros if item.get("kind") != "write")
    write = sum(1 for item in macros if item.get("kind") == "write")
    return {
        "actions": len(_snapshot_actions(snapshot)),
        "modules": len([item for item in (snapshot.get("modules") or []) if isinstance(item, Mapping)]),
        "macros": len(macros), "readonlyMacros": readonly, "writeMacros": write,
        "scenarios": len([item for item in (snapshot.get("scenarios") or []) if isinstance(item, Mapping)]),
    }


def _canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _action_canonical(action: Mapping[str, Any]) -> str:
    return _canonical_json(action)


def _macro_canonical(macro: Mapping[str, Any]) -> str:
    return _canonical_json(macro_canonical_fields(macro))


def _scenario_canonical(scenario: Mapping[str, Any]) -> str:
    return _canonical_json(scenario_canonical_fields(scenario))


def _module_membership(snapshot: Mapping[str, Any]) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {}
    for macro in snapshot.get("macros") or []:
        if not isinstance(macro, Mapping) or macro.get("kind") == "write":
            continue
        macro_id = macro.get("id")
        module_id = str(macro.get("moduleId") or "")
        if isinstance(macro_id, str) and module_id:
            result.setdefault(module_id, []).append(macro_id)
    return result


def _merge_items_by_id(current_items: list[Any], pack_items: list[Any], id_key: str) -> list[Any]:
    pack_by_id: dict[str, dict[str, Any]] = {}
    for item in pack_items:
        if isinstance(item, dict) and isinstance(item.get(id_key), str):
            pack_by_id[item[id_key]] = item
    seen: set[str] = set()
    output: list[Any] = []
    for item in current_items:
        if not isinstance(item, dict):
            continue
        item_id = item.get(id_key)
        if isinstance(item_id, str) and item_id in pack_by_id:
            output.append(copy.deepcopy(pack_by_id[item_id]))
            seen.add(item_id)
        else:
            output.append(copy.deepcopy(item))
            if isinstance(item_id, str):
                seen.add(item_id)
    for item in pack_items:
        if isinstance(item, dict) and isinstance(item.get(id_key), str) and item[id_key] not in seen:
            output.append(copy.deepcopy(item))
            seen.add(item[id_key])
    return output


def build_effective_snapshot(current: Mapping[str, Any], pack: Mapping[str, Any], mode: str) -> dict[str, Any]:
    if mode == "replace_all":
        return copy.deepcopy(dict(pack))
    current_lib = copy.deepcopy(dict(current.get("actionLibrary") or {}))
    pack_lib = copy.deepcopy(dict(pack.get("actionLibrary") or {}))
    merged_lib = dict(current_lib)
    for key in ("schema_version", "name", "description", "source", "totals", "taxonomy", "license_types", "source_sha256"):
        if key in pack_lib:
            merged_lib[key] = pack_lib[key]
    merged_lib["actions"] = _merge_items_by_id(list(current_lib.get("actions") or []), list(pack_lib.get("actions") or []), "action_id")
    return {
        "schemaVersion": str(pack.get("schemaVersion") or SCHEMA_VERSION),
        "origin": copy.deepcopy(dict(pack.get("origin") or {})),
        "actionLibrary": merged_lib,
        "modules": _merge_items_by_id(list(current.get("modules") or []), list(pack.get("modules") or []), "id"),
        "macros": _merge_items_by_id(list(current.get("macros") or []), list(pack.get("macros") or []), "id"),
        "scenarios": _merge_items_by_id(list(current.get("scenarios") or []), list(pack.get("scenarios") or []), "id"),
    }


def _classify_items(current_items: list[dict[str, Any]], pack_items: list[dict[str, Any]], id_key: str, current_canonical: Any, pack_canonical: Any, mode: str) -> list[dict[str, Any]]:
    current_by_id = {item[id_key]: item for item in current_items}
    pack_ids: set[str] = set()
    entries: list[dict[str, Any]] = []
    for item in pack_items:
        item_id = item[id_key]
        pack_ids.add(item_id)
        old = current_by_id.get(item_id)
        if old is None:
            change = "add"
        elif current_canonical(old) == pack_canonical(item):
            change = "same"
        else:
            change = "update"
        entries.append({"id": item_id, "item": item, "old": old, "change": change, "localOnly": False})
    for item in current_items:
        item_id = item[id_key]
        if item_id in pack_ids:
            continue
        entries.append({"id": item_id, "item": item, "old": item, "change": "remove" if mode == "replace_all" else "same", "localOnly": True})
    return entries


def _line_diff(old_script: str, new_script: str) -> tuple[int, int, list[dict[str, str]]]:
    old_lines = old_script.splitlines()
    new_lines = new_script.splitlines()
    matcher = difflib.SequenceMatcher(a=old_lines, b=new_lines, autojunk=False)
    lines: list[dict[str, str]] = []
    added = removed = 0
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        for text in old_lines[i1:i2]:
            lines.append({"type": "remove", "text": text})
            removed += 1
        for text in new_lines[j1:j2]:
            lines.append({"type": "add", "text": text})
            added += 1
    return added, removed, lines


def _overview_row(counts: dict[str, int]) -> dict[str, int]:
    return {"add": counts["add"], "update": counts["update"], "same": counts["same"], "remove": counts["remove"], "total": counts["add"] + counts["update"] + counts["same"]}


def compute_action_asset_diff(current_snapshot: Mapping[str, Any], pack_snapshot: Mapping[str, Any], mode: str) -> dict[str, Any]:
    if mode not in ("replace_all", "merge"):
        raise ActionAssetError(400, "INVALID_IMPORT_MODE", "mode 必须是 replace_all 或 merge")
    effective = build_effective_snapshot(current_snapshot, pack_snapshot, mode)
    current_modules_list = _snapshot_list(current_snapshot, "modules")
    pack_modules_list = _snapshot_list(pack_snapshot, "modules")
    effective_modules = {str(module["id"]): module for module in _snapshot_list(effective, "modules")}
    current_membership = _module_membership(current_snapshot)
    pack_membership = _module_membership(pack_snapshot)

    # actions
    action_counts = {"add": 0, "update": 0, "same": 0, "remove": 0}
    action_entries = _classify_items(_snapshot_actions(current_snapshot), _snapshot_actions(pack_snapshot), "action_id", _action_canonical, _action_canonical, mode)
    actions_diff: list[dict[str, Any]] = []
    for entry in action_entries:
        change = entry["change"]
        action_counts[change] += 1
        target = entry["old"] if entry["localOnly"] else entry["item"]
        name = str(target.get("action_name") or "")
        details: list[str] = []
        if entry["localOnly"]:
            summary = "本地保留（合并模式）" if change == "same" else "移除动作"
        elif change == "add":
            summary = "新增动作"
        elif change == "same":
            summary = "无变化"
        else:
            old = entry["old"] or {}
            new = entry["item"]
            changed_keys = sorted(key for key in set(old) | set(new) if old.get(key) != new.get(key))
            details = changed_keys
            summary = "许可标记更新" if changed_keys and set(changed_keys) <= LICENSE_FIELDS else "动作条目更新"
        actions_diff.append({"id": entry["id"], "name": name, "change": change, "summary": summary, "details": details})

    # macros
    macro_counts = {"add": 0, "update": 0, "same": 0, "remove": 0}
    current_macros = _snapshot_list(current_snapshot, "macros")
    pack_macros = _snapshot_list(pack_snapshot, "macros")
    macro_entries = _classify_items(current_macros, pack_macros, "id", _macro_canonical, _macro_canonical, mode)
    macros_diff: list[dict[str, Any]] = []
    for entry in macro_entries:
        change = entry["change"]
        macro_counts[change] += 1
        target = entry["old"] if entry["localOnly"] else entry["item"]
        fields = macro_canonical_fields(target)
        old_fields = macro_canonical_fields(entry["old"]) if entry["old"] is not None else None
        module_id = fields["moduleId"]
        module_name = ""
        if module_id:
            module_map = {str(module["id"]): module for module in current_modules_list} if change == "remove" else effective_modules
            module = module_map.get(module_id)
            module_name = str(module.get("name") or "") if module is not None else ""
        script_diff: dict[str, Any] | None = None
        if change == "add":
            summary = "新增宏"
            added, removed, lines = _line_diff("", fields["script"])
            script_diff = {"added": added, "removed": removed, "lines": lines[:1000]}
            if len(lines) > 1000:
                script_diff["truncated"] = True
        elif change == "remove":
            summary = "移除宏"
        elif entry["localOnly"]:
            summary = "本地保留（合并模式）"
        elif change == "same":
            summary = "无变化"
        else:
            changed_meta = [key for key in _MACRO_METADATA_KEYS if old_fields is not None and old_fields.get(key) != fields.get(key)]
            parts: list[str] = []
            if old_fields is not None and old_fields.get("script") != fields.get("script"):
                added, removed, lines = _line_diff(old_fields.get("script") or "", fields.get("script") or "")
                script_diff = {"added": added, "removed": removed, "lines": lines[:1000]}
                if len(lines) > 1000:
                    script_diff["truncated"] = True
                parts.append(f"脚本更新 +{added} / -{removed} 行")
            if changed_meta:
                parts.append("、".join(_MACRO_LABELS.get(key, key) for key in changed_meta) + "更新")
            summary = "；".join(parts) or "宏更新"
        item: dict[str, Any] = {
            "id": entry["id"], "title": fields["title"], "change": change, "kind": fields["kind"],
            "batch": fields["batch"], "moduleId": module_id, "moduleName": module_name,
            "calibrated": fields["calibrated"], "review": fields["review"], "summary": summary,
        }
        if script_diff is not None:
            item["scriptDiff"] = script_diff
        macros_diff.append(item)

    # modules
    module_counts = {"add": 0, "update": 0, "same": 0, "remove": 0}
    def _current_module_canonical(module: Mapping[str, Any]) -> str:
        return _canonical_json({**module_canonical_fields(module), "macroIds": current_membership.get(str(module.get("id")), [])})
    def _pack_module_canonical(module: Mapping[str, Any]) -> str:
        return _canonical_json({**module_canonical_fields(module), "macroIds": pack_membership.get(str(module.get("id")), [])})
    module_entries = _classify_items(current_modules_list, pack_modules_list, "id", _current_module_canonical, _pack_module_canonical, mode)
    modules_diff: list[dict[str, Any]] = []
    for entry in module_entries:
        change = entry["change"]
        module_counts[change] += 1
        target = entry["old"] if entry["localOnly"] else entry["item"]
        old_fields = module_canonical_fields(entry["old"]) if entry["old"] is not None else None
        new_fields = module_canonical_fields(entry["item"])
        old_ids = current_membership.get(entry["id"], [])
        new_ids = pack_membership.get(entry["id"], [])
        if entry["localOnly"]:
            summary = "本地保留（合并模式）" if change == "same" else "移除模块"
            macro_count = len(old_ids)
        elif change == "add":
            summary = "新增模块"
            macro_count = len(new_ids)
        elif change == "same":
            summary = "无变化"
            macro_count = len(new_ids)
        else:
            parts = []
            changed_meta = [key for key in ("name", "description", "color", "order") if old_fields is not None and old_fields.get(key) != new_fields.get(key)]
            if changed_meta:
                parts.append("、".join(_MODULE_LABELS[key] for key in changed_meta) + "更新")
            if old_ids != new_ids:
                added = len([item for item in new_ids if item not in old_ids])
                removed = len([item for item in old_ids if item not in new_ids])
                if added or removed:
                    parts.append(f"宏归属更新（+{added} / -{removed}）")
                else:
                    parts.append("宏归属顺序更新")
            summary = "；".join(parts) or "模块更新"
            macro_count = len(new_ids)
        modules_diff.append({"id": entry["id"], "name": str(target.get("name") or ""), "change": change, "summary": summary, "macroCount": macro_count})

    # scenarios
    scenario_counts = {"add": 0, "update": 0, "same": 0, "remove": 0}
    scenario_entries = _classify_items(_snapshot_list(current_snapshot, "scenarios"), _snapshot_list(pack_snapshot, "scenarios"), "id", _scenario_canonical, _scenario_canonical, mode)
    scenarios_diff: list[dict[str, Any]] = []
    for entry in scenario_entries:
        change = entry["change"]
        scenario_counts[change] += 1
        target = entry["old"] if entry["localOnly"] else entry["item"]
        old_fields = scenario_canonical_fields(entry["old"]) if entry["old"] is not None else None
        new_fields = scenario_canonical_fields(entry["item"])
        if entry["localOnly"]:
            summary = "本地保留（合并模式）" if change == "same" else "移除场景"
        elif change == "add":
            summary = "新增场景"
        elif change == "same":
            summary = "无变化"
        else:
            parts = []
            if old_fields is not None and old_fields.get("macroIds") != new_fields.get("macroIds"):
                parts.append(f"场景宏集合更新（{len(new_fields['macroIds'])} 个宏）")
            if old_fields is not None and any(old_fields.get(key) != new_fields.get(key) for key in _SCENARIO_INFO_KEYS):
                parts.append("基础信息更新")
            summary = "；".join(parts) or "场景更新"
        scenarios_diff.append({"id": entry["id"], "title": str(target.get("title") or ""), "change": change, "summary": summary})

    removed: list[dict[str, str]] = []
    if mode == "replace_all":
        for entry in module_entries:
            if entry["change"] == "remove":
                count = len(current_membership.get(entry["id"], []))
                removed.append({"assetType": "module", "id": entry["id"], "name": str(entry["old"].get("name") or ""), "detail": f"包含 {count} 个宏" if count else "无宏引用"})
        for entry in macro_entries:
            if entry["change"] == "remove":
                removed.append({"assetType": "macro", "id": entry["id"], "name": str(entry["old"].get("title") or ""), "detail": "仅存在于本地版本的宏"})
        for entry in action_entries:
            if entry["change"] == "remove":
                removed.append({"assetType": "action", "id": entry["id"], "name": str(entry["old"].get("action_name") or ""), "detail": "仅存在于本地版本的动作条目"})
        for entry in scenario_entries:
            if entry["change"] == "remove":
                removed.append({"assetType": "scenario", "id": entry["id"], "name": str(entry["old"].get("title") or ""), "detail": "仅存在于本地版本的场景宏集合"})
    remove_count = len(removed)
    return {
        "overview": {
            "actions": _overview_row(action_counts), "macros": _overview_row(macro_counts),
            "modules": _overview_row(module_counts), "scenarios": _overview_row(scenario_counts),
        },
        "diff": {"actions": actions_diff, "macros": macros_diff, "modules": modules_diff, "scenarios": scenarios_diff},
        "removed": removed,
        "confirmation": {"requiresRemovalConfirmation": remove_count > 0, "removeCount": remove_count},
        "resultingSnapshot": effective,
    }


# ---------------------------------------------------------------------------
# service
# ---------------------------------------------------------------------------

FORMAT_INFO: dict[str, Any] = {
    "schemaVersion": SCHEMA_VERSION,
    "kind": PACK_KIND,
    "files": [
        {"key": "manifest", "file": "manifest.json", "required": True, "description": "数据包元信息：schemaVersion=1.0、kind、packId、name、version、macroFormat=script、defaultImportMode=replace_all|merge、restoreScope、counts、files、checksums（SHA-256）、desensitized=true。"},
        {"key": "modules", "file": "modules.json", "required": True, "description": "功能模块列表：id（^[a-z][a-z0-9_]{1,39}$）、name、order、description、color（blue/teal/purple/orange/green/pink）。"},
        {"key": "actionLibrary", "file": "action-library.json", "required": True, "description": "标准动作字典 schema 1.0，沿用现有标准动作库校验（action_id/action_key 唯一，taxonomy、license 字段一致等）。"},
        {"key": "macros", "file": "macros.json", "required": True, "description": "只读与写入宏完整脚本（macroMode=script）。只读宏需 moduleId 且只能只读操作；写入宏 batch=write、kind=write、readOnly=false、requiresIsolation=true、requiresConfirm=true 且不带 moduleId。"},
        {"key": "scenarios", "file": "scenarios.json", "required": True, "description": "场景宏集合与展示元数据：id、version、title、tag、profiles、description、highlights、recommendedUsers、defaultIntensity、macroIds、requiresWrite。"},
    ],
    "limits": {
        "maxActions": MAX_STANDARD_ACTIONS, "maxMacros": MAX_MACROS, "maxModules": MAX_MODULES, "maxScenarios": MAX_SCENARIOS,
        "uploadMaxBytes": MAX_UPLOAD_BYTES, "maxFileBytes": MAX_PACK_FILE_BYTES, "maxUncompressedBytes": MAX_UNCOMPRESSED_BYTES,
    },
    "sections": {
        "layout": "单个 .zip；根目录可直接放 5 个 JSON，也可带一层包名目录，不允许更深层级、路径穿越、绝对路径、符号链接或重复路径。",
        "manifest": {
            "required": ["schemaVersion", "kind", "packId", "name", "version", "macroFormat", "defaultImportMode", "restoreScope", "counts", "files", "checksums", "desensitized"],
            "restoreScope": list(REQUIRED_PACK_KEYS),
            "notes": "checksums 为各数据文件原始字节的 SHA-256；counts 必须与实际条目数一致；desensitized 必须为 true。",
        },
        "macros": {
            "read": ["id", "actionId", "moduleId", "title", "description", "batch", "kind=read", "readOnly=true", "method", "calibrated", "review", "script", "actionType?", "route?"],
            "write": ["id", "actionId", "title", "description", "batch=write", "kind=write", "readOnly=false", "method", "actionType?", "requiresIsolation=true", "requiresConfirm=true", "script"],
            "notes": "script 必填且通过 JavaScript 语法解析；只读脚本通过只读护栏（不写 DOM、不调用宿主/网络 API、不点击写按钮）；写入脚本仅允许本机 /write-lab（占位符 __WRITE_LAB_URL__ 或 http(s)://127.0.0.1|localhost/write-lab）与回读。",
        },
        "scenarios": {"notes": "requiresWrite=true 的场景只能引用写入宏；只读场景只能引用只读宏；macroIds 必须存在且不重复。"},
        "importModes": {
            "replace_all": "按包完全还原：动作库、模块、宏、场景恢复为包内状态，包外本地项被移除（需确认移除）。",
            "merge": "合并更新：同 ID 由包覆盖，本地新增项保留，remove 固定为 0。",
        },
        "warnings": ["MACRO_REVIEW 待复核宏不阻断", "DICTIONARY_ONLY 动作字典无绑定宏不阻断", "MACRO_ONLY 宏找不到动作条目不阻断", "replace_all 下的 LOCAL_ITEMS_REMOVED 在 preview 列出"],
        "notImported": "账号、登录、目标地址、LLM 配置与 Key、runtime.local.json、策略、预设、模板、日志与审计不会被导入或覆盖。",
    },
    "sampleArchive": {"filename": "example-action-pack-v1.zip", "url": "/api/action-assets/sample"},
}


def _module_name_value(value: Any) -> str:
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > 60:
        raise ActionAssetError(400, "INVALID_MODULE", "模块名称必须是 1–60 个字符的字符串")
    return value.strip()


def _module_description_value(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str) or len(value) > 500:
        raise ActionAssetError(400, "INVALID_MODULE", "模块说明必须是不超过 500 字符的字符串")
    return value.strip()


def _module_color_value(value: Any) -> str:
    if value in (None, ""):
        return "blue"
    if not isinstance(value, str) or value not in MODULE_COLORS:
        raise ActionAssetError(400, "INVALID_MODULE", "模块颜色必须是 " + " / ".join(MODULE_COLORS))
    return value


class ActionAssetsService:
    def __init__(self, store: Store, settings: Any, *, node_executable: str | None = None) -> None:
        self.store = store
        self.settings = settings
        self._lock = threading.RLock()
        self.upload_ttl_seconds = UPLOAD_TTL_SECONDS
        self._uploads: dict[str, dict[str, Any]] = {}
        self._syntax = JsSyntaxChecker(node_executable)
        self._runtime: ActionAssetRuntime | None = None
        self._current_version: dict[str, Any] = {}
        self._ensure_builtin()
        self._reload_runtime()

    @property
    def runtime(self) -> ActionAssetRuntime:
        runtime = self._runtime
        if runtime is not None:
            return runtime
        with self._lock:
            self._ensure_builtin()
            self._reload_runtime()
            if self._runtime is None:
                raise ActionAssetError(500, "NO_ACTIVE_VERSION", "当前没有活动版本")
            return self._runtime

    @property
    def current_version(self) -> dict[str, Any]:
        return dict(self._current_version)

    # -- persistence helpers --------------------------------------------------
    @staticmethod
    def _active_version_id(conn: Any) -> str | None:
        row = conn.execute("SELECT value FROM app_settings WHERE key = 'action_asset_active'").fetchone()
        value = row["value"] if row is not None else ""
        return str(value) if value else None

    def _active_row(self, conn: Any) -> Any:
        active_id = self._active_version_id(conn)
        if active_id:
            row = conn.execute("SELECT * FROM action_asset_versions WHERE id = ?", (active_id,)).fetchone()
            if row is not None:
                return row
        return conn.execute("SELECT * FROM action_asset_versions WHERE kind = 'builtin' ORDER BY created_at ASC, rowid ASC LIMIT 1").fetchone()

    def _next_version_id(self, conn: Any) -> str:
        prefix = "v" + datetime.now().strftime("%Y.%m.%d") + "-"
        rows = conn.execute("SELECT id FROM action_asset_versions WHERE id LIKE ?", (prefix + "%",)).fetchall()
        max_seq = 0
        for row in rows:
            suffix = str(row["id"])[len(prefix):]
            if suffix.isdigit():
                max_seq = max(max_seq, int(suffix))
        return f"{prefix}{max_seq + 1:03d}"

    def _insert_version(self, conn: Any, version_id: str, *, label: str, kind: str, created_at: str, pack_id: str, pack_name: str, pack_version: str, mode: str, description: str, undo_target_version_id: str | None, snapshot: Mapping[str, Any], counts: Mapping[str, Any]) -> None:
        conn.execute(
            "INSERT INTO action_asset_versions(id, label, kind, created_at, pack_id, pack_name, pack_version, mode, description, undo_target_version_id, snapshot_json, counts_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                version_id, label[:160], kind, created_at, pack_id, pack_name, pack_version, mode, description[:500], undo_target_version_id,
                json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")),
                json.dumps(dict(counts), ensure_ascii=False, separators=(",", ":")),
            ),
        )

    @staticmethod
    def _current_from_row(row: Any) -> dict[str, Any]:
        return {
            "id": row["id"], "label": row["label"], "kind": row["kind"], "createdAt": row["created_at"],
            "packId": row["pack_id"] or "", "packName": row["pack_name"] or "", "packVersion": row["pack_version"] or "",
            "mode": row["mode"] or "", "description": row["description"] or "",
            "undoTargetVersionId": row["undo_target_version_id"],
            "counts": json.loads(row["counts_json"]),
        }

    def _version_public(self, row: Any, active_id: str, undo_target_id: str | None) -> dict[str, Any]:
        return {
            **self._current_from_row(row),
            "isCurrent": row["id"] == active_id,
            "isUndoTarget": bool(undo_target_id) and row["id"] == undo_target_id,
        }

    def _ensure_builtin(self) -> None:
        with self._lock:
            with self.store._connect() as conn:
                active_id = self._active_version_id(conn)
                if active_id and conn.execute("SELECT 1 FROM action_asset_versions WHERE id = ?", (active_id,)).fetchone() is not None:
                    return
                builtin = conn.execute("SELECT id FROM action_asset_versions WHERE kind = 'builtin' ORDER BY created_at ASC, rowid ASC LIMIT 1").fetchone()
                if builtin is not None:
                    conn.execute(
                        "INSERT INTO app_settings(key, value) VALUES ('action_asset_active', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (builtin["id"],),
                    )
                    conn.commit()
                    return
                library = self.store.active_standard_library()
                snapshot = build_builtin_snapshot(library)
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    created_at = now_iso()
                    version_id = self._next_version_id(conn)
                    self._insert_version(
                        conn, version_id, label="内置初始版本", kind="builtin", created_at=created_at,
                        pack_id="builtin", pack_name="内置动作资产", pack_version="1.0.0", mode="builtin",
                        description="内置宏、模块、场景与现有标准动作快照", undo_target_version_id=None,
                        snapshot=snapshot, counts=snapshot_counts(snapshot),
                    )
                    conn.execute(
                        "INSERT INTO app_settings(key, value) VALUES ('action_asset_active', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (version_id,),
                    )
                    conn.commit()
                except Exception:
                    conn.rollback()
                    raise

    def _reload_runtime(self) -> None:
        with self._lock:
            with self.store._connect() as conn:
                row = self._active_row(conn)
            if row is None:
                snapshot = build_builtin_snapshot(None)
                current = {
                    "id": "", "label": "内置初始版本", "kind": "builtin", "createdAt": now_iso(),
                    "packId": "", "packName": "", "packVersion": "", "mode": "builtin", "description": "",
                    "undoTargetVersionId": None, "counts": snapshot_counts(snapshot),
                }
                self._runtime = ActionAssetRuntime(snapshot, current)
                self._current_version = current
                return
            snapshot = json.loads(row["snapshot_json"])
            current = self._current_from_row(row)
            self._runtime = ActionAssetRuntime(snapshot, current)
            self._current_version = current

    def _persist_current_snapshot(self, snapshot: Mapping[str, Any]) -> None:
        payload = json.dumps(snapshot, ensure_ascii=False, separators=(",", ":"))
        counts_json = json.dumps(snapshot_counts(snapshot), ensure_ascii=False, separators=(",", ":"))
        with self.store._connect() as conn:
            try:
                conn.execute("BEGIN IMMEDIATE")
                active_id = self._active_version_id(conn)
                if not active_id:
                    raise ActionAssetError(500, "NO_ACTIVE_VERSION", "当前没有活动版本")
                cursor = conn.execute(
                    "UPDATE action_asset_versions SET snapshot_json = ?, counts_json = ? WHERE id = ? AND EXISTS (SELECT 1 FROM app_settings WHERE key = 'action_asset_active' AND value = ?)",
                    (payload, counts_json, active_id, active_id),
                )
                if cursor.rowcount != 1:
                    raise RuntimeError("活动版本快照更新失败")
                conn.commit()
            except Exception:
                conn.rollback()
                raise
        self._reload_runtime()

    def _sync_standard_library(self, snapshot: Mapping[str, Any]) -> None:
        library = copy.deepcopy(dict(snapshot.get("actionLibrary") or {}))
        actions = library.get("actions")
        if not isinstance(actions, list) or not actions:
            return
        sha = str(library.get("source_sha256") or "")
        if not re.fullmatch(r"[0-9a-fA-F]{64}", sha):
            sha = hashlib.sha256(json.dumps(actions, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
        library["source_sha256"] = sha.lower()
        if not library.get("name"):
            library["name"] = "动作资产库"
        try:
            self.store.import_standard_library(library)
        except Exception:
            LOGGER.warning("failed to sync legacy standard action table after action asset change", exc_info=True)

    def _running_tasks(self) -> list[dict[str, Any]]:
        try:
            return self.store.active_runtime_tasks()
        except Exception:
            LOGGER.warning("failed to list active runtime tasks", exc_info=True)
            return []

    def _tasks_running(self) -> bool:
        return bool(self._running_tasks())

    # -- public representation helpers ---------------------------------------
    def _module_public(self, runtime: ActionAssetRuntime, module: Mapping[str, Any]) -> dict[str, Any]:
        module_id = str(module["id"])
        ids = [macro["id"] for macro in runtime.readonly_macros if macro["moduleId"] == module_id]
        calibrated = sum(1 for macro in runtime.readonly_macros if macro["moduleId"] == module_id and macro["calibrated"])
        review = sum(1 for macro in runtime.readonly_macros if macro["moduleId"] == module_id and macro["review"])
        return {
            "id": module_id, "name": str(module["name"]), "order": int(module["order"]),
            "description": str(module["description"]), "color": str(module["color"]),
            "macroIds": ids, "calibratedCount": calibrated, "reviewCount": review,
        }

    def _macro_public(self, runtime: ActionAssetRuntime, macro: Mapping[str, Any]) -> dict[str, Any]:
        kind = str(macro.get("kind") or "read")
        module_id = str(macro.get("moduleId") or "") if kind == "read" else ""
        module = runtime.module_by_id.get(module_id) if module_id else None
        script = str(macro.get("script") or "")
        return {
            "id": macro["id"], "actionId": macro["actionId"], "moduleId": module_id,
            "moduleName": str(module["name"]) if module is not None else "",
            "title": macro["title"], "description": macro["description"], "batch": macro["batch"],
            "kind": kind, "readOnly": kind == "read", "method": macro["method"],
            "calibrated": bool(macro["calibrated"]), "review": bool(macro["review"]),
            "moduleReview": bool(macro["review"]) if kind == "read" else False,
            "actionType": macro["actionType"], "route": macro["route"],
            "requiresIsolation": bool(macro["requiresIsolation"]), "requiresConfirm": bool(macro["requiresConfirm"]),
            "scriptLines": len(script.splitlines()) if script else 0,
            "actionBound": macro["actionId"] in runtime.action_by_id,
            **runtime.license_fields(macro["actionId"]),
            "sourceVersion": runtime.version_id,
        }

    def _scenario_public(self, runtime: ActionAssetRuntime, spec: Mapping[str, Any]) -> dict[str, Any]:
        public = runtime.public_scenario(spec)
        return {
            "id": public["id"], "version": public["version"], "title": public["title"], "tag": public["tag"],
            "profiles": public["profiles"], "description": public["description"], "highlights": public["highlights"],
            "recommendedUsers": public["recommendedUsers"], "defaultIntensity": public["defaultIntensity"],
            "macroIds": public["macroIds"], "macroCount": public["macroCount"],
            "requiresWrite": public["requiresWrite"], "ready": public["ready"],
        }

    @staticmethod
    def _dictionary_summary(runtime: ActionAssetRuntime) -> dict[str, int]:
        action_ids = set(runtime.action_by_id)
        bound = sum(1 for macro in runtime.macros if macro["actionId"] in action_ids)
        macro_only = sum(1 for macro in runtime.macros if macro["actionId"] not in action_ids)
        bound_actions = {macro["actionId"] for macro in runtime.macros if macro["actionId"] in action_ids}
        only_dictionary = sum(1 for action_id in action_ids if action_id not in bound_actions)
        return {"total": len(action_ids), "bound": bound, "onlyDictionary": only_dictionary, "macroOnly": macro_only}

    # -- read APIs ------------------------------------------------------------
    def _versions_locked(self) -> dict[str, Any]:
        with self.store._connect() as conn:
            rows = conn.execute("SELECT * FROM action_asset_versions ORDER BY created_at DESC, rowid DESC").fetchall()
            active_id = self._active_version_id(conn) or ""
            active_row = self._active_row(conn)
            undo_target = active_row["undo_target_version_id"] if active_row is not None else None
        versions = [self._version_public(row, active_id, undo_target) for row in rows]
        return {"currentVersionId": active_id, "versions": versions}

    def versions(self) -> dict[str, Any]:
        with self._lock:
            return self._versions_locked()

    def overview(self) -> dict[str, Any]:
        with self._lock:
            runtime = self.runtime
            current = dict(self._current_version)
            versions = self._versions_locked()
            modules = [self._module_public(runtime, module) for module in runtime.modules]
            macros = [self._macro_public(runtime, macro) for macro in runtime.macros]
            scenarios = [self._scenario_public(runtime, spec) for spec in runtime.scenarios]
            dictionary_summary = self._dictionary_summary(runtime)
            running_tasks = self._running_tasks()
        return {
            "currentVersion": current, "modules": modules, "macros": macros,
            "dictionarySummary": dictionary_summary, "scenarios": scenarios, "versions": versions["versions"],
            "limits": {"maxActions": MAX_STANDARD_ACTIONS, "maxMacros": MAX_MACROS, "uploadMaxBytes": MAX_UPLOAD_BYTES},
            "runningTasks": {"active": bool(running_tasks), "count": len(running_tasks), "tasks": running_tasks},
            "runningTasksActive": bool(running_tasks),
        }

    def macro_detail(self, macro_id: str) -> dict[str, Any]:
        with self._lock:
            runtime = self.runtime
        macro = runtime.all_macro_by_id.get(macro_id)
        if macro is None:
            raise ActionAssetError(404, "MACRO_NOT_FOUND", "未找到该宏：" + str(macro_id)[:80])
        action = runtime.action_by_id.get(macro["actionId"])
        action_public = None if action is None else {
            "actionId": action.get("action_id"), "actionName": action.get("action_name"),
            "method": action.get("method"), "nature": action.get("nature"), "actionType": action.get("action_type"),
        }
        macro_public = {**self._macro_public(runtime, macro), "script": macro["script"]}
        return {"macro": macro_public, "action": action_public}

    def dictionary(self, query: Mapping[str, Any]) -> dict[str, Any]:
        q = str(query.get("q") or "").strip().lower()
        nature = str(query.get("nature") or "").strip()
        action_type = str(query.get("actionType") or "").strip()
        module = str(query.get("module") or "").strip()
        binding = str(query.get("binding") or "all").strip() or "all"
        if binding not in {"all", "bound", "only", "macroOnly"}:
            raise ActionAssetError(400, "INVALID_DICTIONARY_QUERY", "binding 必须是 all / bound / only / macroOnly")
        try:
            raw_limit = query.get("limit")
            raw_offset = query.get("offset")
            limit = 50 if raw_limit in (None, "") else int(raw_limit)
            offset = 0 if raw_offset in (None, "") else int(raw_offset)
        except (TypeError, ValueError) as error:
            raise ActionAssetError(400, "INVALID_PAGINATION", "limit 和 offset 必须是整数") from error
        if limit < 1 or limit > 200 or offset < 0:
            raise ActionAssetError(400, "INVALID_PAGINATION", "limit 必须为 1–200，offset 必须为非负整数")
        with self._lock:
            runtime = self.runtime
        actions = list(runtime.actions)
        macros_by_action: dict[str, list[dict[str, Any]]] = {}
        for macro in runtime.macros:
            macros_by_action.setdefault(macro["actionId"], []).append(macro)
        def macro_brief(macro: Mapping[str, Any]) -> dict[str, Any]:
            return {
                "id": macro["id"], "title": macro["title"], "kind": macro["kind"], "batch": macro["batch"],
                "moduleId": macro["moduleId"], "calibrated": bool(macro["calibrated"]), "review": bool(macro["review"]),
            }
        sorted_actions = sorted(
            actions,
            key=lambda action: (-(action.get("usage_count") if _is_int(action.get("usage_count")) else 0), str(action.get("action_id") or "")),
        )
        action_rows: list[dict[str, Any]] = []
        for action in sorted_actions:
            action_id = str(action.get("action_id") or "")
            macro_list = macros_by_action.get(action_id) or []
            preferred = next((macro for macro in macro_list if macro["kind"] == "read"), macro_list[0] if macro_list else None)
            action_rows.append({
                "actionId": action_id, "actionName": str(action.get("action_name") or ""),
                "method": str(action.get("method") or ""), "actionKey": str(action.get("action_key") or ""),
                "nature": str(action.get("nature") or ""), "actionType": str(action.get("action_type") or ""),
                "actionTypeCode": str(action.get("action_type_code") or ""), "dataImpact": str(action.get("data_impact") or ""),
                "businessModule": str(action.get("business_module") or ""),
                "businessModules": list(action.get("business_modules") or []) if isinstance(action.get("business_modules"), list) else [],
                "controller": str(action.get("controller") or ""),
                "licenseTags": list(action.get("license_tags") or []) if isinstance(action.get("license_tags"), list) else [],
                "licenseTagStatus": str(action.get("license_tag_status") or ""),
                "bound": bool(macro_list), "macro": macro_brief(preferred) if preferred is not None else None,
                "_bound": bool(macro_list), "_macroOnly": False,
            })
        macro_only_rows: list[dict[str, Any]] = []
        for macro in runtime.macros:
            if macro["actionId"] in runtime.action_by_id:
                continue
            macro_only_rows.append({
                "actionId": macro["actionId"] or macro["id"], "actionName": "", "method": macro["method"], "actionKey": "",
                "nature": "", "actionType": "", "actionTypeCode": "", "dataImpact": "", "businessModule": "", "businessModules": [],
                "controller": "", "licenseTags": [], "licenseTagStatus": "", "bound": False, "macro": macro_brief(macro),
                "_bound": False, "_macroOnly": True,
            })
        nature_counts: Counter[str] = Counter()
        type_counts: Counter[str] = Counter()
        type_label: dict[str, str] = {}
        module_facet: Counter[str] = Counter()
        bound_actions = 0
        for row in action_rows:
            if row["nature"]:
                nature_counts[row["nature"]] += 1
            type_value = row["actionType"] or row["actionTypeCode"]
            if type_value:
                type_counts[type_value] += 1
                type_label.setdefault(type_value, row["actionTypeCode"])
            if row["businessModule"]:
                module_facet[row["businessModule"]] += 1
            if row["_bound"]:
                bound_actions += 1
        only_count = len(action_rows) - bound_actions
        summary = {
            "total": len(action_rows),
            "bound": sum(1 for macro in runtime.macros if macro["actionId"] in runtime.action_by_id),
            "onlyDictionary": only_count, "macroOnly": len(macro_only_rows),
        }
        facets = {
            "natures": [{"value": value, "count": count} for value, count in sorted(nature_counts.items(), key=lambda pair: (-pair[1], pair[0]))],
            "types": [{"value": value, "label": type_label.get(value, ""), "count": count} for value, count in sorted(type_counts.items(), key=lambda pair: (-pair[1], pair[0]))],
            "modules": [{"value": value, "count": count} for value, count in sorted(module_facet.items(), key=lambda pair: (-pair[1], pair[0]))],
            "bindings": [
                {"value": "bound", "count": bound_actions}, {"value": "only", "count": only_count},
                {"value": "macroOnly", "count": len(macro_only_rows)},
            ],
        }
        def matches(row: Mapping[str, Any]) -> bool:
            if nature and row["nature"] != nature:
                return False
            if action_type and row["actionType"] != action_type and row["actionTypeCode"] != action_type:
                return False
            if module and row["businessModule"] != module:
                return False
            if q:
                rows_macro = row.get("macro") or {}
                haystack = " ".join([
                    str(row["actionId"]), str(row["actionName"]), str(row["method"]), str(row["controller"]),
                    str(rows_macro.get("id") or ""), str(rows_macro.get("title") or ""),
                ]).lower()
                if q not in haystack:
                    return False
            return True
        if binding == "macroOnly":
            candidates = macro_only_rows
        elif binding == "all":
            candidates = action_rows
        elif binding == "bound":
            candidates = [row for row in action_rows if row["_bound"]]
        else:
            candidates = [row for row in action_rows if not row["_bound"]]
        filtered = [row for row in candidates if matches(row)]
        total = len(filtered)
        page = filtered[offset:offset + limit]
        items = [{key: value for key, value in row.items() if not key.startswith("_")} for row in page]
        return {"items": items, "total": total, "limit": limit, "offset": offset, "summary": summary, "facets": facets}

    # -- uploads / preview / apply / restore ----------------------------------
    def _cleanup_uploads_locked(self, now_value: float | None = None) -> None:
        current_time = time.time() if now_value is None else now_value
        for upload_id in [key for key, record in self._uploads.items() if record["expiresAt"] <= current_time]:
            self._uploads.pop(upload_id, None)
        if len(self._uploads) > MAX_PENDING_UPLOADS:
            ordered = sorted(self._uploads.items(), key=lambda pair: pair[1]["createdAt"])
            for upload_id, _record in ordered[: len(self._uploads) - MAX_PENDING_UPLOADS]:
                self._uploads.pop(upload_id, None)

    def _get_upload_locked(self, upload_id: str, now_value: float | None = None) -> dict[str, Any]:
        self._cleanup_uploads_locked(now_value)
        record = self._uploads.get(upload_id)
        if record is None:
            raise ActionAssetError(404, "UPLOAD_EXPIRED", "上传记录不存在或已过期，请重新上传数据包")
        return record

    def validate_upload(self, data: bytes, filename: str = "", *, now_value: float | None = None) -> dict[str, Any]:
        result = validate_action_pack_bytes(data, filename, syntax_checker=self._syntax)
        created = time.time() if now_value is None else now_value
        upload_id = "up-" + secrets.token_hex(12)
        record = {
            "uploadId": upload_id, "createdAt": created, "expiresAt": created + self.upload_ttl_seconds,
            "filename": _sanitize_filename(filename), "sizeBytes": len(data), "sha256": _sha256_hex(bytes(data or b"")),
            "valid": bool(result["valid"]), "pack": result.get("pack"), "errors": result.get("errors") or [],
            "warnings": result.get("warnings") or [], "checks": result.get("checks") or [],
            "parsed": result.get("parsed"),
        }
        with self._lock:
            self._cleanup_uploads_locked(created)
            self._uploads[upload_id] = record
        return {
            "uploadId": upload_id, "valid": record["valid"], "pack": record["pack"],
            "errors": record["errors"], "warnings": record["warnings"], "checks": record["checks"],
        }

    def preview(self, upload_id: str, mode: str | None = None, *, now_value: float | None = None) -> dict[str, Any]:
        mode_value = (mode or "replace_all").strip() or "replace_all"
        if mode_value not in ("replace_all", "merge"):
            raise ActionAssetError(400, "INVALID_IMPORT_MODE", "mode 必须是 replace_all 或 merge")
        with self._lock:
            upload = self._get_upload_locked(upload_id, now_value)
            if not upload["valid"] or not upload.get("parsed"):
                raise ActionAssetError(422, "VALIDATION_BLOCKED", "数据包校验未通过，请修复阻断项后重新上传")
            runtime = self.runtime
            diff = compute_action_asset_diff(runtime.snapshot, upload["parsed"]["snapshot"], mode_value)
            warnings = list(upload["warnings"])
            remove_count = int(diff["confirmation"]["removeCount"])
            if mode_value == "replace_all" and remove_count > 0:
                warnings.append(_issue("LOCAL_ITEMS_REMOVED", "当前活动版本", "版本", f"按包完全还原将移除 {remove_count} 个本地条目（包外本地项）", "确认后勾选移除确认；如需保留本地项请改用 merge 模式"))
            return {
                "uploadId": upload_id, "mode": mode_value, "pack": upload["pack"],
                "overview": diff["overview"], "diff": diff["diff"], "removed": diff["removed"],
                "warnings": warnings, "canApply": True, "confirmation": diff["confirmation"],
            }

    def apply(self, upload_id: str, payload: Any, *, now_value: float | None = None) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ActionAssetError(400, "INVALID_IMPORT_APPLY", "请求体必须是 JSON 对象")
        mode_value = str(payload.get("mode") or "replace_all")
        if mode_value not in ("replace_all", "merge"):
            raise ActionAssetError(400, "INVALID_IMPORT_MODE", "mode 必须是 replace_all 或 merge")
        confirmed = payload.get("confirmedDesensitized") is True
        confirm_removals = payload.get("confirmRemovals") is True
        with self._lock:
            upload = self._get_upload_locked(upload_id, now_value)
            if not upload["valid"] or not upload.get("parsed"):
                raise ActionAssetError(422, "VALIDATION_BLOCKED", "数据包校验未通过，请修复阻断项后重新上传")
            if not confirmed:
                raise ActionAssetError(422, "DESENSITIZATION_CONFIRMATION_REQUIRED", "请先确认数据包已完成脱敏（confirmedDesensitized=true）")
            runtime = self.runtime
            diff = compute_action_asset_diff(runtime.snapshot, upload["parsed"]["snapshot"], mode_value)
            remove_count = int(diff["confirmation"]["removeCount"])
            if remove_count > 0 and not confirm_removals:
                raise ActionAssetError(422, "REMOVAL_CONFIRMATION_REQUIRED", f"按包完全还原将移除 {remove_count} 个本地条目，请确认移除（confirmRemovals=true）")
            if self._tasks_running():
                raise ActionAssetError(409, "RUNNING_TASKS_ACTIVE", "存在运行中的任务，请先停止当前任务后再导入数据包")
            pack = upload["pack"] or {}
            pack_snapshot = upload["parsed"]["snapshot"]
            try:
                with self.store._connect() as conn:
                    try:
                        conn.execute("BEGIN IMMEDIATE")
                        active_row = self._active_row(conn)
                        active_id = str(active_row["id"]) if active_row is not None else ""
                        active_snapshot = json.loads(active_row["snapshot_json"]) if active_row is not None else {}
                        final_diff = compute_action_asset_diff(active_snapshot, pack_snapshot, mode_value)
                        final_snapshot = final_diff["resultingSnapshot"]
                        created_at = now_iso()
                        version_id = self._next_version_id(conn)
                        counts = snapshot_counts(final_snapshot)
                        label = (f"{pack.get('name') or '动作资产'} v{pack.get('version') or ''}").strip()
                        self._insert_version(
                            conn, version_id, label=label, kind="import", created_at=created_at,
                            pack_id=str(pack.get("packId") or ""), pack_name=str(pack.get("name") or ""),
                            pack_version=str(pack.get("version") or ""), mode=mode_value,
                            description=str(pack.get("description") or ""), undo_target_version_id=active_id or None,
                            snapshot=final_snapshot, counts=counts,
                        )
                        conn.execute(
                            "INSERT INTO app_settings(key, value) VALUES ('action_asset_active', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                            (version_id,),
                        )
                        verify = self._active_row(conn)
                        if verify is None or verify["id"] != version_id:
                            raise RuntimeError("active 指针切换校验失败")
                        conn.commit()
                    except Exception:
                        conn.rollback()
                        raise
            except ActionAssetError:
                raise
            except Exception as error:
                LOGGER.exception("action asset import apply failed")
                raise ActionAssetError(500, "IMPORT_FAILED", "导入失败，原版本保持不变：" + str(error)[:200]) from error
            self._uploads.pop(upload_id, None)
            self._reload_runtime()
            self._sync_standard_library(final_snapshot)
            current = dict(self._current_version)
            return {
                "version": current, "undoTargetVersionId": current.get("undoTargetVersionId"),
                "counts": current.get("counts"), "mode": mode_value, "importedAt": created_at, "message": "导入完成",
            }

    def restore(self, version_id: str, payload: Any = None) -> dict[str, Any]:
        del payload
        with self._lock:
            with self.store._connect() as conn:
                target = conn.execute("SELECT * FROM action_asset_versions WHERE id = ?", (version_id,)).fetchone()
                if target is None:
                    raise ActionAssetError(404, "VERSION_NOT_FOUND", "未找到该版本：" + str(version_id)[:80])
                active_id = self._active_version_id(conn)
                if active_id == version_id:
                    raise ActionAssetError(409, "VERSION_ALREADY_CURRENT", "该版本已是当前版本")
                if self._tasks_running():
                    raise ActionAssetError(409, "RUNNING_TASKS_ACTIVE", "存在运行中的任务，请先停止当前任务后再恢复版本")
                target_snapshot = json.loads(target["snapshot_json"])
                try:
                    conn.execute("BEGIN IMMEDIATE")
                    created_at = now_iso()
                    new_id = self._next_version_id(conn)
                    counts = snapshot_counts(target_snapshot)
                    label = ("回滚至 " + str(target["label"]))[:160]
                    self._insert_version(
                        conn, new_id, label=label, kind="rollback", created_at=created_at,
                        pack_id=str(target["pack_id"] or ""), pack_name=str(target["pack_name"] or ""),
                        pack_version=str(target["pack_version"] or ""), mode=str(target["mode"] or ""),
                        description=f"恢复自版本 {version_id}，原版本保留为历史快照", undo_target_version_id=None,
                        snapshot=target_snapshot, counts=counts,
                    )
                    conn.execute(
                        "INSERT INTO app_settings(key, value) VALUES ('action_asset_active', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (new_id,),
                    )
                    verify = self._active_row(conn)
                    if verify is None or verify["id"] != new_id:
                        raise RuntimeError("active 指针切换校验失败")
                    conn.commit()
                except Exception as error:
                    conn.rollback()
                    LOGGER.exception("action asset restore failed")
                    raise ActionAssetError(500, "RESTORE_FAILED", "恢复失败，当前版本保持不变：" + str(error)[:200]) from error
            self._reload_runtime()
            self._sync_standard_library(target_snapshot)
            return {"version": dict(self._current_version), "restoredFrom": version_id, "message": f"已恢复至版本 {version_id}"}

    # -- module CRUD ----------------------------------------------------------
    def _find_module_in_snapshot(self, snapshot: Mapping[str, Any], module_id: str) -> dict[str, Any] | None:
        for module in snapshot.get("modules") or []:
            if isinstance(module, dict) and module.get("id") == module_id:
                return module
        return None

    def create_module(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ActionAssetError(400, "INVALID_MODULE", "请求体必须是 JSON 对象")
        name = _module_name_value(payload.get("name"))
        description = _module_description_value(payload.get("description"))
        color = _module_color_value(payload.get("color"))
        with self._lock:
            runtime = self.runtime
            snapshot = copy.deepcopy(runtime.snapshot)
            modules = snapshot.setdefault("modules", [])
            if not isinstance(modules, list):
                modules = []
                snapshot["modules"] = modules
            existing_ids = {str(module.get("id")) for module in modules if isinstance(module, dict)}
            raw_id = payload.get("id")
            if raw_id is not None:
                if not isinstance(raw_id, str) or not MODULE_ID_RE.fullmatch(raw_id):
                    raise ActionAssetError(400, "INVALID_MODULE", "模块 id 必须匹配 ^[a-z][a-z0-9_]{1,39}$")
                if raw_id == "order":
                    raise ActionAssetError(400, "INVALID_MODULE", "模块 id 不能使用保留字 order")
                if raw_id in existing_ids:
                    raise ActionAssetError(409, "MODULE_EXISTS", "模块 id 已存在：" + raw_id)
                module_id = raw_id
            else:
                while True:
                    module_id = "module_" + secrets.token_hex(4)
                    if module_id not in existing_ids:
                        break
            order = max([int(module.get("order") or 0) for module in modules if isinstance(module, dict)] or [0]) + 1
            modules.append({"id": module_id, "name": name, "order": order, "description": description, "color": color})
            self._persist_current_snapshot(snapshot)
            module = self.runtime.module_by_id[module_id]
            return {"module": self._module_public(self.runtime, module)}

    def update_module(self, module_id: str, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ActionAssetError(400, "INVALID_MODULE", "请求体必须是 JSON 对象")
        with self._lock:
            runtime = self.runtime
            snapshot = copy.deepcopy(runtime.snapshot)
            module = self._find_module_in_snapshot(snapshot, module_id)
            if module is None:
                raise ActionAssetError(404, "MODULE_NOT_FOUND", "未找到该模块：" + str(module_id)[:80])
            if "name" in payload:
                module["name"] = _module_name_value(payload.get("name"))
            if "description" in payload:
                module["description"] = _module_description_value(payload.get("description"))
            if "color" in payload:
                module["color"] = _module_color_value(payload.get("color"))
            if "order" in payload:
                order = payload.get("order")
                if not _is_int(order) or order < 1 or order > 1000:
                    raise ActionAssetError(400, "INVALID_MODULE", "order 必须是 1–1000 的整数")
                module["order"] = int(order)
            if "macroIds" in payload:
                raw_ids = payload.get("macroIds")
                if not isinstance(raw_ids, list) or any(not isinstance(item, str) or not item.strip() for item in raw_ids):
                    raise ActionAssetError(400, "INVALID_MODULE_MACROS", "macroIds 必须是字符串数组")
                macros_list = snapshot.get("macros") or []
                macros_by_id_local = {str(macro.get("id")): macro for macro in macros_list if isinstance(macro, dict)}
                target_ids: list[str] = []
                seen_ids: set[str] = set()
                for raw_mid in raw_ids:
                    mid = raw_mid.strip()
                    if mid in seen_ids:
                        continue
                    seen_ids.add(mid)
                    macro = macros_by_id_local.get(mid)
                    if macro is None:
                        raise ActionAssetError(400, "INVALID_MODULE_MACROS", "宏不存在：" + mid)
                    if macro.get("kind") == "write" or macro.get("readOnly") is False:
                        raise ActionAssetError(400, "INVALID_MODULE_MACROS", "写入宏不可分配到模块：" + mid)
                    target_ids.append(mid)
                target_set = set(target_ids)
                moves: list[tuple[str, str, str]] = []
                for mid in target_ids:
                    macro = macros_by_id_local.get(mid) or {}
                    current_mid = str(macro.get("moduleId") or "")
                    if current_mid and current_mid != module_id:
                        moves.append((mid, current_mid, module_id))
                if moves and payload.get("confirmMoves") is not True:
                    first_mid, from_mid, _to = moves[0]
                    from_name = str((self._find_module_in_snapshot(snapshot, from_mid) or {}).get("name") or from_mid)
                    to_name = str(module.get("name") or module_id)
                    raise ActionAssetError(409, "MACRO_MOVE_CONFIRMATION_REQUIRED", f"宏 {first_mid} 将从模块 {from_name} 移到模块 {to_name}，请确认后重试（confirmMoves=true；共 {len(moves)} 个宏需移动）")
                for macro in macros_list:
                    if not isinstance(macro, dict) or macro.get("kind") == "write" or macro.get("readOnly") is False:
                        continue
                    macro_key = str(macro.get("id") or "")
                    if macro_key in target_set:
                        macro["moduleId"] = module_id
                    elif macro.get("moduleId") == module_id:
                        macro["moduleId"] = ""
            self._persist_current_snapshot(snapshot)
            current_module = self.runtime.module_by_id[module_id]
            return {"module": self._module_public(self.runtime, current_module)}

    def reorder_modules(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ActionAssetError(400, "INVALID_MODULE_ORDER", "请求体必须是 JSON 对象")
        raw_ids = payload.get("moduleIds")
        if not isinstance(raw_ids, list) or any(not isinstance(item, str) or not item.strip() for item in raw_ids):
            raise ActionAssetError(400, "INVALID_MODULE_ORDER", "moduleIds 必须是字符串数组")
        ids = [item.strip() for item in raw_ids]
        if len(set(ids)) != len(ids):
            raise ActionAssetError(400, "INVALID_MODULE_ORDER", "moduleIds 不能包含重复模块")
        with self._lock:
            runtime = self.runtime
            snapshot = copy.deepcopy(runtime.snapshot)
            modules = snapshot.get("modules") or []
            existing = {str(module.get("id")): module for module in modules if isinstance(module, dict)}
            if set(ids) != set(existing):
                raise ActionAssetError(400, "INVALID_MODULE_ORDER", "moduleIds 必须覆盖当前所有模块且不重复")
            for index, module_id in enumerate(ids, start=1):
                existing[module_id]["order"] = index
            self._persist_current_snapshot(snapshot)
            return {"modules": [self._module_public(self.runtime, module) for module in self.runtime.modules]}

    def delete_module(self, module_id: str) -> dict[str, Any]:
        with self._lock:
            runtime = self.runtime
            snapshot = copy.deepcopy(runtime.snapshot)
            module = self._find_module_in_snapshot(snapshot, module_id)
            if module is None:
                raise ActionAssetError(404, "MODULE_NOT_FOUND", "未找到该模块：" + str(module_id)[:80])
            referenced = [macro for macro in (snapshot.get("macros") or []) if isinstance(macro, dict) and macro.get("kind") != "write" and macro.get("moduleId") == module_id]
            if referenced:
                raise ActionAssetError(409, "MODULE_HAS_MACROS", f"模块「{module.get('name') or module_id}」仍有 {len(referenced)} 个只读宏，请先迁移后再删除")
            snapshot["modules"] = [item for item in (snapshot.get("modules") or []) if not (isinstance(item, dict) and item.get("id") == module_id)]
            self._persist_current_snapshot(snapshot)
            return {"deleted": True}

    # -- sample pack / format -------------------------------------------------
    def sample_pack_path(self) -> Path | None:
        candidates: list[Path] = []
        env_path = (os.environ.get("TEST_ASSISTANT_ACTION_PACK_SAMPLE") or "").strip()
        if env_path:
            candidates.append(Path(env_path))
        candidates.append(Path(__file__).resolve().parent / "resources" / "example-action-pack-v1.zip")
        repo_root = getattr(self.settings, "repo_root", None)
        if repo_root:
            candidates.extend([
                Path(repo_root) / "data" / "action-packs" / "example-action-pack-v1.zip",
                Path(repo_root).parent / "data" / "action-packs" / "example-action-pack-v1.zip",
            ])
        data_dir = getattr(self.settings, "data_dir", None)
        if data_dir:
            candidates.append(Path(data_dir) / "action-packs" / "example-action-pack-v1.zip")
        for candidate in candidates:
            try:
                if candidate.is_file():
                    return candidate
            except OSError:
                continue
        return None

    def sample_pack(self) -> tuple[bytes, str]:
        path = self.sample_pack_path()
        if path is None:
            raise ActionAssetError(404, "SAMPLE_UNAVAILABLE", "未找到示例动作包")
        return path.read_bytes(), path.name

    def format_info(self) -> dict[str, Any]:
        return copy.deepcopy(FORMAT_INFO)
