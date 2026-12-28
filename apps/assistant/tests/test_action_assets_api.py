from __future__ import annotations

import hashlib
import io
import json
import re
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_modules import ObservedWorker, start_module_server, stop_module_server
from test_simulation_api import SimFakeWorker, api, wait_for

import test_assistant.server as server_module
from test_assistant.action_assets import (
    MAX_UPLOAD_BYTES,
    ActionAssetError,
    ActionAssetsService,
    compute_action_asset_diff,
    snapshot_counts,
    validate_action_pack_bytes,
)
from test_assistant.action_asset_runtime import ActionAssetRuntime, build_builtin_snapshot
from test_assistant.config import Settings
from test_assistant.script_guard import JsSyntaxChecker, check_js_syntax_fallback, readonly_script_problem, write_script_problem
from test_assistant.store import Store

SAMPLE_ZIP = Path(__file__).resolve().parents[1] / "src" / "test_assistant" / "resources" / "example-action-pack-v1.zip"


def _sample_bytes() -> bytes:
    return SAMPLE_ZIP.read_bytes()


def _sample_files() -> dict[str, bytes]:
    with zipfile.ZipFile(SAMPLE_ZIP) as archive:
        return {name: archive.read(name) for name in archive.namelist() if not name.endswith("/")}


def _build_zip(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return buffer.getvalue()


def _resign(files: dict[str, bytes], *, update_counts: bool = True) -> dict[str, bytes]:
    manifest = json.loads(files["manifest.json"])
    checksums = dict(manifest.get("checksums") or {})
    for name in manifest.get("files", {}).values():
        if name in files:
            checksums[name] = hashlib.sha256(files[name]).hexdigest()
    manifest["checksums"] = checksums
    if update_counts:
        manifest["counts"] = {
            "modules": len(json.loads(files["modules.json"])["modules"]),
            "actions": len(json.loads(files["action-library.json"])["actions"]),
            "macros": len(json.loads(files["macros.json"])["macros"]),
            "scenarios": len(json.loads(files["scenarios.json"])["scenarios"]),
        }
    files["manifest.json"] = json.dumps(manifest, ensure_ascii=False).encode("utf-8")
    return files


def modified_pack(mutator, *, resign: bool = True, update_counts: bool = True) -> bytes:
    files = _sample_files()
    parsed = {
        "manifest": json.loads(files["manifest.json"]),
        "modules": json.loads(files["modules.json"]),
        "actions": json.loads(files["action-library.json"]),
        "macros": json.loads(files["macros.json"]),
        "scenarios": json.loads(files["scenarios.json"]),
    }
    mutator(parsed)
    for filename, key in (("manifest.json", "manifest"), ("modules.json", "modules"), ("action-library.json", "actions"), ("macros.json", "macros"), ("scenarios.json", "scenarios")):
        files[filename] = json.dumps(parsed[key], ensure_ascii=False).encode("utf-8")
    if resign:
        files = _resign(files, update_counts=update_counts)
    return _build_zip(files)


def upload_pack(base: str, data: bytes, filename: str = "example-action-pack-v1.zip") -> tuple[int, dict]:
    request = urllib.request.Request(
        base + "/api/action-assets/import/validate", data=data, method="POST",
        headers={"Content-Type": "application/zip", "X-Filename": urllib.parse.quote(filename)},
    )
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


def start_asset_server(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, with_library: bool = True, worker_class=SimFakeWorker, **kwargs):
    monkeypatch.delenv("TEST_ASSISTANT_MAX_BROWSERS", raising=False)
    monkeypatch.setattr(server_module, "WorkerClient", worker_class)
    standard_file = None
    if with_library:
        standard_file = tmp_path / "action-library.json"
        with zipfile.ZipFile(SAMPLE_ZIP) as archive:
            standard_file.write_bytes(archive.read("action-library.json"))
    options = {
        "repo_root": tmp_path, "data_dir": tmp_path / "data", "port": 0, "dwell": "off",
        "target_url": "http://127.0.0.1:8765/demo/expense", "login": "off", "max_browsers": 3,
        "standard_actions_file": standard_file,
    }
    options.update(kwargs)
    settings = Settings.create(**options)
    server, app = server_module.create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for user_id, name in [("alice", "甲"), ("bob", "乙"), ("carol", "丙"), ("dave", "丁"), ("erin", "戊"), ("frank", "己")]:
        status, _ = api(app.base_url, "POST", "/api/accounts", {"userId": user_id, "role": "操作员", "displayName": name})
        assert status == 201
    return server, app


def apply_upload(base: str, upload_id: str, *, mode: str = "replace_all", confirm_removals: bool = True, confirmed: bool = True) -> tuple[int, dict]:
    body: dict = {"mode": mode}
    if confirm_removals:
        body["confirmRemovals"] = True
    if confirmed:
        body["confirmedDesensitized"] = True
    return api(base, "POST", f"/api/action-assets/import/{upload_id}/apply", body)


def _expect_invalid(data: bytes, *needles: str, code: str | None = None, macro_id: str | None = None, has_line: bool = False) -> dict:
    result = validate_action_pack_bytes(data, "probe.zip")
    assert result["valid"] is False, result["errors"]
    assert result["errors"], "expected blocking errors"
    joined = " ".join(f"{item.get('location', '')} {item.get('message', '')}" for item in result["errors"])
    for needle in needles:
        assert needle in joined, (needle, joined[:800])
    if code is not None:
        assert any(item.get("code") == code for item in result["errors"]), [item.get("code") for item in result["errors"]]
    if macro_id is not None:
        assert any(item.get("macroId") == macro_id for item in result["errors"]), result["errors"]
    if has_line:
        relevant = [item for item in result["errors"] if item.get("macroId") == (macro_id or item.get("macroId"))]
        assert relevant and all(isinstance(item.get("line"), int) for item in relevant), relevant
    for item in result["errors"]:
        assert {"location", "assetType", "message", "suggestion"} <= set(item)
    assert any(check["status"] == "fail" for check in result["checks"])
    return result


# ---------------------------------------------------------------------------
# builtin / overview / catalog / dictionary / macro detail
# ---------------------------------------------------------------------------

def test_builtin_overview_catalog_dictionary_and_macro_detail(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        status, overview = api(base, "GET", "/api/action-assets")
        assert status == 200
        current = overview["currentVersion"]
        assert current["kind"] == "builtin" and current["label"] == "内置初始版本"
        assert current["counts"] == {"actions": 420, "modules": 4, "macros": 327, "readonlyMacros": 161, "writeMacros": 166, "scenarios": 5}
        assert current["undoTargetVersionId"] is None
        assert overview["limits"] == {"maxActions": 5000, "maxMacros": 5000, "uploadMaxBytes": 67108864}
        assert overview["runningTasks"] == {"active": False, "count": 0, "tasks": []}
        assert overview["runningTasksActive"] is False
        assert [module["id"] for module in overview["modules"]] == ["module_a", "module_b", "module_c", "module_d"]
        assert [len(module["macroIds"]) for module in overview["modules"]] == [44, 27, 16, 74]
        assert [module["calibratedCount"] for module in overview["modules"]] == [16, 8, 5, 21]
        assert overview["macros"] and len(overview["macros"]) == 327
        assert all("script" not in macro for macro in overview["macros"])
        writes = [macro for macro in overview["macros"] if macro["kind"] == "write"]
        assert len(writes) == 166 and all(macro["moduleId"] == "" and macro["moduleName"] == "" for macro in writes)
        assert all(macro["kind"] == "read" for macro in overview["macros"] if macro["moduleId"])
        assert overview["dictionarySummary"] == {"total": 420, "bound": 327, "onlyDictionary": 93, "macroOnly": 0}
        assert [scenario["macroCount"] for scenario in overview["scenarios"]] == [161, 50, 5, 111, 166]
        assert len(overview["versions"]) == 1 and overview["versions"][0]["isCurrent"] is True and overview["versions"][0]["isUndoTarget"] is False
        assert overview["versions"][0]["undoTargetVersionId"] is None
        builtin_id = current["id"]
        assert re.fullmatch(r"v\d{4}\.\d{2}\.\d{2}-\d{3}", builtin_id)

        status, versions = api(base, "GET", "/api/action-assets/versions")
        assert status == 200 and versions["currentVersionId"] == builtin_id and len(versions["versions"]) == 1

        status, catalog = api(base, "GET", "/api/sim/catalog")
        assert status == 200 and catalog["assetVersion"]["id"] == builtin_id and catalog["assetVersion"]["kind"] == "builtin"
        assert len(catalog["macros"]["enabled"]) == 161
        modules = {item["id"]: item for item in catalog["modules"]}
        assert [len(modules[mid]["macroIds"]) for mid in ("module_a", "module_b", "module_c", "module_d")] == [44, 27, 16, 74]
        assert [len(modules[mid]["calibratedMacroIds"]) for mid in ("module_a", "module_b", "module_c", "module_d")] == [16, 8, 5, 21]
        batches = {item["id"]: item for item in catalog["macros"]["batches"]}
        assert [batches[key]["macroCount"] for key in ("G0P0P1", "P2", "write", "side-effects")] == [50, 111, 166, 6]
        p2 = next(macro for macro in catalog["macros"]["enabled"] if macro["batch"] == "P2")
        assert "module" in p2 and "route" in p2 and p2["module"] and p2["route"]
        assert len(catalog["templates"]) == 4 and catalog["presets"] == [] and catalog["policy"]["maxRetries"] == 2
        assert "baseline" in catalog and "moduleLimits" in catalog and "limits" in catalog and "note" in catalog
        for macro in catalog["macros"]["enabled"]:
            assert {"id", "title", "description", "method", "batch", "readOnly", "licenseTags", "licenseTagStatus", "licenseModuleId", "licenseModule", "moduleReview"} <= set(macro)

        status, detail = api(base, "GET", "/api/action-assets/macros/ACT-0001")
        assert status == 200
        macro = detail["macro"]
        assert macro["id"] == "ACT-0001" and macro["script"] and macro["scriptLines"] == len(macro["script"].splitlines())
        assert macro["sourceVersion"] == builtin_id and macro["moduleId"] == "module_c" and macro["moduleName"] == "模块 C"
        assert macro["actionBound"] is True and macro["licenseTags"] == [] and macro["licenseTagStatus"] == ""
        assert detail["action"] == {"actionId": "ACT-0001", "actionName": "通用只读动作 001", "method": "read001", "nature": "读取/分析/导出", "actionType": "详情查询"}
        status, write_detail = api(base, "GET", "/api/action-assets/macros/ACT-0041")
        assert status == 200 and write_detail["macro"]["kind"] == "write" and write_detail["macro"]["moduleId"] == "" and write_detail["macro"]["requiresIsolation"] is True
        status, missing = api(base, "GET", "/api/action-assets/macros/ACT-9999")
        assert status == 404 and missing["error"]["code"] == "MACRO_NOT_FOUND"

        status, dictionary = api(base, "GET", "/api/action-assets/dictionary")
        assert status == 200 and dictionary["total"] == 420 and len(dictionary["items"]) == 50 and dictionary["limit"] == 50 and dictionary["offset"] == 0
        assert dictionary["summary"] == overview["dictionarySummary"]
        item = dictionary["items"][0]
        assert {"actionId", "actionName", "method", "actionKey", "nature", "actionType", "actionTypeCode", "dataImpact", "businessModule", "businessModules", "controller", "licenseTags", "licenseTagStatus", "bound", "macro"} <= set(item)
        assert item["bound"] is True and item["macro"]["id"] == item["actionId"]
        assert "types" in dictionary["facets"] and dictionary["facets"]["types"] and {"value", "count"} <= set(dictionary["facets"]["types"][0])
        assert dictionary["facets"]["modules"] == [{"value": "示例业务域", "count": 420}]
        assert {entry["value"] for entry in dictionary["facets"]["bindings"]} == {"bound", "only", "macroOnly"}

        for binding, expected in (("all", 420), ("bound", 327), ("only", 93), ("macroOnly", 0)):
            status, payload = api(base, "GET", f"/api/action-assets/dictionary?binding={binding}&limit=200")
            assert status == 200 and payload["total"] == expected and len(payload["items"]) == min(expected, 200), (binding, payload["total"], len(payload["items"]))
        status, payload = api(base, "GET", "/api/action-assets/dictionary?q=ACT-0001")
        assert status == 200 and payload["total"] == 1 and payload["items"][0]["actionId"] == "ACT-0001"
        status, payload = api(base, "GET", "/api/action-assets/dictionary?q=readById")
        assert status == 200 and payload["total"] == 0
        status, payload = api(base, "GET", "/api/action-assets/dictionary?q=SampleController")
        assert status == 200 and payload["total"] == 420
        status, payload = api(base, "GET", "/api/action-assets/dictionary?nature=" + urllib.parse.quote("读取/分析/导出") + "&limit=200")
        assert status == 200 and payload["total"] == 192
        assert all(row["nature"] == "读取/分析/导出" for row in payload["items"])
        status, payload = api(base, "GET", "/api/action-assets/dictionary?actionType=" + urllib.parse.quote("详情查询") + "&limit=200")
        assert status == 200 and 0 < payload["total"] < 420
        assert all(row["actionType"] == "详情查询" for row in payload["items"])
        status, payload = api(base, "GET", "/api/action-assets/dictionary?module=" + urllib.parse.quote("示例业务域") + "&limit=200")
        assert status == 200 and payload["total"] == 420
        status, payload = api(base, "GET", "/api/action-assets/dictionary?limit=10&offset=400")
        assert status == 200 and payload["total"] == 420 and len(payload["items"]) == 10 and payload["offset"] == 400
        first_page = api(base, "GET", "/api/action-assets/dictionary?limit=20&offset=0")[1]["items"]
        second_page = api(base, "GET", "/api/action-assets/dictionary?limit=20&offset=20")[1]["items"]
        assert not ({row["actionId"] for row in first_page} & {row["actionId"] for row in second_page})
        status, payload = api(base, "GET", "/api/action-assets/dictionary?q=no-such-action")
        assert status == 200 and payload["total"] == 0 and payload["items"] == []
        for bad_query in ("limit=0", "limit=201", "limit=abc", "offset=-1", "binding=bogus"):
            status, payload = api(base, "GET", "/api/action-assets/dictionary?" + bad_query)
            assert status == 400, (bad_query, status, payload)
    finally:
        stop_module_server(server, app)


# ---------------------------------------------------------------------------
# validation blocks and warnings
# ---------------------------------------------------------------------------

def test_validate_blocks_zip_layout_json_manifest_checksums_and_counts() -> None:
    for raw in (b"", b"not a zip", _sample_bytes()[:120]):
        result = _expect_invalid(raw, code="EMPTY_UPLOAD" if raw == b"" else "INVALID_ZIP")
        assert result["checks"][0]["status"] == "fail"

    slip = _build_zip({**_sample_files(), "../qa_zip_slip_probe.txt": b"x", "/qa_abs_probe.txt": b"y"})
    _expect_invalid(slip, "不安全", code="UNSAFE_ZIP_PATH")
    nested = _build_zip({**{f"pack/{name}": data for name, data in _sample_files().items()}, "pack/deep/evil.txt": b"z"})
    _expect_invalid(nested, "单层", code="INVALID_PACK_LAYOUT")
    wrapped = _build_zip({f"pack/{name}": data for name, data in _sample_files().items()})
    assert validate_action_pack_bytes(wrapped, "wrapped.zip")["valid"] is True
    bomb = _build_zip({**_sample_files(), "bomb.bin": b"0" * (2 * 1024 * 1024)})
    _expect_invalid(bomb, code="ZIP_BOMB_DETECTED")

    files = _sample_files()
    missing_modules = {key: value for key, value in files.items() if key != "modules.json"}
    result = _expect_invalid(_build_zip(missing_modules), "modules.json", code="MISSING_FILE")
    assert not any(item["code"] == "MACRO_MODULE_UNKNOWN" for item in result["errors"])
    missing_manifest = _build_zip({key: value for key, value in files.items() if key != "manifest.json"})
    _expect_invalid(missing_manifest, "manifest.json", code="MISSING_FILE")

    broken_json = dict(files)
    broken_json["macros.json"] = b"{not json"
    broken_json = _resign(broken_json, update_counts=False)
    result = _expect_invalid(_build_zip(broken_json), "macros.json", "JSON", code="INVALID_JSON")
    assert result["checks"][1]["status"] == "fail"

    _expect_invalid(modified_pack(lambda p: p["manifest"].__setitem__("schemaVersion", "2.0")), "schemaVersion", code="UNSUPPORTED_SCHEMA")
    _expect_invalid(modified_pack(lambda p: p["manifest"].__setitem__("kind", "other")), "kind", code="UNSUPPORTED_PACK_KIND")
    _expect_invalid(modified_pack(lambda p: p["manifest"].__setitem__("macroFormat", "bpmn")), "macroFormat", code="UNSUPPORTED_MACRO_FORMAT")
    _expect_invalid(modified_pack(lambda p: p["manifest"].__setitem__("defaultImportMode", "overwrite")), "defaultImportMode", code="UNSUPPORTED_IMPORT_MODE")
    _expect_invalid(modified_pack(lambda p: p["manifest"].__setitem__("restoreScope", ["actionLibrary", "modules", "macros"])), "restoreScope", code="UNSUPPORTED_RESTORE_SCOPE")
    _expect_invalid(modified_pack(lambda p: p["manifest"].__setitem__("restoreScope", ["actionLibrary", "modules", "macros", "scenarios", "accounts"])), "restoreScope", code="UNSUPPORTED_RESTORE_SCOPE")
    _expect_invalid(modified_pack(lambda p: p["manifest"].__setitem__("desensitized", False)), "desensitized", code="DESENSITIZATION_REQUIRED")
    _expect_invalid(modified_pack(lambda p: p["manifest"].pop("desensitized")), "desensitized", code="DESENSITIZATION_REQUIRED")
    _expect_invalid(modified_pack(lambda p: p["manifest"]["files"].pop("macros")), "files", "macros", code="INVALID_MANIFEST_FILES")
    _expect_invalid(modified_pack(lambda p: p["manifest"]["files"].__setitem__("macros", "../macros.json")), "files", code="INVALID_MANIFEST_FILES")
    for key in ("modules", "actions", "macros", "scenarios"):
        def bump(parsed, key=key):
            parsed["manifest"]["counts"][key] += 1
        _expect_invalid(modified_pack(bump, update_counts=False), "counts", "不一致", code="COUNT_MISMATCH")

    manifest = json.loads(files["manifest.json"])
    manifest["checksums"]["macros.json"] = "0" * 64
    tampered = dict(files)
    tampered["manifest.json"] = json.dumps(manifest, ensure_ascii=False).encode("utf-8")
    _expect_invalid(_build_zip(tampered), "macros.json", "校验和", code="CHECKSUM_MISMATCH")
    manifest = json.loads(files["manifest.json"])
    manifest["checksums"].pop("macros.json")
    tampered = dict(files)
    tampered["manifest.json"] = json.dumps(manifest, ensure_ascii=False).encode("utf-8")
    _expect_invalid(_build_zip(tampered), "checksums", "macros.json", code="INVALID_MANIFEST_CHECKSUMS")

    _expect_invalid(modified_pack(lambda p: p["modules"]["modules"][1].__setitem__("id", "module_a")), "重复", "module_a", code="DUPLICATE_MODULE_ID")
    _expect_invalid(modified_pack(lambda p: p["macros"]["macros"][1].__setitem__("id", "ACT-0001")), "重复", "ACT-0001", code="DUPLICATE_MACRO_ID")
    _expect_invalid(modified_pack(lambda p: p["scenarios"]["scenarios"][1].__setitem__("id", "daily-readonly")), "重复", "daily-readonly", code="DUPLICATE_SCENARIO_ID")
    _expect_invalid(modified_pack(lambda p: p["actions"]["actions"][1].__setitem__("action_id", "ACT-0001")), "重复", "ACT-0001", code="ACTION_LIBRARY_INVALID")
    _expect_invalid(modified_pack(lambda p: p["actions"]["actions"][1].__setitem__("action_key", p["actions"]["actions"][0]["action_key"])), "重复", "action_key", code="ACTION_LIBRARY_INVALID")
    _expect_invalid(modified_pack(lambda p: p["actions"]["totals"].__setitem__("action_entries", 419)), "totals", "action_entries", code="ACTION_LIBRARY_INVALID")
    _expect_invalid(modified_pack(lambda p: p["actions"]["actions"][0].__setitem__("action_type_code", "UNKNOWN_CODE")), "taxonomy", code="ACTION_LIBRARY_INVALID")


def test_validate_blocks_macro_references_scripts_and_write_guard() -> None:
    def macro_item(parsed, macro_id):
        return next(item for item in parsed["macros"]["macros"] if item["id"] == macro_id)

    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").pop("moduleId")), "moduleId", code="MACRO_MODULE_MISSING", macro_id="ACT-0001")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("moduleId", "module_missing")), "module_missing", "不存在", code="MACRO_MODULE_UNKNOWN", macro_id="ACT-0001")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("moduleId", "  ")), "moduleId", code="MACRO_MODULE_MISSING", macro_id="ACT-0001")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0041").__setitem__("moduleId", "module_a")), "moduleId", "写入宏", code="WRITE_MACRO_HAS_MODULE", macro_id="ACT-0041")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0041").__setitem__("requiresIsolation", False)), "requiresIsolation", "requiresConfirm", code="WRITE_MACRO_MISSING_ISOLATION", macro_id="ACT-0041")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0041").pop("requiresConfirm")), "requiresIsolation", "requiresConfirm", code="WRITE_MACRO_MISSING_ISOLATION", macro_id="ACT-0041")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("readOnly", False)), "readOnly", "一致", code="INVALID_MACRO_READONLY", macro_id="ACT-0001")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("kind", "delete")), "kind", code="INVALID_MACRO_KIND", macro_id="ACT-0001")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0041").__setitem__("batch", "G0")), "batch", "write", code="INVALID_MACRO_BATCH", macro_id="ACT-0041")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("script", "")), "不能为空", code="SCRIPT_EMPTY", macro_id="ACT-0001")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("script", "   \n  ")), "不能为空", code="SCRIPT_EMPTY", macro_id="ACT-0001")
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("script", 123)), "字符串", code="SCRIPT_TYPE", macro_id="ACT-0001")
    syntax_script = "await (async () => {\n  const broken = ;\n  return broken;\n})();"
    result = _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("script", syntax_script)), "ACT-0001", "语法", code="SCRIPT_SYNTAX", macro_id="ACT-0001")
    assert next(item for item in result["errors"] if item["code"] == "SCRIPT_SYNTAX")["line"] == 2
    write_syntax = "await (async () => {\n  await browser.goto(\"__WRITE_LAB_URL__\", 30000);\n  const broken = ;\n})();"
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0041").__setitem__("script", write_syntax)), "ACT-0041", "语法", code="SCRIPT_SYNTAX", macro_id="ACT-0041")

    forbidden_read = [
        ("fetch('https://app.example.invalid/exfil')", "fetch"),
        ("new XMLHttpRequest()", "网络"),
        ("new WebSocket('wss://x')", "网络"),
        ("navigator.sendBeacon('x')", "网络"),
        ("document.querySelector('a').click()", "click"),
        ("document.body.innerHTML = 'x'", "DOM"),
        ("document.body.textContent = 'x'", "DOM"),
        ("document.body.appendChild(node)", "DOM"),
        ("document.querySelector('a').setAttribute('x','y')", "元素"),
        ("input.value = 'x'", "元素"),
        ("el.classList.add('x')", "元素"),
        ("localStorage.getItem('x')", "存储"),
        ("sessionStorage.getItem('x')", "存储"),
        ("indexedDB.open('x')", "存储"),
        ("document.cookie", "Cookie"),
        ("require('fs')", "宿主"),
        ("process.exit(1)", "host"),
        ("await import('node:fs')", "宿主"),
        ("globalThis.fetch('x')", "宿主"),
        ("this.constructor.constructor('x')", "宿主"),
        ("new Function('return 1')", "宿主"),
        ("const a = __proto__;", "宿主"),
    ]
    for snippet, needle in forbidden_read:
        script = "await (async () => {\n  " + snippet + ";\n  return 'x';\n})();"
        result = _expect_invalid(modified_pack(lambda p, s=script: macro_item(p, "ACT-0001").__setitem__("script", s)), code="SCRIPT_FORBIDDEN", macro_id="ACT-0001", has_line=True)
        assert any(needle.lower() in item["message"].lower() or "禁止" in item["message"] or "只读" in item["message"] for item in result["errors"]), (snippet, result["errors"])
    read_interaction = [
        "await browser.click('#submit');",
        "await browser.dblclick('#x');",
        "await browser.select('#x','a');",
        "await browser.hover('#x');",
        "await browser.press('Delete');",
        "await browser.press('Enter');",
        "await browser.fill('#customerName', 'QA');",
        "await browser.dispatchEvent('click');",
        "await browser.submit('form');",
    ]
    for line in read_interaction:
        script = "await (async () => {\n  " + line + "\n})();"
        _expect_invalid(modified_pack(lambda p, s=script: macro_item(p, "ACT-0001").__setitem__("script", s)), code="SCRIPT_FORBIDDEN", macro_id="ACT-0001", has_line=True)
    for word in ("删除", "提交", "保存", "导出", "新建"):
        script = "await (async () => {\n  await browser.clickText('" + word + "');\n})();"
        _expect_invalid(modified_pack(lambda p, s=script: macro_item(p, "ACT-0001").__setitem__("script", s)), word, code="SCRIPT_FORBIDDEN", macro_id="ACT-0001", has_line=True)
    allowed_read = "await (async () => {\n  await browser.clickText('查询');\n  return 'ok';\n})();"
    assert validate_action_pack_bytes(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("script", allowed_read)), "ok.zip")["valid"] is True
    too_long = "await (async () => {\n" + "// " + "x" * 30050 + "\n})();"
    _expect_invalid(modified_pack(lambda p: macro_item(p, "ACT-0001").__setitem__("script", too_long)), "过长", macro_id="ACT-0001")

    write_bad_scripts = [
        "await (async () => {\n  await browser.goto('https://app.example.invalid/write', 30000);\n})();",
        "await (async () => {\n  await browser.goto('https://evil.example/write', 30000);\n})();",
        "await (async () => {\n  await browser.goto('https://example.com/other', 30000);\n})();",
        "await (async () => {\n  await browser.goto('http://127.0.0.1:9999/other', 30000);\n})();",
        "await (async () => {\n  await fetch('https://app.example.invalid/x');\n})();",
        "await (async () => {\n  const fs = require('fs');\n})();",
        "await (async () => {\n  process.exit(1);\n})();",
        "await (async () => {\n  document.body.innerHTML = 'x';\n})();",
        "await (async () => {\n  await browser.goto('__WRITE_LAB_URL__', 100);\n  document.body.innerHTML = 'x';\n})();",
    ]
    for script in write_bad_scripts:
        result = _expect_invalid(modified_pack(lambda p, s=script: macro_item(p, "ACT-0041").__setitem__("script", s)), code="SCRIPT_FORBIDDEN", macro_id="ACT-0041", has_line=True)
        assert any(keyword in result["errors"][0]["message"] for keyword in ("隔离", "write-lab", "禁止", "本机", "地址", "宿主")), result["errors"][0]
    local_write = "await (async () => {\n  await browser.goto('http://127.0.0.1:8765/write-lab', 30000);\n})();"
    assert validate_action_pack_bytes(modified_pack(lambda p: macro_item(p, "ACT-0041").__setitem__("script", local_write)), "ok.zip")["valid"] is True


