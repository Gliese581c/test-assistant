"""Immutable in-memory runtime for the active action-asset version.

The runtime wraps one immutable snapshot (actions, modules, macros, scenarios) and exposes
the lookup helpers the simulation and resident services used to read from module-level
builtin constants. Services hold a reference to the *current* runtime only for the duration
of one start() call, so running tasks keep executing their start-time snapshot.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any


def license_index_from_actions(actions: Iterable[Any]) -> dict[str, dict[str, Any]]:
    index: dict[str, dict[str, Any]] = {}
    for action in actions:
        if not isinstance(action, dict):
            continue
        action_id = action.get("action_id")
        if not isinstance(action_id, str) or not action_id:
            continue
        tags = action.get("license_tags", [])
        status = action.get("license_tag_status", "")
        index[action_id] = {
            "licenseTags": [tag for tag in tags if isinstance(tag, str)] if isinstance(tags, list) else [],
            "licenseTagStatus": status if isinstance(status, str) else "",
        }
    return index


def _builtin_modules() -> list[dict[str, Any]]:
    from .simulation_modules import LICENSE_MODULES

    descriptions = {"module_a": "内置功能模块 A", "module_b": "内置功能模块 B", "module_c": "内置功能模块 C", "module_d": "内置功能模块 D"}
    colors = {"module_a": "blue", "module_b": "teal", "module_c": "purple", "module_d": "orange"}
    return [
        {
            "id": item["id"], "name": item["name"], "order": int(item["order"]),
            "description": descriptions.get(item["id"], "内置功能模块"), "color": colors.get(item["id"], "blue"),
        }
        for item in LICENSE_MODULES
    ]


def build_builtin_snapshot(standard_library: Mapping[str, Any] | None = None) -> dict[str, Any]:
    """Build the builtin snapshot from the current builtin macros/modules/scenarios and action library."""
    from .simulation import READONLY_MACROS, SCENARIOS, WRITE_MACROS
    from .simulation_modules import CALIBRATED_MACRO_IDS, MACRO_MODULE

    library = dict(standard_library or {})
    actions = [dict(action) for action in (library.get("actions") or []) if isinstance(action, dict)]
    action_library = {
        "schema_version": str(library.get("schema_version") or "1.0"),
        "name": str(library.get("name") or ""),
        "description": str(library.get("description") or ""),
        "source": library.get("source") if isinstance(library.get("source"), dict) else {},
        "totals": library.get("totals") if isinstance(library.get("totals"), dict) else {},
        "taxonomy": library.get("taxonomy") if isinstance(library.get("taxonomy"), list) else [],
        "license_types": library.get("license_types") if isinstance(library.get("license_types"), list) else [],
        "actions": actions,
        "source_sha256": str(library.get("source_sha256") or ""),
    }
    modules = _builtin_modules()
    module_names = {item["id"]: item["name"] for item in modules}
    macros: list[dict[str, Any]] = []
    for macro in READONLY_MACROS:
        mapping = MACRO_MODULE[macro["id"]]
        module_id = str(mapping["moduleId"])
        macros.append({
            "id": macro["id"], "actionId": macro["id"], "moduleId": module_id,
            "title": macro["title"], "description": macro["description"], "batch": macro["batch"],
            "kind": "read", "readOnly": True, "method": macro["method"],
            "calibrated": macro["id"] in CALIBRATED_MACRO_IDS, "review": bool(mapping["review"]),
            "actionType": str(macro.get("actionType") or ""), "route": str(macro.get("route") or ""),
            "module": str(macro.get("module") or ""),
            "requiresIsolation": False, "requiresConfirm": False,
            "script": macro["code"],
        })
    for macro in WRITE_MACROS:
        macros.append({
            "id": macro["id"], "actionId": macro["id"], "title": macro["title"],
            "description": macro["description"], "batch": "write", "kind": "write", "readOnly": False,
            "method": macro["method"], "calibrated": False, "review": False,
            "actionType": str(macro.get("actionType") or ""), "route": "",
            "module": str(macro.get("module") or ""),
            "requiresIsolation": True, "requiresConfirm": True,
            "script": macro["code"],
        })
    scenarios = [
        {
            "id": spec["id"], "version": spec["version"], "title": spec["title"], "tag": spec["tag"],
            "profiles": spec["profiles"], "description": spec["description"], "highlights": list(spec["highlights"]),
            "recommendedUsers": int(spec["recommendedUsers"]), "defaultIntensity": spec["defaultIntensity"],
            "macroIds": list(spec["macros"]), "requiresWrite": bool(spec.get("requiresWrite")),
            "ready": bool(spec.get("ready", True)), "unavailableReason": str(spec.get("unavailableReason") or ""),
        }
        for spec in SCENARIOS
    ]
    return {
        "schemaVersion": "1.0", "origin": "builtin", "moduleNames": module_names,
        "actionLibrary": action_library, "modules": modules, "macros": macros, "scenarios": scenarios,
    }


def _normalize_modules(raw_modules: Iterable[Any]) -> list[dict[str, Any]]:
    modules: list[dict[str, Any]] = []
    indexed: list[tuple[int, dict[str, Any]]] = []
    for index, item in enumerate(raw_modules):
        if isinstance(item, dict):
            indexed.append((index, item))
    indexed.sort(key=lambda pair: (pair[1].get("order") if isinstance(pair[1].get("order"), int) else 0, pair[0]))
    for position, (index, item) in enumerate(indexed):
        order = item.get("order")
        modules.append({
            "id": str(item.get("id") or ""), "name": str(item.get("name") or ""),
            "order": order if isinstance(order, int) else position + 1,
            "description": str(item.get("description") or ""), "color": str(item.get("color") or "blue"),
        })
    return modules


def _normalize_macro(raw: Mapping[str, Any]) -> dict[str, Any]:
    kind = "write" if raw.get("kind") == "write" else "read"
    script = str(raw.get("script") or "")
    module_id = "" if kind == "write" else str(raw.get("moduleId") or "")
    return {
        "id": str(raw.get("id") or ""), "actionId": str(raw.get("actionId") or raw.get("id") or ""),
        "moduleId": module_id, "title": str(raw.get("title") or ""), "description": str(raw.get("description") or ""),
        "batch": str(raw.get("batch") or ("write" if kind == "write" else "")), "kind": kind,
        "readOnly": kind == "read", "method": str(raw.get("method") or ""),
        "calibrated": bool(raw.get("calibrated", False)), "review": bool(raw.get("review", False)),
        "actionType": str(raw.get("actionType") or ""), "route": str(raw.get("route") or ""),
        "module": str(raw.get("module") or ""),
        "requiresIsolation": True if kind == "write" else bool(raw.get("requiresIsolation", False)),
        "requiresConfirm": True if kind == "write" else bool(raw.get("requiresConfirm", False)),
        "script": script, "code": script,
    }


def _normalize_scenario(raw: Mapping[str, Any]) -> dict[str, Any]:
    raw_ids = raw.get("macroIds") if isinstance(raw.get("macroIds"), list) else raw.get("macros")
    ids = [str(item) for item in raw_ids] if isinstance(raw_ids, list) else []
    highlights = raw.get("highlights") if isinstance(raw.get("highlights"), list) else []
    recommended = raw.get("recommendedUsers")
    if isinstance(recommended, bool) or not isinstance(recommended, (int, float)):
        recommended = 0
    return {
        "id": str(raw.get("id") or ""), "version": str(raw.get("version") or ""),
        "title": str(raw.get("title") or ""), "tag": str(raw.get("tag") or ""),
        "profiles": str(raw.get("profiles") or ""), "description": str(raw.get("description") or ""),
        "highlights": [str(item) for item in highlights], "recommendedUsers": int(recommended),
        "defaultIntensity": str(raw.get("defaultIntensity") or "standard"),
        "macros": ids, "macroIds": list(ids),
        "requiresWrite": bool(raw.get("requiresWrite", False)), "ready": bool(raw.get("ready", True)),
        "unavailableReason": str(raw.get("unavailableReason") or ""),
    }


class ActionAssetRuntime:
    def __init__(self, snapshot: Mapping[str, Any] | None, version: Mapping[str, Any] | None = None) -> None:
        data = snapshot if isinstance(snapshot, Mapping) else {}
        self.snapshot: dict[str, Any] = dict(data)
        self.version: dict[str, Any] = dict(version) if isinstance(version, Mapping) else {}
        library = data.get("actionLibrary") if isinstance(data.get("actionLibrary"), Mapping) else {}
        self.action_library: dict[str, Any] = dict(library)
        raw_actions = library.get("actions") if isinstance(library.get("actions"), list) else []
        self.actions: list[dict[str, Any]] = [dict(action) for action in raw_actions if isinstance(action, dict)]
        self.action_by_id: dict[str, dict[str, Any]] = {
            action["action_id"]: action for action in self.actions if isinstance(action.get("action_id"), str)
        }
        self.license_index = license_index_from_actions(self.actions)
        self.modules: list[dict[str, Any]] = _normalize_modules(data.get("modules") if isinstance(data.get("modules"), list) else [])
        self.module_by_id: dict[str, dict[str, Any]] = {module["id"]: module for module in self.modules}
        raw_macros = data.get("macros") if isinstance(data.get("macros"), list) else []
        self.macros: list[dict[str, Any]] = [_normalize_macro(item) for item in raw_macros if isinstance(item, Mapping)]
        self.macro_by_id: dict[str, dict[str, Any]] = {macro["id"]: macro for macro in self.macros if macro["kind"] == "read"}
        self.write_macro_by_id: dict[str, dict[str, Any]] = {macro["id"]: macro for macro in self.macros if macro["kind"] == "write"}
        self.all_macro_by_id: dict[str, dict[str, Any]] = {macro["id"]: macro for macro in self.macros}
        self.readonly_macros: list[dict[str, Any]] = [macro for macro in self.macros if macro["kind"] == "read"]
        self.write_macros: list[dict[str, Any]] = [macro for macro in self.macros if macro["kind"] == "write"]
        self.business_macros: list[dict[str, Any]] = [macro for macro in self.readonly_macros if macro["calibrated"]]
        self.calibrated_macro_ids: frozenset[str] = frozenset(macro["id"] for macro in self.business_macros)
        self.macro_module: dict[str, dict[str, Any]] = {}
        for macro in self.readonly_macros:
            module_id = macro["moduleId"]
            info = self.module_by_id.get(module_id)
            self.macro_module[macro["id"]] = {
                "moduleId": module_id, "moduleCode": module_id,
                "moduleName": str(info["name"]) if info is not None else "",
                "confidence": "high", "mapped": info is not None, "review": bool(macro["review"]),
            }
        raw_scenarios = data.get("scenarios") if isinstance(data.get("scenarios"), list) else []
        self.scenarios: list[dict[str, Any]] = [_normalize_scenario(item) for item in raw_scenarios if isinstance(item, Mapping)]
        self.version_id = str(self.version.get("id") or "")
        self.version_label = str(self.version.get("label") or "内置初始版本")
        self.version_kind = str(self.version.get("kind") or "builtin")
        self.version_mode = str(self.version.get("mode") or "")

    # -- compatibility helpers used by simulation / resident ------------------
    def macro_module_info(self, macro_id: Any) -> dict[str, Any] | None:
        if not isinstance(macro_id, str):
            return None
        info = self.macro_module.get(macro_id)
        return dict(info) if info is not None else None

    def module_info(self, module_id: Any) -> dict[str, Any] | None:
        if not isinstance(module_id, str):
            return None
        info = self.module_by_id.get(module_id)
        return dict(info) if info is not None else None

    def module_name(self, module_id: str) -> str:
        info = self.module_by_id.get(module_id)
        return str(info["name"]) if info is not None else ""

    def is_calibrated(self, macro_id: Any) -> bool:
        return isinstance(macro_id, str) and macro_id in self.calibrated_macro_ids

    def module_counts(self, readonly_macros: Iterable[Any] | None = None) -> dict[str, int]:
        counts = {module["id"]: 0 for module in self.modules}
        source = readonly_macros if readonly_macros is not None else self.readonly_macros
        for macro in source:
            macro_id = macro if isinstance(macro, str) else (macro.get("id") if isinstance(macro, Mapping) else None)
            info = self.macro_module.get(macro_id or "")
            if info and info["moduleId"] in counts:
                counts[info["moduleId"]] += 1
        return counts

    def module_macro_ids(self, readonly_macros: Iterable[Any] | None = None, *, calibrated: bool = False) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {module["id"]: [] for module in self.modules}
        source = readonly_macros if readonly_macros is not None else self.readonly_macros
        for macro in source:
            if isinstance(macro, str):
                macro_id: str | None = macro
                mapping = self.macro_module.get(macro)
                is_calibrated = self.is_calibrated(macro)
            elif isinstance(macro, Mapping):
                raw_id = macro.get("id")
                macro_id = raw_id if isinstance(raw_id, str) else None
                mapping = self.macro_module.get(macro_id or "")
                is_calibrated = bool(macro.get("calibrated"))
            else:
                continue
            if macro_id is None or not mapping:
                continue
            if calibrated and not is_calibrated:
                continue
            mid = str(mapping["moduleId"])
            if mid in result:
                result[mid].append(macro_id)
        return result

    def review_macro_ids(self, readonly_macros: Iterable[Any] | None = None) -> list[str]:
        source = readonly_macros if readonly_macros is not None else self.readonly_macros
        ids: list[str] = []
        for macro in source:
            macro_id = macro if isinstance(macro, str) else (macro.get("id") if isinstance(macro, Mapping) else None)
            if isinstance(macro_id, str) and self.macro_module.get(macro_id, {}).get("review"):
                ids.append(macro_id)
        return ids

    def license_fields(self, action_id: str) -> dict[str, Any]:
        info = self.license_index.get(action_id)
        return {"licenseTags": list(info["licenseTags"]), "licenseTagStatus": info["licenseTagStatus"]} if info else {"licenseTags": [], "licenseTagStatus": ""}

    def get_scenario(self, scenario_id: str) -> dict[str, Any] | None:
        for spec in self.scenarios:
            if spec["id"] == scenario_id:
                return spec
        return None

    def public_scenario(self, spec: Mapping[str, Any]) -> dict[str, Any]:
        macro_ids = [str(item) for item in (spec.get("macros") if isinstance(spec.get("macros"), list) else [])]
        macros = [self.all_macro_by_id.get(macro_id) for macro_id in macro_ids]
        resolved = [macro for macro in macros if macro is not None]
        return {
            "id": spec["id"], "version": spec["version"], "title": spec["title"], "tag": spec["tag"],
            "profiles": spec["profiles"], "description": spec["description"], "highlights": list(spec["highlights"]),
            "recommendedUsers": spec["recommendedUsers"], "defaultIntensity": spec["defaultIntensity"],
            "macroIds": list(macro_ids), "macroCount": len(resolved),
            "macroTitles": [macro["title"] for macro in resolved],
            "ready": bool(spec.get("ready", True)) and len(resolved) == len(macro_ids),
            "unavailableReason": str(spec.get("unavailableReason") or ""),
            "requiresWrite": bool(spec.get("requiresWrite", False)),
            "businessBaselineApplicable": not bool(spec.get("requiresWrite", False)),
        }

    def version_summary(self) -> dict[str, Any]:
        return {"id": self.version_id, "label": self.version_label, "kind": self.version_kind, "mode": self.version_mode}
