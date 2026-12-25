"""Loader and validator for the canonical business action dictionary (action-library.json)."""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any

SUPPORTED_SCHEMA_VERSIONS = {"1.0"}
MAX_STANDARD_ACTIONS = 5000
LICENSE_TAG_VALUES = frozenset({"模块 B", "模块 C", "模块 D"})
LICENSE_TAG_STATUSES = frozenset({"三类许可", "模块 A 许可", "未标记"})

STRING_FIELDS = (
    "action_id", "action_name", "method", "action_key", "nature", "action_type", "action_type_code",
    "data_impact", "business_module", "controller", "primary_license_category",
    "primary_license_function", "first_seen", "last_seen", "top_users", "common_failures",
)
LIST_FIELDS = ("business_modules", "license_packages", "license_functions", "tags")
INT_FIELDS = ("usage_count", "success_count", "failure_count", "user_count")
NUMBER_FIELDS = ("usage_share_pct", "success_rate_pct", "duration_ms_avg", "duration_ms_p95", "duration_ms_max")
IDENTIFIER_FIELDS = ("action_id", "action_name", "method", "action_key", "action_type_code", "business_module")


def load_standard_library(path: Path) -> dict[str, Any]:
    source = Path(path)
    raw = source.read_bytes()
    try:
        payload = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError(f"标准动作库 JSON 无法解析：{error}") from error
    library = validate_standard_library(payload)
    library["source_sha256"] = hashlib.sha256(raw).hexdigest()
    library["source_file"] = str(source)
    return library