def test_validate_warnings_macro_only_dictionary_only_and_review() -> None:
    def add_macro_only(parsed):
        parsed["macros"]["macros"].append({
            "id": "ACT-9001", "actionId": "ACT-9999", "moduleId": "module_a", "title": "仅宏探针",
            "description": "仅宏", "batch": "G0", "kind": "read", "readOnly": True, "method": "probe901",
            "calibrated": False, "review": False,
            "script": "await (async () => {\n  await browser.goto('https://app.example.invalid/api/sample/read-001', 30000);\n  return 'ok';\n})();",
        })
    data = modified_pack(add_macro_only)
    result = validate_action_pack_bytes(data, "macro-only.zip")
    assert result["valid"] is True, result["errors"]
    assert any(item["code"] == "MACRO_ONLY" and "仅宏" in item["message"] for item in result["warnings"])
    assert result["checks"][-1]["status"] == "pass"
    assert result["parsed"]["snapshot"]["macros"][-1]["id"] == "ACT-9001"

    def add_dictionary_only(parsed):
        library = parsed["actions"]
        new_action = json.loads(json.dumps(library["actions"][0]))
        new_action.update({
            "action_id": "ACT-9000", "action_name": "仅字典探针", "action_key": "probe9000::仅字典探针", "method": "probe9000",
        })
        library["actions"].append(new_action)
        library["totals"]["action_entries"] = len(library["actions"])
    result = validate_action_pack_bytes(modified_pack(add_dictionary_only), "dict-only.zip")
    assert result["valid"] is True, result["errors"]
    assert any(item["code"] == "DICTIONARY_ONLY" and "仅字典" in item["message"] for item in result["warnings"])

    sample = validate_action_pack_bytes(_sample_bytes(), "example-action-pack-v1.zip")
    assert sample["valid"] is True
    assert [check["status"] for check in sample["checks"]] == ["pass", "pass", "pass", "pass", "pass"]
    assert sample["errors"] == []
    warning_codes = {item["code"] for item in sample["warnings"]}
    assert {"MACRO_REVIEW", "DICTIONARY_ONLY"} <= warning_codes
    review_warning = next(item for item in sample["warnings"] if item["code"] == "MACRO_REVIEW")
    assert "6" in review_warning["message"]
    public_sample = {key: value for key, value in sample.items() if key != "parsed"}
    serialized_sample = json.dumps(public_sample, ensure_ascii=False)
    assert '"script":' not in serialized_sample and "await (async () =>" not in serialized_sample


