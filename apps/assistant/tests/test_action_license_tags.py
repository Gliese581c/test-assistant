from __future__ import annotations

import json
from pathlib import Path

import pytest

from test_assistant.simulation_license_tags import load_license_tag_index
from test_assistant.standard_actions import LICENSE_TAG_VALUES, load_standard_library, validate_standard_library
from test_assistant.store import Store

ROOT = Path(__file__).resolve().parents[4]
CANONICAL = ROOT / "local-data" / "action-library.json"


def _payload(with_tags: bool = True) -> dict:
    action = {
        "action_id": "ACT-0001", "action_name": "根据ID查询CASE变更", "method": "readById", "action_key": "readById::根据ID查询CASE变更",
        "nature": "读取/分析/导出", "action_type": "详情查询", "action_type_code": "READ_DETAIL", "data_impact": "只读/分析/导出",
        "business_module": "CaseChange", "business_modules": ["CaseChange"], "controller": "com.example.CaseChangeController",
        "primary_license_category": "变更许可", "license_packages": ["module_c"], "primary_license_function": "module_c2", "license_functions": ["module_c2"],
        "usage_count": 10, "usage_share_pct": 100.0, "success_count": 9, "failure_count": 1, "success_rate_pct": 90.0, "user_count": 2,
        "first_seen": "2026-10-01 10:00:00", "last_seen": "2026-10-01 10:01:00", "duration_ms_avg": 10.0, "duration_ms_p95": 20.0, "duration_ms_max": 30,
        "top_users": "alice（10条）", "common_failures": "", "tags": ["查询"],
    }
    payload = {
        "schema_version": "1.0", "name": "测试动作库", "description": "license tags", "source": {"rows": 10},
        "totals": {"action_entries": 1},
        "taxonomy": [{"code": "READ_DETAIL", "nature": "读取/分析/导出", "name": "详情查询", "action_entries": 1, "usage_count": 10}],
        "license_types": [
            {"code": "MOD_B", "name": "模块 B", "business_scope": ["通用资源管理"], "source_packages": ["module_b"]},
            {"code": "MOD_C", "name": "模块 C", "business_scope": ["通用变更域"], "source_packages": ["module_c"]},
            {"code": "MOD_D", "name": "模块 D", "business_scope": ["通用清单域"], "source_packages": ["module_d", "module_d2"]},
        ],
        "actions": [action],
    }
    if with_tags:
        action.update({"primary_license_tag": "模块 C", "license_tags": ["模块 C"], "license_tag_status": "三类许可"})
    return payload


def test_canonical_library_has_three_license_types_and_consistent_tags() -> None:
    if not CANONICAL.exists():
        pytest.skip("workspace action library not present")
    library = load_standard_library(CANONICAL)
    assert {entry["name"] for entry in library["license_types"]} == set(LICENSE_TAG_VALUES)
    counts: dict[str, int] = {}
    for action in library["actions"]:
        assert action["license_tag_status"] in {"三类许可", "模块 A 许可", "未标记"}
        if action["license_tags"]:
            assert action["primary_license_tag"] == action["license_tags"][0] and action["license_tag_status"] == "三类许可"
        key = action["primary_license_tag"] or action["license_tag_status"]
        counts[key] = counts.get(key, 0) + 1
    assert counts == {"模块 D": 204, "模块 B": 71, "模块 C": 38, "模块 A 许可": 85, "未标记": 22}
    assert library["actions"][0]["license_tags"] == ["模块 C"]
    index = load_license_tag_index(CANONICAL)
    assert len(index) == 420 and index["ACT-0001"] == {"licenseTags": ["模块 C"], "licenseTagStatus": "三类许可"}
    assert index["ACT-0215"]["licenseTags"] == ["模块 D"]
    assert index["ACT-0002"]["licenseTags"] == [] and index["ACT-0002"]["licenseTagStatus"] == "模块 A 许可"


def test_license_tag_validation_and_legacy_fixture(tmp_path: Path) -> None:
    assert validate_standard_library(_payload())["license_types"][1]["name"] == "模块 C"
    assert validate_standard_library(_payload(with_tags=False))["actions"][0].get("license_tags") is None
    bad = _payload(); bad["actions"][0]["license_tags"] = ["不存在的许可"]
    with pytest.raises(ValueError, match="license_tags"):
        validate_standard_library(bad)
    bad = _payload(); bad["actions"][0]["primary_license_tag"] = "模块 D"
    with pytest.raises(ValueError, match="primary_license_tag"):
        validate_standard_library(bad)
    bad = _payload(); bad["actions"][0]["license_tag_status"] = "未标记"
    with pytest.raises(ValueError, match="license_tag_status"):
        validate_standard_library(bad)
    bad = _payload(); bad["license_types"] = bad["license_types"][:2]
    with pytest.raises(ValueError, match="三类许可"):
        validate_standard_library(bad)
    assert load_license_tag_index(tmp_path / "missing.json") == {}
    broken = tmp_path / "broken.json"; broken.write_text("{bad", encoding="utf-8")
    assert load_license_tag_index(broken) == {}


def test_license_tags_survive_store_round_trip(tmp_path: Path) -> None:
    payload = _payload()
    source = tmp_path / "library.json"; source.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    library = load_standard_library(source)
    store = Store(tmp_path / "operations.sqlite")
    store.import_standard_library(library, source_file=str(source))
    action = store.list_standard_actions()["actions"][0]
    assert action["licenseTags"] == ["模块 C"] and action["primaryLicenseTag"] == "模块 C" and action["licenseTagStatus"] == "三类许可"

def test_sim_catalog_exposes_license_markers_for_enabled_macros(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    if not CANONICAL.exists():
        pytest.skip("workspace action library not present")
    from test_simulation_api import api, start_sim_server, stop_sim_server
    server, app = start_sim_server(tmp_path, monkeypatch, standard_actions_file=CANONICAL)
    try:
        status, catalog = api(app.base_url, "GET", "/api/sim/catalog")
        assert status == 200
        enabled = {macro["id"]: macro for macro in catalog["macros"]["enabled"]}
        assert len(enabled) == 161
        assert enabled["ACT-0001"]["licenseTags"] == ["模块 C"] and enabled["ACT-0001"]["licenseTagStatus"] == "三类许可"
        assert enabled["ACT-0002"]["licenseTags"] == [] and enabled["ACT-0002"]["licenseTagStatus"] == "模块 A 许可"
        assert enabled["ACT-0004"]["licenseTags"] == ["模块 D"]
        assert enabled["ACT-0005"]["licenseTags"] == [] and enabled["ACT-0005"]["licenseTagStatus"] == "模块 A 许可"
        batches = {batch["id"]: batch for batch in catalog["macros"]["batches"]}
        assert batches["write"]["macros"][0]["licenseTagStatus"] in {"三类许可", "模块 A 许可", "未标记"}
    finally:
        stop_sim_server(server, app)