def validate_standard_library(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise ValueError("标准动作库根节点必须是 JSON 对象")
    schema_version = payload.get("schema_version")
    if schema_version not in SUPPORTED_SCHEMA_VERSIONS:
        raise ValueError(f"不支持的标准动作库 schema_version：{schema_version!r}")
    name = payload.get("name")
    if not isinstance(name, str) or not name.strip():
        raise ValueError("标准动作库缺少 name")
    description = payload.get("description", "")
    if not isinstance(description, str):
        raise ValueError("标准动作库 description 必须是字符串")
    taxonomy = payload.get("taxonomy")
    if not isinstance(taxonomy, list) or not taxonomy:
        raise ValueError("标准动作库 taxonomy 必须是非空数组")
    raw_license_types = payload.get("license_types", [])
    if not isinstance(raw_license_types, list):
        raise ValueError("标准动作库 license_types 必须是数组")
    license_type_names: set[str] = set()
    seen_license_codes: set[str] = set()
    for index, entry in enumerate(raw_license_types):
        where = f"license_types[{index}]"
        if not isinstance(entry, dict):
            raise ValueError(f"{where} 必须是对象")
        code, name = entry.get("code"), entry.get("name")
        scope, packages = entry.get("business_scope"), entry.get("source_packages")
        if not isinstance(code, str) or not code.strip() or code in seen_license_codes:
            raise ValueError(f"{where}.code 缺失或重复")
        if name not in LICENSE_TAG_VALUES or name in license_type_names:
            raise ValueError(f"{where}.name 不是允许的许可类型或重复：{name!r}")
        if not isinstance(scope, list) or not scope or any(not isinstance(item, str) or not item.strip() for item in scope):
            raise ValueError(f"{where}.business_scope 必须是非空字符串数组")
        if not isinstance(packages, list) or not packages or any(not isinstance(item, str) or not item.strip() for item in packages):
            raise ValueError(f"{where}.source_packages 必须是非空字符串数组")
        seen_license_codes.add(code)
        license_type_names.add(name)
    if raw_license_types and license_type_names != set(LICENSE_TAG_VALUES):
        raise ValueError("license_types 必须完整定义三类许可：模块 B、模块 C、模块 D")
    codes: dict[str, str] = {}
    for entry in taxonomy:
        if not isinstance(entry, dict):
            raise ValueError("taxonomy 条目必须是对象")
        code = entry.get("code")
        nature = entry.get("nature")
        entry_name = entry.get("name")
        if not all(isinstance(value, str) and value.strip() for value in (code, nature, entry_name)):
            raise ValueError("taxonomy 条目缺少 code/nature/name")
        if code in codes:
            raise ValueError(f"taxonomy.code 重复：{code}")
        codes[code] = nature
    actions = payload.get("actions")
    if not isinstance(actions, list) or not actions:
        raise ValueError("标准动作库 actions 必须是非空数组")
    if len(actions) > MAX_STANDARD_ACTIONS:
        raise ValueError(f"标准动作条目超过上限 {MAX_STANDARD_ACTIONS}")
    seen_ids: set[str] = set()
    seen_keys: set[str] = set()
    type_counts: dict[str, int] = {}
    type_usage: dict[str, int] = {}
    total_usage = 0
    for index, action in enumerate(actions):
        where = f"actions[{index}]"
        if not isinstance(action, dict):
            raise ValueError(f"{where} 必须是对象")
        for field_name in STRING_FIELDS:
            if not isinstance(action.get(field_name), str):
                raise ValueError(f"{where}.{field_name} 必须是字符串")
        for field_name in IDENTIFIER_FIELDS:
            value = action[field_name]
            if not value.strip():
                raise ValueError(f"{where}.{field_name} 不能为空")
        for field_name, limit in (("action_id", 64), ("action_key", 300), ("action_name", 200), ("method", 128), ("business_module", 128), ("controller", 256), ("data_impact", 64)):
            if len(action[field_name]) > limit:
                raise ValueError(f"{where}.{field_name} 超过 {limit} 字符")
        action_id = action["action_id"]
        action_key = action["action_key"]
        if action_id in seen_ids:
            raise ValueError(f"action_id 重复：{action_id}")
        if action_key in seen_keys:
            raise ValueError(f"action_key 重复：{action_key}")
        seen_ids.add(action_id)
        seen_keys.add(action_key)
        for field_name in LIST_FIELDS:
            value = action.get(field_name)
            if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
                raise ValueError(f"{where}.{field_name} 必须是字符串数组")
        if any(key in action for key in ("primary_license_tag", "license_tags", "license_tag_status")):
            tags = action.get("license_tags")
            primary = action.get("primary_license_tag")
            status = action.get("license_tag_status")
            if not isinstance(tags, list) or any(not isinstance(tag, str) or tag not in LICENSE_TAG_VALUES for tag in tags) or len(set(tags)) != len(tags):
                raise ValueError(f"{where}.license_tags 必须是三类许可名称的无重复数组")
            if not isinstance(primary, str) or primary != (tags[0] if tags else ""):
                raise ValueError(f"{where}.primary_license_tag 必须为空或等于 license_tags 首项")
            if status not in LICENSE_TAG_STATUSES:
                raise ValueError(f"{where}.license_tag_status 不在允许值内")
            packages = action.get("license_packages") or []
            expected_status = "三类许可" if tags else ("模块 A 许可" if "module_a" in packages else "未标记")
            if status != expected_status:
                raise ValueError(f"{where}.license_tag_status 与 license_tags/license_packages 不一致")
            if not raw_license_types:
                raise ValueError("动作含许可标记但顶层缺少 license_types")
        for field_name in INT_FIELDS:
            value = action.get(field_name)
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ValueError(f"{where}.{field_name} 必须是非负整数")
        for field_name in NUMBER_FIELDS:
            value = action.get(field_name)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
                raise ValueError(f"{where}.{field_name} 必须是非负有限数值")
        usage = action["usage_count"]
        success = action["success_count"]
        failure = action["failure_count"]
        if usage != success + failure:
            raise ValueError(f"{where}.usage_count 必须等于 success_count + failure_count")
        if usage > 0:
            expected_rate = success * 100 / usage
            if abs(action["success_rate_pct"] - expected_rate) > 0.01 or action["success_rate_pct"] > 100:
                raise ValueError(f"{where}.success_rate_pct 与成功/调用次数不一致")
        if action["first_seen"] and action["last_seen"] and action["first_seen"] > action["last_seen"]:
            raise ValueError(f"{where}.first_seen 晚于 last_seen")
        code = action["action_type_code"]
        if code not in codes:
            raise ValueError(f"{where}.action_type_code 未在 taxonomy 中定义：{code}")
        if action["nature"] != codes[code]:
            raise ValueError(f"{where}.nature 与 taxonomy[{code}].nature 不一致")
        type_counts[code] = type_counts.get(code, 0) + 1
        type_usage[code] = type_usage.get(code, 0) + usage
        total_usage += usage
    totals = payload.get("totals")
    if totals is not None and not isinstance(totals, dict):
        raise ValueError("标准动作库 totals 必须是对象")
    if isinstance(totals, dict):
        declared = totals.get("action_entries")
        if declared is not None and declared != len(actions):
            raise ValueError(f"totals.action_entries={declared} 与实际 {len(actions)} 条不一致")
    if total_usage > 0:
        for action in actions:
            expected_share = action["usage_count"] * 100 / total_usage
            if abs(action["usage_share_pct"] - expected_share) > 0.02:
                raise ValueError(f"actions[{action['action_id']}].usage_share_pct 与总调用量占比不一致")
    for entry in taxonomy:
        declared = entry.get("action_entries")
        if declared is not None and declared != type_counts.get(entry["code"], 0):
            raise ValueError(f"taxonomy[{entry['code']}].action_entries 与实际条目数不一致")
        declared_usage = entry.get("usage_count")
        if declared_usage is not None and declared_usage != type_usage.get(entry["code"], 0):
            raise ValueError(f"taxonomy[{entry['code']}].usage_count 与实际调用量不一致")
    source = payload.get("source")
    return {
        "schema_version": schema_version,
        "name": name.strip(),
        "description": description.strip(),
        "source": source if isinstance(source, dict) else {},
        "totals": totals if isinstance(totals, dict) else {},
        "taxonomy": taxonomy,
        "license_types": raw_license_types,
        "actions": actions,
        "source_sha256": "",
        "source_file": "",
    }