def test_script_guard_units_and_fallback() -> None:
    checker = JsSyntaxChecker()
    result = checker.check([("ok", "await (async () => {\n  return 1;\n})();"), ("bad", "await (async () => {\n  const x = ;\n})();")])
    assert "ok" not in result and result["bad"]["line"] == 2
    fallback_checker = JsSyntaxChecker.__new__(JsSyntaxChecker)
    fallback_checker.node = None
    fallback = fallback_checker.check([("ok", "await (async () => { const x = 1; })();"), ("expr", "await (async () => { const x = ; })();"), ("str", "const s = 'abc;")])
    assert "ok" not in fallback
    assert fallback["expr"]["message"] and fallback["str"]["message"]
    assert check_js_syntax_fallback("const t = `a${1 + 2}b`; ok();") is None
    assert check_js_syntax_fallback("function f() { return /a(b/; }") is None
    assert check_js_syntax_fallback("const a = [1, 2;") is not None
    assert check_js_syntax_fallback("const o = { a: 1;") is not None
    assert check_js_syntax_fallback("/* unterminated") is not None
    assert readonly_script_problem("await (async () => {\n  await browser.goto('https://app.example.invalid/api/sample/read-001', 30000);\n  return 'ok';\n})();") is None
    assert "clickText" in (readonly_script_problem("await (async () => {\n  await browser.clickText('导出');\n})();") or "")
    assert "只读" in (readonly_script_problem("await (async () => {\n  fetch('https://app.example.invalid/x');\n})();") or "")
    assert write_script_problem("await (async () => {\n  await browser.goto('__WRITE_LAB_URL__', 30000);\n})();") is None
    assert write_script_problem("await (async () => {\n  await browser.goto('http://localhost:8765/write-lab', 30000);\n})();") is None
    assert write_script_problem("await (async () => {\n  await browser.goto('http://localhost:8765/other', 30000);\n})();") is not None
    assert write_script_problem("await (async () => {\n  await fetch('http://127.0.0.1:8765/write-lab');\n})();") is not None
    assert write_script_problem("await (async () => {\n  const fs = require('fs');\n})();") is not None


def test_diff_pure_helpers_replace_merge_and_counts() -> None:
    builtin = build_builtin_snapshot(None)
    builtin_runtime = ActionAssetRuntime(builtin, {"id": "v-builtin", "label": "内置", "kind": "builtin"})
    assert snapshot_counts(builtin) == {"actions": 0, "modules": 4, "macros": 327, "readonlyMacros": 161, "writeMacros": 166, "scenarios": 5}
    pack_result = validate_action_pack_bytes(_sample_bytes(), "x.zip")
    pack_snapshot = pack_result["parsed"]["snapshot"]
    merged = compute_action_asset_diff(builtin, pack_snapshot, "merge")
    replaced = compute_action_asset_diff(builtin, pack_snapshot, "replace_all")
    for mode_diff in (merged, replaced):
        overview = mode_diff["overview"]
        assert set(overview) == {"actions", "macros", "modules", "scenarios"}
        for key, row in overview.items():
            assert row["total"] == row["add"] + row["update"] + row["same"]
            changes = mode_diff["diff"][key]
            for change in ("add", "update", "same", "remove"):
                assert row[change] == sum(1 for item in changes if item["change"] == change)
        assert mode_diff["confirmation"]["removeCount"] == sum(row["remove"] for row in overview.values())
        assert mode_diff["confirmation"]["requiresRemovalConfirmation"] == (mode_diff["confirmation"]["removeCount"] > 0)
    assert all(row["remove"] == 0 for row in merged["overview"].values()) and merged["removed"] == []
    assert merged["overview"]["modules"]["total"] == 4
    assert replaced["overview"]["modules"]["remove"] == 0 and replaced["overview"]["modules"]["update"] == 4
    assert replaced["removed"] == []
    assert replaced["resultingSnapshot"]["modules"][0]["color"] == "blue"


# ---------------------------------------------------------------------------
# apply / preview / rollback / transaction / running tasks / modules
# ---------------------------------------------------------------------------

def test_apply_lifecycle_sample_pack_and_fault_injection(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        status, overview0 = api(base, "GET", "/api/action-assets")
        builtin_id = overview0["currentVersion"]["id"]
        runtime_file = app.runtime_file
        runtime_file.write_text(json.dumps({"maxBrowsers": 3}) + "\n", encoding="utf-8")
        runtime_hash = hashlib.sha256(runtime_file.read_bytes()).hexdigest()
        accounts_before = api(base, "GET", "/api/accounts")[1]
        policy_before = api(base, "GET", "/api/sim/settings")[1]

        raw = _sample_bytes()
        status, invalid = upload_pack(base, raw[:100])
        assert status == 200 and invalid["valid"] is False
        status, rejected_preview = api(base, "GET", f"/api/action-assets/import/{invalid['uploadId']}/preview")
        assert status == 422 and rejected_preview["error"]["code"] == "VALIDATION_BLOCKED"
        status, rejected_apply = apply_upload(base, invalid["uploadId"])
        assert status == 422 and rejected_apply["error"]["code"] == "VALIDATION_BLOCKED"
        assert api(base, "GET", "/api/action-assets/versions")[1]["versions"] == overview0["versions"]

        status, validated = upload_pack(base, raw, "../../example-action-pack-v1.zip")
        assert status == 200 and validated["valid"] is True, validated.get("errors")
        upload_id = validated["uploadId"]
        assert upload_id.startswith("up-") and validated["pack"]["filename"] == "example-action-pack-v1.zip"
        assert validated["pack"]["sha256"] == hashlib.sha256(raw).hexdigest()
        assert validated["pack"]["sizeBytes"] == len(raw) and validated["pack"]["desensitized"] is True
        assert validated["pack"]["defaultImportMode"] == "replace_all"
        assert validated["pack"]["counts"] == {"modules": 4, "actions": 420, "macros": 327, "scenarios": 5}
        assert [check["status"] for check in validated["checks"]] == ["pass", "pass", "pass", "pass", "pass"]
        serialized_validated = json.dumps(validated, ensure_ascii=False)
        assert '"script":' not in serialized_validated and "await (async () =>" not in serialized_validated
        assert str(tmp_path) not in serialized_validated

        status, preview = api(base, "GET", f"/api/action-assets/import/{upload_id}/preview")
        assert status == 200 and preview["mode"] == "replace_all" and preview["canApply"] is True
        assert preview["overview"]["actions"] == {"add": 0, "update": 0, "same": 420, "remove": 0, "total": 420}
        assert preview["overview"]["macros"] == {"add": 0, "update": 0, "same": 327, "remove": 0, "total": 327}
        assert preview["overview"]["modules"] == {"add": 0, "update": 4, "same": 0, "remove": 0, "total": 4}
        assert preview["overview"]["scenarios"] == {"add": 0, "update": 0, "same": 5, "remove": 0, "total": 5}
        assert len(preview["diff"]["actions"]) == 420 and len(preview["diff"]["macros"]) == 327 and len(preview["diff"]["modules"]) == 4 and len(preview["diff"]["scenarios"]) == 5
        assert preview["removed"] == [] and preview["confirmation"] == {"requiresRemovalConfirmation": False, "removeCount": 0}
        assert all(item["change"] == "same" for item in preview["diff"]["macros"])
        module_diff = {item["id"]: item for item in preview["diff"]["modules"]}
        assert module_diff["module_a"]["summary"] == "说明更新" and module_diff["module_a"]["macroCount"] == 44
        status, merge_preview = api(base, "GET", f"/api/action-assets/import/{upload_id}/preview?mode=merge")
        assert status == 200 and merge_preview["mode"] == "merge" and all(row["remove"] == 0 for row in merge_preview["overview"].values())
        status, bad_mode = api(base, "GET", f"/api/action-assets/import/{upload_id}/preview?mode=drop_all")
        assert status == 400 and bad_mode["error"]["code"] == "INVALID_IMPORT_MODE"
        status, expired = api(base, "GET", "/api/action-assets/import/up-missing/preview")
        assert status == 404 and expired["error"]["code"] == "UPLOAD_EXPIRED"

        status, err = apply_upload(base, upload_id, confirmed=False)
        assert status == 422 and err["error"]["code"] == "DESENSITIZATION_CONFIRMATION_REQUIRED"
        status, err = api(base, "POST", f"/api/action-assets/import/{upload_id}/apply", {"mode": "bogus", "confirmedDesensitized": True})
        assert status == 400
        assert api(base, "GET", f"/api/action-assets/import/{upload_id}/preview")[0] == 200
        assert api(base, "GET", "/api/action-assets/versions")[1]["currentVersionId"] == builtin_id

        original_insert = app.assets._insert_version
        def boom(*args, **kwargs):
            raise RuntimeError("injected version insert failure")
        monkeypatch.setattr(app.assets, "_insert_version", boom)
        status, failed = apply_upload(base, upload_id)
        assert status == 500 and failed["error"]["code"] == "IMPORT_FAILED"
        assert api(base, "GET", "/api/action-assets/versions")[1]["currentVersionId"] == builtin_id
        assert len(api(base, "GET", "/api/action-assets/versions")[1]["versions"]) == 1
        assert api(base, "GET", "/api/action-assets/import/" + upload_id + "/preview")[0] == 200
        monkeypatch.setattr(app.assets, "_insert_version", original_insert)

        status, applied = apply_upload(base, upload_id)
        assert status == 200, applied
        version = applied["version"]
        assert version["kind"] == "import" and version["mode"] == "replace_all"
        assert version["undoTargetVersionId"] == builtin_id and applied["undoTargetVersionId"] == builtin_id
        assert version["packId"] == "sample-sanitized-pack" and version["packName"] == "脱敏示例动作包" and version["packVersion"] == "1.0.0"
        assert version["label"] == "脱敏示例动作包 v1.0.0"
        assert version["counts"] == {"actions": 420, "modules": 4, "macros": 327, "readonlyMacros": 161, "writeMacros": 166, "scenarios": 5}
        assert applied["counts"] == version["counts"] and applied["mode"] == "replace_all" and applied["message"] == "导入完成"
        assert applied["importedAt"] == version["createdAt"]
        status, overview1 = api(base, "GET", "/api/action-assets")
        assert overview1["currentVersion"]["id"] == version["id"]
        status, versions = api(base, "GET", "/api/action-assets/versions")
        assert versions["currentVersionId"] == version["id"] and len(versions["versions"]) == 2
        by_id = {item["id"]: item for item in versions["versions"]}
        assert by_id[builtin_id]["isUndoTarget"] is True and by_id[version["id"]]["isCurrent"] is True
        assert by_id[builtin_id]["undoTargetVersionId"] is None and by_id[version["id"]]["undoTargetVersionId"] == builtin_id
        status, gone = api(base, "GET", f"/api/action-assets/import/{upload_id}/preview")
        assert status == 404 and gone["error"]["code"] == "UPLOAD_EXPIRED"
        assert apply_upload(base, upload_id)[0] in (404, 409)

        status, catalog = api(base, "GET", "/api/sim/catalog")
        assert catalog["assetVersion"]["id"] == version["id"] and len(catalog["macros"]["enabled"]) == 161
        assert overview1["dictionarySummary"] == {"total": 420, "bound": 327, "onlyDictionary": 93, "macroOnly": 0}
        assert hashlib.sha256(runtime_file.read_bytes()).hexdigest() == runtime_hash
        assert api(base, "GET", "/api/accounts")[1] == accounts_before
        assert api(base, "GET", "/api/sim/settings")[1] == policy_before

        # repeated import of the identical pack is a no-op diff that still creates a new version
        status, validated2 = upload_pack(base, raw)
        status, preview2 = api(base, "GET", f"/api/action-assets/import/{validated2['uploadId']}/preview")
        assert status == 200 and preview2["removed"] == []
        for key, row in preview2["overview"].items():
            assert row["add"] == 0 and row["update"] == 0 and row["remove"] == 0, (key, row)
        assert preview2["overview"]["actions"]["same"] == 420 and preview2["overview"]["macros"]["same"] == 327
        assert preview2["overview"]["modules"]["same"] == 4 and preview2["overview"]["scenarios"]["same"] == 5
        status, applied2 = apply_upload(base, validated2["uploadId"])
        assert status == 200 and applied2["version"]["id"] != version["id"]
        assert applied2["version"]["counts"] == version["counts"]
    finally:
        stop_module_server(server, app)


def test_replace_all_versus_merge_removal_and_confirmation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        status, created = api(base, "POST", "/api/action-assets/modules", {"name": "本地模块 E", "description": "本地", "color": "green", "id": "module_local_e"})
        assert status == 201
        def drop_scenario(parsed):
            parsed["scenarios"]["scenarios"] = [item for item in parsed["scenarios"]["scenarios"] if item["id"] != "light-longtail"]
        variant = modified_pack(drop_scenario)
        status, validated = upload_pack(base, variant)
        assert status == 200 and validated["valid"] is True, validated.get("errors")
        upload_id = validated["uploadId"]

        status, preview = api(base, "GET", f"/api/action-assets/import/{upload_id}/preview?mode=replace_all")
        assert status == 200
        overview = preview["overview"]
        assert overview["modules"]["remove"] == 1 and overview["scenarios"]["remove"] == 1
        assert overview["modules"]["total"] == 4 and overview["scenarios"]["total"] == 4
        removed_keys = {(item["assetType"], item["id"]) for item in preview["removed"]}
        assert ("module", "module_local_e") in removed_keys and ("scenario", "light-longtail") in removed_keys
        assert preview["confirmation"] == {"requiresRemovalConfirmation": True, "removeCount": 2}
        assert any(item["code"] == "LOCAL_ITEMS_REMOVED" for item in preview["warnings"])
        diff_module = next(item for item in preview["diff"]["modules"] if item["id"] == "module_local_e")
        assert diff_module["change"] == "remove"
        diff_scenario = next(item for item in preview["diff"]["scenarios"] if item["id"] == "light-longtail")
        assert diff_scenario["change"] == "remove"

        status, preview_merge = api(base, "GET", f"/api/action-assets/import/{upload_id}/preview?mode=merge")
        assert status == 200 and preview_merge["mode"] == "merge"
        assert all(row["remove"] == 0 for row in preview_merge["overview"].values())
        assert preview_merge["removed"] == [] and preview_merge["confirmation"] == {"requiresRemovalConfirmation": False, "removeCount": 0}
        assert preview_merge["overview"]["modules"]["total"] == 5 and preview_merge["overview"]["scenarios"]["total"] == 5
        merge_module = next(item for item in preview_merge["diff"]["modules"] if item["id"] == "module_local_e")
        assert merge_module["change"] == "same" and merge_module["summary"] == "本地保留（合并模式）"
        merge_scenario = next(item for item in preview_merge["diff"]["scenarios"] if item["id"] == "light-longtail")
        assert merge_scenario["change"] == "same"

        status, err = apply_upload(base, upload_id, confirm_removals=False)
        assert status == 422 and err["error"]["code"] == "REMOVAL_CONFIRMATION_REQUIRED"
        versions_before = api(base, "GET", "/api/action-assets/versions")[1]["versions"]
        assert len(versions_before) == 1
        assert api(base, "GET", "/api/action-assets/import/" + upload_id + "/preview")[0] == 200

        status, merged = apply_upload(base, upload_id, mode="merge", confirm_removals=False)
        assert status == 200 and merged["version"]["mode"] == "merge"
        status, overview_merge = api(base, "GET", "/api/action-assets")
        assert overview_merge["currentVersion"]["counts"]["modules"] == 5 and overview_merge["currentVersion"]["counts"]["scenarios"] == 5
        assert "module_local_e" in {item["id"] for item in overview_merge["modules"]}
        assert "light-longtail" in {item["id"] for item in overview_merge["scenarios"]}

        status, validated2 = upload_pack(base, variant)
        status, preview2 = api(base, "GET", f"/api/action-assets/import/{validated2['uploadId']}/preview?mode=replace_all")
        assert status == 200 and preview2["confirmation"] == {"requiresRemovalConfirmation": True, "removeCount": 2}
        status, err = apply_upload(base, validated2["uploadId"], confirm_removals=False)
        assert status == 422 and err["error"]["code"] == "REMOVAL_CONFIRMATION_REQUIRED"
        status, replaced = apply_upload(base, validated2["uploadId"], confirm_removals=True)
        assert status == 200 and replaced["version"]["mode"] == "replace_all"
        status, overview_final = api(base, "GET", "/api/action-assets")
        assert overview_final["currentVersion"]["counts"]["modules"] == 4 and overview_final["currentVersion"]["counts"]["scenarios"] == 4
        assert "module_local_e" not in {item["id"] for item in overview_final["modules"]}
        assert "light-longtail" not in {item["id"] for item in overview_final["scenarios"]}
        assert [item["id"] for item in overview_final["modules"]] == ["module_a", "module_b", "module_c", "module_d"]
    finally:
        stop_module_server(server, app)


def test_upload_expiry_empty_body_and_oversize_413(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        status, empty = upload_pack(base, b"")
        assert status == 200 and empty["valid"] is False and empty["checks"][0]["status"] == "fail"
        status, text = upload_pack(base, b"not a zip at all")
        assert status == 200 and text["valid"] is False and any(item["code"] == "INVALID_ZIP" for item in text["errors"])
        assert str(tmp_path) not in json.dumps(empty, ensure_ascii=False) + json.dumps(text, ensure_ascii=False)

        status, header_attack = upload_pack(base, _sample_bytes(), "../../qa-evil%0d%0a名称..zip")
        assert status == 200
        filename = header_attack["pack"]["filename"]
        assert "/" not in filename and "\\" not in filename and "\r" not in filename and "\n" not in filename and ".." not in filename

        raw_socket = socket.create_connection(("127.0.0.1", server.server_address[1]), timeout=5)
        try:
            raw_socket.sendall(
                b"POST /api/action-assets/import/validate HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/zip\r\nContent-Length: "
                + str(MAX_UPLOAD_BYTES + 1).encode("ascii") + b"\r\nConnection: close\r\n\r\n"
            )
            chunks = []
            while True:
                chunk = raw_socket.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
        finally:
            raw_socket.close()
        response = b"".join(chunks).decode("utf-8", errors="replace")
        assert response.startswith("HTTP/1.1 413") or response.startswith("HTTP/1.0 413"), response[:200]
        body = response.split("\r\n\r\n", 1)[1]
        payload = json.loads(body)
        assert payload["error"]["code"] == "BODY_TOO_LARGE" and "64 MiB" in payload["error"]["message"]

        app.assets.upload_ttl_seconds = 0.08
        status, validated = upload_pack(base, _sample_bytes())
        assert status == 200 and validated["valid"] is True
        time.sleep(0.2)
        status, expired = api(base, "GET", f"/api/action-assets/import/{validated['uploadId']}/preview")
        assert status == 404 and expired["error"]["code"] == "UPLOAD_EXPIRED"
        status, expired_apply = apply_upload(base, validated["uploadId"])
        assert status == 404 and expired_apply["error"]["code"] == "UPLOAD_EXPIRED"
    finally:
        stop_module_server(server, app)


def test_samples_and_format_endpoints(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        request = urllib.request.Request(base + "/api/action-assets/sample")
        with urllib.request.urlopen(request, timeout=10) as response:
            body = response.read()
            assert response.status == 200
            assert response.headers.get("Content-Type", "").startswith("application/zip")
            assert "attachment" in (response.headers.get("Content-Disposition") or "")
            assert "example-action-pack-v1.zip" in (response.headers.get("Content-Disposition") or "")
        assert body == _sample_bytes()
        assert validate_action_pack_bytes(body, "example-action-pack-v1.zip")["valid"] is True
        status, info = api(base, "GET", "/api/action-assets/format")
        assert status == 200 and info["schemaVersion"] == "1.0" and info["kind"] == "test-assistant-action-pack"
        assert len(info["files"]) == 5 and {item["file"] for item in info["files"]} == {"manifest.json", "modules.json", "action-library.json", "macros.json", "scenarios.json"}
        assert info["limits"]["uploadMaxBytes"] == 67108864
        assert info["sampleArchive"]["url"] == "/api/action-assets/sample"
        assert str(tmp_path) not in json.dumps(info, ensure_ascii=False)
    finally:
        stop_module_server(server, app)


def test_module_crud_move_confirmation_order_delete_and_runtime_effect(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        version_before = api(base, "GET", "/api/action-assets")[1]["currentVersion"]["id"]
        status, created = api(base, "POST", "/api/action-assets/modules", {"name": "自动标识模块"})
        assert status == 201
        module = created["module"]
        assert re.fullmatch(r"module_[0-9a-f]{8}", module["id"])
        assert module["name"] == "自动标识模块" and module["color"] == "blue" and module["description"] == ""
        assert module["order"] == 5 and module["macroIds"] == [] and module["calibratedCount"] == 0 and module["reviewCount"] == 0
        auto_id = module["id"]
        assert api(base, "GET", "/api/action-assets")[1]["currentVersion"]["id"] == version_before
        assert api(base, "DELETE", f"/api/action-assets/modules/{auto_id}")[0] == 200
        assert api(base, "DELETE", f"/api/action-assets/modules/{auto_id}")[0] == 404

        for bad_name in ("", "   ", "x" * 61, 123):
            status, _ = api(base, "POST", "/api/action-assets/modules", {"name": bad_name})
            assert status == 400, bad_name
        status, _ = api(base, "POST", "/api/action-assets/modules", {"name": "x"})
        assert status == 201 and api(base, "DELETE", "/api/action-assets/modules/" + _[ "module"]["id"])[0] == 200
        status, ok60 = api(base, "POST", "/api/action-assets/modules", {"name": "n" * 60})
        assert status == 201 and api(base, "DELETE", "/api/action-assets/modules/" + ok60["module"]["id"])[0] == 200
        for bad_id in ("Bad-Id", "1abc", "a", "x" * 41):
            status, _ = api(base, "POST", "/api/action-assets/modules", {"name": "坏 ID", "id": bad_id})
            assert status == 400, bad_id
        status, _ = api(base, "POST", "/api/action-assets/modules", {"name": "坏颜色", "color": "rainbow"})
        assert status == 400
        for color in ("blue", "teal", "purple", "orange", "green", "pink"):
            status, result = api(base, "POST", "/api/action-assets/modules", {"name": "颜色 " + color, "color": color})
            assert status == 201 and result["module"]["color"] == color
            api(base, "DELETE", "/api/action-assets/modules/" + result["module"]["id"])
        status, target = api(base, "POST", "/api/action-assets/modules", {"name": "QA 目标模块", "description": "目标", "color": "teal", "id": "qa_mod_target"})
        assert status == 201 and target["module"]["id"] == "qa_mod_target" and target["module"]["description"] == "目标" and target["module"]["order"] == 5
        status, duplicate = api(base, "POST", "/api/action-assets/modules", {"name": "重复", "id": "qa_mod_target"})
        assert status == 409 and duplicate["error"]["code"] == "MODULE_EXISTS"

        status, updated = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"name": "QA 目标模块（改）", "description": "已改", "color": "purple", "id": "qa_renamed_id", "accounts": ["alice"], "userIds": ["alice"], "concurrency": 4})
        assert status == 200 and updated["module"]["name"] == "QA 目标模块（改）" and updated["module"]["id"] == "qa_mod_target" and updated["module"]["color"] == "purple"
        assert not ({"accounts", "userIds", "concurrency"} & set(updated["module"]))
        status, overview = api(base, "GET", "/api/action-assets")
        assert any(item["id"] == "qa_mod_target" and item["name"] == "QA 目标模块（改）" for item in overview["modules"])
        assert api(base, "GET", "/api/sim/catalog")[1]["modules"][-1]["name"] == "QA 目标模块（改）"
        assert api(base, "GET", "/api/action-assets")[1]["currentVersion"]["id"] == version_before
        assert api(base, "PUT", "/api/action-assets/modules/no_such", {"name": "x"})[0] == 404
        assert api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"name": ""})[0] == 400
        assert api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": "ACT-0002"})[0] == 400
        status, bad_write = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": ["ACT-0041"]})
        assert status == 400 and bad_write["error"]["code"] == "INVALID_MODULE_MACROS" and "写入宏" in bad_write["error"]["message"]
        status, bad_unknown = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": ["ACT-9999"]})
        assert status == 400 and "不存在" in bad_unknown["error"]["message"]

        status, move_err = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": ["ACT-0002"]})
        assert status == 409 and move_err["error"]["code"] == "MACRO_MOVE_CONFIRMATION_REQUIRED"
        assert "模块 A" in move_err["error"]["message"] and "QA 目标模块（改）" in move_err["error"]["message"]
        overview_mid = api(base, "GET", "/api/action-assets")[1]
        assert next(m for m in overview_mid["macros"] if m["id"] == "ACT-0002")["moduleId"] == "module_a"
        status, moved = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": ["ACT-0002", "ACT-0002"], "confirmMoves": True})
        assert status == 200 and moved["module"]["macroIds"] == ["ACT-0002"] and moved["module"]["calibratedCount"] == 1
        overview_moved = api(base, "GET", "/api/action-assets")[1]
        modules_by_id = {item["id"]: item for item in overview_moved["modules"]}
        assert "ACT-0002" not in modules_by_id["module_a"]["macroIds"] and "ACT-0002" in modules_by_id["qa_mod_target"]["macroIds"]
        macro_moved = next(item for item in overview_moved["macros"] if item["id"] == "ACT-0002")
        assert macro_moved["moduleId"] == "qa_mod_target" and macro_moved["moduleName"] == "QA 目标模块（改）"
        catalog_moved = api(base, "GET", "/api/sim/catalog")[1]
        enabled_moved = {item["id"]: item for item in catalog_moved["macros"]["enabled"]}
        assert enabled_moved["ACT-0002"]["licenseModuleId"] == "qa_mod_target" and enabled_moved["ACT-0002"]["licenseModule"] == "QA 目标模块（改）"
        assert next(item for item in catalog_moved["modules"] if item["id"] == "qa_mod_target")["macroIds"] == ["ACT-0002"]

        status, unassigned = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": []})
        assert status == 200 and unassigned["module"]["macroIds"] == []
        overview_unassigned = api(base, "GET", "/api/action-assets")[1]
        macro_unassigned = next(item for item in overview_unassigned["macros"] if item["id"] == "ACT-0002")
        assert macro_unassigned["moduleId"] == "" and macro_unassigned["moduleName"] == "" and macro_unassigned["actionBound"] is True
        assert all("ACT-0002" not in module["macroIds"] for module in overview_unassigned["modules"])
        catalog_unassigned = api(base, "GET", "/api/sim/catalog")[1]
        assert any(item["id"] == "ACT-0002" for item in catalog_unassigned["macros"]["enabled"])
        unassigned_detail = api(base, "GET", "/api/action-assets/macros/ACT-0002")[1]["macro"]
        assert unassigned_detail["moduleId"] == "" and unassigned_detail["moduleName"] == ""
        status, readd = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": ["ACT-0002"]})
        assert status == 200 and readd["module"]["macroIds"] == ["ACT-0002"]

        status, multi = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": ["ACT-0002", "ACT-0005"], "confirmMoves": True})
        assert status == 200 and multi["module"]["macroIds"] == ["ACT-0002", "ACT-0005"]
        status, omitted = api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": ["ACT-0002"]})
        assert status == 200 and omitted["module"]["macroIds"] == ["ACT-0002"]
        assert next(item for item in api(base, "GET", "/api/action-assets")[1]["macros"] if item["id"] == "ACT-0005")["moduleId"] == ""

        status, protected = api(base, "DELETE", "/api/action-assets/modules/qa_mod_target")
        assert status == 409 and protected["error"]["code"] == "MODULE_HAS_MACROS" and "1" in protected["error"]["message"]
        assert api(base, "PUT", "/api/action-assets/modules/qa_mod_target", {"macroIds": []})[0] == 200
        status, deleted = api(base, "DELETE", "/api/action-assets/modules/qa_mod_target")
        assert status == 200 and deleted == {"deleted": True}
        assert api(base, "DELETE", "/api/action-assets/modules/qa_mod_target")[0] == 404

        original_ids = [module["id"] for module in api(base, "GET", "/api/action-assets")[1]["modules"]]
        reversed_ids = list(reversed(original_ids))
        status, reordered = api(base, "PUT", "/api/action-assets/modules/order", {"moduleIds": reversed_ids})
        assert status == 200 and [item["id"] for item in reordered["modules"]] == reversed_ids
        assert [item["order"] for item in reordered["modules"]] == [1, 2, 3, 4]
        assert [item["id"] for item in api(base, "GET", "/api/action-assets")[1]["modules"]] == reversed_ids
        assert [item["id"] for item in api(base, "GET", "/api/sim/catalog")[1]["modules"]] == reversed_ids
        for bad_order in ({"moduleIds": reversed_ids[:-1]}, {"moduleIds": ["module_a", "module_a", "module_b", "module_c"]}, {"moduleIds": ["module_a", "module_b", "module_c", "bogus"]}, {"moduleIds": []}, {}):
            status, err = api(base, "PUT", "/api/action-assets/modules/order", bad_order)
            assert status == 400 and err["error"]["code"] == "INVALID_MODULE_ORDER", bad_order
        assert [item["id"] for item in api(base, "GET", "/api/action-assets")[1]["modules"]] == reversed_ids
        status, restored_order = api(base, "PUT", "/api/action-assets/modules/order", {"moduleIds": original_ids})
        assert status == 200 and [item["id"] for item in restored_order["modules"]] == original_ids
        assert api(base, "GET", "/api/action-assets")[1]["currentVersion"]["id"] == version_before

        # new module is usable by module-mode simulation immediately
        status, run = api(base, "POST", "/api/action-assets/modules", {"name": "运行模块", "id": "qa_run_module"})
        assert status == 201
        status, moved = api(base, "PUT", "/api/action-assets/modules/qa_run_module", {"macroIds": ["ACT-0005"], "confirmMoves": True})
        assert status == 200
        status, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 1,
            "modules": [{"moduleId": "qa_run_module", "macroIds": ["ACT-0005"], "userIds": ["alice", "bob"], "concurrency": 1}],
        })
        assert status == 202, started
        assert started["config"]["modules"][0]["moduleId"] == "qa_run_module" and started["config"]["modules"][0]["macroIds"] == ["ACT-0005"]
        wait_for(lambda: api(base, "GET", "/api/sim/runs/" + started["id"])[1]["status"] in {"completed", "failed", "stopped"}, timeout=8)
    finally:
        stop_module_server(server, app)


def test_import_v11_diff_runtime_execution_rollback_and_history_immutability(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        builtin_id = api(base, "GET", "/api/action-assets")[1]["currentVersion"]["id"]

        def probe(parsed):
            parsed["modules"]["modules"][0]["description"] = "示例功能模块 v1.1（脱敏）"
            parsed["modules"]["modules"][1]["description"] = "示例功能模块 v1.1（脱敏）"
            macro = next(item for item in parsed["macros"]["macros"] if item["id"] == "ACT-0001")
            macro["title"] = "只读探针 001（更新）"
            macro["description"] = "探针说明（更新）"
            macro["script"] = macro["script"].rstrip("\n") + "\n// PROBE_MARKER_V11\n"
            action = next(item for item in parsed["actions"]["actions"] if item["action_id"] == "ACT-0001")
            action["action_name"] = "通用只读动作 001（改名）"
            scenario = next(item for item in parsed["scenarios"]["scenarios"] if item["id"] == "daily-readonly")
            scenario["macroIds"] = ["ACT-0001", "ACT-0004", "ACT-0002"]
        probe_zip = modified_pack(probe)
        status, validated = upload_pack(base, probe_zip, "v1.1.0-probe.zip")
        assert status == 200 and validated["valid"] is True, validated.get("errors")
        upload_id = validated["uploadId"]
        status, preview = api(base, "GET", f"/api/action-assets/import/{upload_id}/preview")
        assert status == 200
        overview = preview["overview"]
        assert overview["actions"] == {"add": 0, "update": 1, "same": 419, "remove": 0, "total": 420}
        assert overview["macros"] == {"add": 0, "update": 1, "same": 326, "remove": 0, "total": 327}
        assert overview["modules"] == {"add": 0, "update": 4, "same": 0, "remove": 0, "total": 4}
        assert overview["scenarios"] == {"add": 0, "update": 1, "same": 4, "remove": 0, "total": 5}
        for row in overview.values():
            assert row["total"] == row["add"] + row["update"] + row["same"]
        changed_actions = [item for item in preview["diff"]["actions"] if item["change"] != "same"]
        assert len(changed_actions) == 1 and changed_actions[0]["id"] == "ACT-0001" and changed_actions[0]["details"] == ["action_name"]
        action_diff = changed_actions[0]
        assert action_diff["summary"] == "动作条目更新"
        changed_macros = [item for item in preview["diff"]["macros"] if item["change"] != "same"]
        assert len(changed_macros) == 1
        macro_diff = changed_macros[0]
        assert macro_diff["id"] == "ACT-0001" and macro_diff["change"] == "update"
        assert "脚本更新 +1 / -0 行" in macro_diff["summary"] and "标题" in macro_diff["summary"] and "说明" in macro_diff["summary"]
        assert macro_diff["scriptDiff"]["added"] == 1 and macro_diff["scriptDiff"]["removed"] == 0
        assert macro_diff["scriptDiff"]["lines"] == [{"type": "add", "text": "// PROBE_MARKER_V11"}]
        assert all("scriptDiff" not in item for item in preview["diff"]["macros"] if item["change"] == "same")
        changed_modules = {item["id"]: item for item in preview["diff"]["modules"] if item["change"] != "same"}
        assert {"module_a", "module_b"} <= set(changed_modules)
        assert changed_modules["module_a"]["summary"] == "说明更新" and changed_modules["module_a"]["macroCount"] == 44
        assert changed_modules["module_b"]["summary"] == "说明更新" and changed_modules["module_b"]["macroCount"] == 27
        changed_scenarios = [item for item in preview["diff"]["scenarios"] if item["change"] != "same"]
        assert len(changed_scenarios) == 1 and changed_scenarios[0]["id"] == "daily-readonly"
        assert "场景宏集合更新（3 个宏）" in changed_scenarios[0]["summary"]
        assert preview["removed"] == [] and preview["confirmation"]["removeCount"] == 0

        status, applied = apply_upload(base, upload_id)
        assert status == 200, applied
        v2 = applied["version"]["id"]
        assert applied["version"]["kind"] == "import" and applied["version"]["undoTargetVersionId"] == builtin_id
        status, overview2 = api(base, "GET", "/api/action-assets")
        assert overview2["currentVersion"]["id"] == v2
        detail = api(base, "GET", "/api/action-assets/macros/ACT-0001")[1]["macro"]
        assert detail["title"] == "只读探针 001（更新）" and "PROBE_MARKER_V11" in detail["script"]
        assert detail["sourceVersion"] == v2
        dictionary = api(base, "GET", "/api/action-assets/dictionary?q=ACT-0001")[1]
        assert dictionary["items"][0]["actionName"] == "通用只读动作 001（改名）"
        catalog = api(base, "GET", "/api/sim/catalog")[1]
        assert catalog["assetVersion"]["id"] == v2
        enabled = {item["id"]: item for item in catalog["macros"]["enabled"]}
        assert enabled["ACT-0001"]["title"] == "只读探针 001（更新）"
        daily = next(item for item in catalog["scenarios"] if item["id"] == "daily-readonly")
        assert daily["macroCount"] == 3 and daily["macroIds"] == ["ACT-0001", "ACT-0004", "ACT-0002"]

        status, renamed = api(base, "PUT", "/api/action-assets/modules/module_a", {"name": "模块 A（V2 改名）"})
        assert status == 200 and renamed["module"]["name"] == "模块 A（V2 改名）"
        overview_renamed = api(base, "GET", "/api/action-assets")[1]
        assert overview_renamed["currentVersion"]["id"] == v2
        assert next(item for item in overview_renamed["modules"] if item["id"] == "module_a")["name"] == "模块 A（V2 改名）"
        assert next(item for item in api(base, "GET", "/api/sim/catalog")[1]["modules"] if item["id"] == "module_a")["name"] == "模块 A（V2 改名）"

        status, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 11,
            "userIds": ["alice"], "macroIds": ["ACT-0001"],
        })
        assert status == 202, started
        sim_id = started["id"]
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=10)
        assert final["status"] == "completed", final
        assert final["config"]["assetVersion"]["id"] == v2
        assert final["config"]["macroIds"] == ["ACT-0001"]
        stored_config = json.loads(app.store.get_simulation(sim_id)["run"]["config_json"])
        assert stored_config["scenario"]["macroIds"] == ["ACT-0001", "ACT-0004", "ACT-0002"]
        assert stored_config["scenario"]["macroCount"] == 3
        assert final["metrics"]["completedSteps"] >= 1 and final["metrics"]["failedSteps"] == 0
        assert final["macroRows"] and any(row["id"] == "ACT-0001" and row["title"] == "只读探针 001（更新）" for row in final["macroRows"])
        executed = [str(params.get("code") or "") for method, params in app.worker.calls if method == "repl.eval"]
        assert any("PROBE_MARKER_V11" in code for code in executed)

        status, restored = api(base, "POST", f"/api/action-assets/versions/{builtin_id}/restore", {})
        assert status == 200, restored
        v3 = restored["version"]["id"]
        assert restored["version"]["kind"] == "rollback" and restored["version"]["undoTargetVersionId"] is None
        assert restored["restoredFrom"] == builtin_id
        status, overview3 = api(base, "GET", "/api/action-assets")
        assert overview3["currentVersion"]["id"] == v3 and overview3["currentVersion"]["kind"] == "rollback"
        assert next(item for item in overview3["modules"] if item["id"] == "module_a")["name"] == "模块 A"
        old_detail = api(base, "GET", "/api/action-assets/macros/ACT-0001")[1]["macro"]
        assert old_detail["title"] == "通用只读动作 001" and "PROBE_MARKER_V11" not in old_detail["script"]
        old_catalog = api(base, "GET", "/api/sim/catalog")[1]
        assert old_catalog["assetVersion"]["id"] == v3
        assert next(item for item in old_catalog["scenarios"] if item["id"] == "daily-readonly")["macroCount"] == 161
        assert {item["id"]: item for item in old_catalog["macros"]["enabled"]}["ACT-0001"]["title"] == "通用只读动作 001"

        status, restored_v2 = api(base, "POST", f"/api/action-assets/versions/{v2}/restore", {})
        assert status == 200, restored_v2
        v4 = restored_v2["version"]["id"]
        assert restored_v2["version"]["kind"] == "rollback" and restored_v2["version"]["undoTargetVersionId"] is None
        overview4 = api(base, "GET", "/api/action-assets")[1]
        assert overview4["currentVersion"]["id"] == v4
        assert next(item for item in overview4["modules"] if item["id"] == "module_a")["name"] == "模块 A（V2 改名）"
        v2_detail = api(base, "GET", "/api/action-assets/macros/ACT-0001")[1]["macro"]
        assert v2_detail["title"] == "只读探针 001（更新）" and "PROBE_MARKER_V11" in v2_detail["script"]
        assert api(base, "GET", "/api/sim/catalog")[1]["assetVersion"]["id"] == v4

        status, versions = api(base, "GET", "/api/action-assets/versions")
        assert status == 200 and versions["currentVersionId"] == v4
        ids = [item["id"] for item in versions["versions"]]
        assert len(ids) == len(set(ids)) == 4 and v4 == ids[0]
        assert sum(1 for item in versions["versions"] if item["isCurrent"]) == 1
        assert all(item["isUndoTarget"] is False for item in versions["versions"])
        assert {item["id"]: item for item in versions["versions"]}[v2]["undoTargetVersionId"] == builtin_id
        status, again = api(base, "POST", f"/api/action-assets/versions/{v4}/restore", {})
        assert status == 409 and again["error"]["code"] == "VERSION_ALREADY_CURRENT"
        status, missing = api(base, "POST", "/api/action-assets/versions/v-not-exist/restore", {})
        assert status == 404 and missing["error"]["code"] == "VERSION_NOT_FOUND"
        assert len(api(base, "GET", "/api/action-assets/versions")[1]["versions"]) == 4
    finally:
        stop_module_server(server, app)


def test_running_tasks_block_apply_restore_and_overview_reports_tasks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=2)
    base = app.base_url
    try:
        status, validated1 = upload_pack(base, _sample_bytes())
        assert status == 200 and validated1["valid"] is True
        status, applied1 = apply_upload(base, validated1["uploadId"])
        assert status == 200, applied1
        v2 = applied1["version"]["id"]
        builtin_id = applied1["version"]["undoTargetVersionId"]
        assert builtin_id
        status, validated2 = upload_pack(base, _sample_bytes())
        assert status == 200 and validated2["valid"] is True
        upload2 = validated2["uploadId"]

        app.worker.macro_delay = 1.0
        status, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 1,
            "userIds": ["alice"], "macroIds": ["ACT-0002", "ACT-0005"],
        })
        assert status == 202, started
        sim_id = started["id"]
        overview = wait_for(lambda: (lambda o: o if o["runningTasks"]["active"] else None)(api(base, "GET", "/api/action-assets")[1]), timeout=5)
        running = overview["runningTasks"]
        assert running["active"] is True and running["count"] >= 1 and overview["runningTasksActive"] is True
        sim_tasks = [item for item in running["tasks"] if item["kind"] == "simulation" and item["id"] == sim_id]
        assert len(sim_tasks) == 1 and sim_tasks[0]["title"] == "日常只读活跃"

        status, blocked = apply_upload(base, upload2)
        assert status == 409 and blocked["error"]["code"] == "RUNNING_TASKS_ACTIVE"
        status, restore_blocked = api(base, "POST", f"/api/action-assets/versions/{builtin_id}/restore", {})
        assert status == 409 and restore_blocked["error"]["code"] == "RUNNING_TASKS_ACTIVE"
        versions_now = api(base, "GET", "/api/action-assets/versions")[1]
        assert versions_now["currentVersionId"] == v2 and len(versions_now["versions"]) == 2
        assert api(base, "GET", f"/api/action-assets/import/{upload2}/preview")[0] == 200

        status, renamed = api(base, "PUT", "/api/action-assets/modules/module_a", {"name": "模块 A（运行中改名）"})
        assert status == 200 and renamed["module"]["name"] == "模块 A（运行中改名）"
        status, overview_mid = api(base, "GET", "/api/action-assets")
        assert overview_mid["currentVersion"]["id"] == v2
        assert next(item for item in overview_mid["modules"] if item["id"] == "module_a")["name"] == "模块 A（运行中改名）"
        assert next(item for item in api(base, "GET", "/api/sim/catalog")[1]["modules"] if item["id"] == "module_a")["name"] == "模块 A（运行中改名）"

        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=12)
        assert final["status"] == "completed", final
        assert final["config"]["assetVersion"]["id"] == v2
        assert final["config"]["macroIds"] == ["ACT-0002", "ACT-0005"]
        idle = wait_for(lambda: (lambda o: o if not o["runningTasks"]["active"] else None)(api(base, "GET", "/api/action-assets")[1]), timeout=5)
        assert idle["runningTasks"] == {"active": False, "count": 0, "tasks": []}

        resident_payload = {"accountSource": "specified", "userIds": ["alice"], "macroIds": ["ACT-0001", "ACT-0004"], "seed": 1}
        status, resident = api(base, "POST", "/api/resident/runs", resident_payload)
        assert status == 202, resident
        resident_id = resident["run"]["id"]
        overview_res = wait_for(lambda: (lambda o: o if o["runningTasks"]["active"] else None)(api(base, "GET", "/api/action-assets")[1]), timeout=5)
        resident_tasks = [item for item in overview_res["runningTasks"]["tasks"] if item["kind"] == "resident" and item["id"] == resident_id]
        assert len(resident_tasks) == 1 and resident_tasks[0]["title"] == resident["run"]["title"]
        status, blocked_res = apply_upload(base, upload2)
        assert status == 409 and blocked_res["error"]["code"] == "RUNNING_TASKS_ACTIVE"
        status, restore_res = api(base, "POST", f"/api/action-assets/versions/{builtin_id}/restore", {})
        assert status == 409 and restore_res["error"]["code"] == "RUNNING_TASKS_ACTIVE"
        assert len(api(base, "GET", "/api/action-assets/versions")[1]["versions"]) == 2
        status, stopped = api(base, "POST", f"/api/resident/runs/{resident_id}/stop", {})
        assert status == 200 and stopped["run"]["status"] == "stopped"
        wait_for(lambda: not api(base, "GET", "/api/action-assets")[1]["runningTasks"]["active"], timeout=5)

        status, applied2 = apply_upload(base, upload2)
        assert status == 200, applied2
        assert applied2["version"]["kind"] == "import" and applied2["version"]["id"] != v2
        status, restored = api(base, "POST", f"/api/action-assets/versions/{builtin_id}/restore", {})
        assert status == 200 and restored["version"]["kind"] == "rollback"
    finally:
        stop_module_server(server, app)


def test_apply_macro_only_dictionary_only_warning_packs_and_license_runtime(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        def extend_pack(parsed):
            library = parsed["actions"]
            library["license_types"] = [
                {"code": "MOD_B", "name": "模块 B", "business_scope": ["通用资源管理"], "source_packages": ["module_b"]},
                {"code": "MOD_C", "name": "模块 C", "business_scope": ["通用变更域"], "source_packages": ["module_c"]},
                {"code": "MOD_D", "name": "模块 D", "business_scope": ["通用清单域"], "source_packages": ["module_d"]},
            ]
            tagged = next(item for item in library["actions"] if item["action_id"] == "ACT-0001")
            tagged.update({"primary_license_tag": "模块 C", "license_tags": ["模块 C"], "license_tag_status": "三类许可"})
            dictionary_only = json.loads(json.dumps(tagged))
            dictionary_only.update({
                "action_id": "ACT-9000", "action_name": "仅字典探针", "action_key": "probe9000::仅字典探针", "method": "probe9000",
                "primary_license_tag": "", "license_tags": [], "license_tag_status": "未标记",
            })
            library["actions"].append(dictionary_only)
            library["totals"]["action_entries"] = len(library["actions"])
            parsed["macros"]["macros"].append({
                "id": "ACT-9001", "actionId": "ACT-9999", "moduleId": "module_a", "title": "仅宏探针",
                "description": "仅宏", "batch": "G0", "kind": "read", "readOnly": True, "method": "probe901",
                "calibrated": False, "review": False,
                "script": "await (async () => {\n  await browser.goto('https://app.example.invalid/api/sample/read-001', 30000);\n  return 'ok';\n})();",
            })
        data = modified_pack(extend_pack)
        status, validated = upload_pack(base, data, "warning-pack.zip")
        assert status == 200 and validated["valid"] is True, validated.get("errors")
        codes = {item["code"] for item in validated["warnings"]}
        assert {"MACRO_ONLY", "DICTIONARY_ONLY", "MACRO_REVIEW"} <= codes
        status, applied = apply_upload(base, validated["uploadId"])
        assert status == 200, applied
        assert applied["counts"] == {"actions": 421, "modules": 4, "macros": 328, "readonlyMacros": 162, "writeMacros": 166, "scenarios": 5}
        overview = api(base, "GET", "/api/action-assets")[1]
        assert overview["dictionarySummary"] == {"total": 421, "bound": 327, "onlyDictionary": 94, "macroOnly": 1}
        macro_only = next(item for item in overview["macros"] if item["id"] == "ACT-9001")
        assert macro_only["actionBound"] is False and macro_only["moduleId"] == "module_a"
        tagged_macro = next(item for item in overview["macros"] if item["id"] == "ACT-0001")
        assert tagged_macro["licenseTags"] == ["模块 C"] and tagged_macro["licenseTagStatus"] == "三类许可"
        write_macro = next(item for item in overview["macros"] if item["id"] == "ACT-0041")
        assert write_macro["licenseTags"] == [] and write_macro["licenseTagStatus"] == ""

        dictionary = api(base, "GET", "/api/action-assets/dictionary")[1]
        assert dictionary["summary"] == overview["dictionarySummary"]
        macro_only_page = api(base, "GET", "/api/action-assets/dictionary?binding=macroOnly")[1]
        assert macro_only_page["total"] == 1 and macro_only_page["items"][0]["macro"]["id"] == "ACT-9001"
        assert macro_only_page["items"][0]["actionId"] == "ACT-9999" and macro_only_page["items"][0]["bound"] is False
        only_page = api(base, "GET", "/api/action-assets/dictionary?binding=only&limit=200")[1]
        assert only_page["total"] == 94
        only_row = api(base, "GET", "/api/action-assets/dictionary?q=ACT-9000")[1]
        assert only_row["total"] == 1 and only_row["items"][0]["bound"] is False and only_row["items"][0]["macro"] is None
        bound_page = api(base, "GET", "/api/action-assets/dictionary?binding=bound&limit=200")[1]
        assert bound_page["total"] == 327
        tagged_row = api(base, "GET", "/api/action-assets/dictionary?q=ACT-0001")[1]["items"][0]
        assert tagged_row["licenseTags"] == ["模块 C"] and tagged_row["licenseTagStatus"] == "三类许可"
        detail_macro_only = api(base, "GET", "/api/action-assets/macros/ACT-9001")[1]
        assert detail_macro_only["action"] is None and detail_macro_only["macro"]["actionBound"] is False
        detail_tagged = api(base, "GET", "/api/action-assets/macros/ACT-0001")[1]
        assert detail_tagged["action"] is not None and detail_tagged["macro"]["licenseTags"] == ["模块 C"]
        detail_write = api(base, "GET", "/api/action-assets/macros/ACT-0041")[1]
        assert detail_write["macro"]["licenseTags"] == [] and detail_write["macro"]["licenseTagStatus"] == ""
        catalog = api(base, "GET", "/api/sim/catalog")[1]
        enabled = {item["id"]: item for item in catalog["macros"]["enabled"]}
        assert len(enabled) == 162
        assert enabled["ACT-0001"]["licenseTags"] == ["模块 C"] and enabled["ACT-0001"]["licenseTagStatus"] == "三类许可"
        assert enabled["ACT-9001"]["batch"] == "G0"
        write_batch = next(item for item in catalog["macros"]["batches"] if item["id"] == "write")
        assert write_batch["macros"][0]["licenseTags"] == [] and write_batch["macros"][0]["licenseTagStatus"] == ""
        daily = next(item for item in catalog["scenarios"] if item["id"] == "daily-readonly")
        assert daily["macroCount"] == 161
    finally:
        stop_module_server(server, app)


def test_write_isolated_resident_and_restart_persistence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_asset_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        def probe_write(parsed):
            macro = next(item for item in parsed["macros"]["macros"] if item["id"] == "ACT-0041")
            macro["script"] = macro["script"].rstrip("\n") + "\n// WRITE_PROBE_11\n"
        data = modified_pack(probe_write)
        status, validated = upload_pack(base, data)
        assert status == 200 and validated["valid"] is True, validated.get("errors")
        status, applied = apply_upload(base, validated["uploadId"])
        assert status == 200, applied
        version_id = applied["version"]["id"]
        overview = api(base, "GET", "/api/action-assets")[1]
        assert overview["currentVersion"]["id"] == version_id
        assert all(macro["moduleId"] == "" for macro in overview["macros"] if macro["kind"] == "write")
        catalog = api(base, "GET", "/api/sim/catalog")[1]
        write_batch = next(item for item in catalog["macros"]["batches"] if item["id"] == "write")
        assert write_batch["macroCount"] == 166 and len(write_batch["macros"]) == 166
        write_scenario = next(item for item in catalog["scenarios"] if item["id"] == "write-isolated")
        assert write_scenario["macroCount"] == 166 and write_scenario["requiresWrite"] is True
        assert all(macro["readOnly"] is False and macro["requiresIsolation"] is True and macro["requiresConfirm"] is True for macro in write_batch["macros"])

        status, denied = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "write-isolated", "intensity": "light", "seed": 1,
            "userIds": ["alice"], "macroIds": ["ACT-0041"],
        })
        assert status == 400 and "confirmWrites" in denied["error"]["message"]
        app.worker.calls.clear()
        status, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "write-isolated", "intensity": "light", "seed": 1,
            "userIds": ["alice"], "macroIds": ["ACT-0041"], "confirmWrites": True,
        })
        assert status == 202, started
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + started["id"])[1]), timeout=10)
        assert final["status"] == "completed", final
        assert final["config"]["macroIds"] == ["ACT-0041"] and final["config"]["confirmWrites"] is True
        assert final["config"]["assetVersion"]["id"] == version_id
        executed = [str(params.get("code") or "") for method, params in app.worker.calls if method == "repl.eval"]
        write_calls = [code for code in executed if "WRITE_PROBE_11" in code]
        assert write_calls, executed[:2]
        assert all("__WRITE_LAB_URL__" not in code for code in write_calls)
        assert any("/write-lab" in code for code in write_calls)

        status, resident = api(base, "POST", "/api/resident/runs", {
            "accountSource": "specified", "userIds": ["alice"], "macroIds": ["ACT-0001", "ACT-0002"], "seed": 1,
        })
        assert status == 202, resident
        resident_id = resident["run"]["id"]
        assert resident["run"]["status"] == "running" and resident["run"]["taskType"] == "resident"
        assert resident["run"]["macroCount"] == 2
        active_resident = api(base, "GET", "/api/resident/active")[1]
        assert active_resident["run"]["id"] == resident_id and active_resident["run"]["taskType"] == "resident"
        status, stopped = api(base, "POST", f"/api/resident/runs/{resident_id}/stop", {})
        assert status == 200 and stopped["run"]["status"] == "stopped"

        status, renamed = api(base, "PUT", "/api/action-assets/modules/module_a", {"name": "重启保留名称"})
        assert status == 200
        versions_before = api(base, "GET", "/api/action-assets/versions")[1]
    finally:
        stop_module_server(server, app)

    # restart against the same data directory: no rebuild of builtin, active/module edits survive
    monkeypatch.delenv("TEST_ASSISTANT_MAX_BROWSERS", raising=False)
    monkeypatch.setattr(server_module, "WorkerClient", SimFakeWorker)
    settings = Settings.create(
        repo_root=tmp_path, data_dir=tmp_path / "data", port=0, dwell="off",
        target_url="http://127.0.0.1:8765/demo/expense", login="off", max_browsers=3,
        standard_actions_file=tmp_path / "action-library.json",
    )
    server2, app2 = server_module.create_server(settings)
    threading.Thread(target=server2.serve_forever, daemon=True).start()
    try:
        base2 = app2.base_url
        overview2 = api(base2, "GET", "/api/action-assets")[1]
        assert overview2["currentVersion"]["id"] == version_id
        assert next(item for item in overview2["modules"] if item["id"] == "module_a")["name"] == "重启保留名称"
        versions_after = api(base2, "GET", "/api/action-assets/versions")[1]
        assert versions_after["currentVersionId"] == version_id
        assert [item["id"] for item in versions_after["versions"]] == [item["id"] for item in versions_before["versions"]]
        assert sum(1 for item in versions_after["versions"] if item["kind"] == "builtin") == 1
        catalog2 = api(base2, "GET", "/api/sim/catalog")[1]
        assert catalog2["assetVersion"]["id"] == version_id
        assert next(item for item in catalog2["modules"] if item["id"] == "module_a")["name"] == "重启保留名称"
        # uploads are in-memory only: stale ids expire cleanly after restart
        status, stale = api(base2, "POST", "/api/action-assets/import/up-stale-from-before-restart/apply", {"confirmedDesensitized": True})
        assert status == 404 and stale["error"]["code"] == "UPLOAD_EXPIRED"
    finally:
        stop_module_server(server2, app2)

