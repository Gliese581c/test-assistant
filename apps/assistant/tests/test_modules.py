from __future__ import annotations

import re
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_simulation_api import SimFakeWorker, api, wait_for

import test_assistant.server as server_module
from test_assistant.config import Settings
from test_assistant.simulation import BUSINESS_MACROS, READONLY_MACROS
from test_assistant.simulation_modules import (
    CALIBRATED_MACRO_IDS, LICENSE_MODULES, MACRO_MODULE, MODULE_LIMITS,
    is_calibrated, macro_module, module_counts, module_macro_ids, review_macro_ids,
)


class ObservedWorker(SimFakeWorker):
    """Fake worker that observes login/activity concurrency and can inject login failures."""

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.obs_lock = threading.Lock()
        self.login_active = 0
        self.login_max = 0
        self.login_calls = 0
        self.login_delay = 0.0
        self.login_errors: list[str] = []
        self.close_delay = 0.0
        self.login_session_ids: list[str] = []
        self.macro_active: dict[str, int] = {}
        self.macro_max: dict[str, int] = {}
        self.macro_total_active = 0
        self.macro_total_max = 0
        self.macro_calls: list[tuple[str, str]] = []
        self.macro_delay = 0.0
        self.url_probe_value: str | None = None
        self.url_probe_calls = 0
        self.open_sessions = 0
        self.peak_sessions = 0
        self.session_open_calls = 0
        self.session_close_calls = 0

    def call(self, method: str, params: dict | None = None, *, timeout=None):
        params = params or {}
        code = str(params.get("code") or "")
        if method == "session.close" and self.close_delay > 0:
            time.sleep(self.close_delay)
        if method == "session.open":
            result = super().call(method, params, timeout=timeout)
            with self.obs_lock:
                self.session_open_calls += 1
                self.open_sessions += 1
                self.peak_sessions = max(self.peak_sessions, self.open_sessions)
            return result
        if method == "session.close":
            result = super().call(method, params, timeout=timeout)
            with self.obs_lock:
                self.session_close_calls += 1
                self.open_sessions = max(0, self.open_sessions - 1)
            return result
        if method == "repl.eval" and "browser.fill(" in code:
            session_id = params.get("sessionId")
            with self.obs_lock:
                self.login_active += 1
                self.login_calls += 1
                self.login_max = max(self.login_max, self.login_active)
                self.login_session_ids.append(str(session_id))
            try:
                time.sleep(self.login_delay)
            finally:
                with self.obs_lock:
                    self.login_active -= 1
            with self.obs_lock:
                error = self.login_errors.pop(0) if self.login_errors else None
            if error:
                return {"ok": False, "error": error, "durationMs": 2}
            return {"ok": True, "output": "", "value": "ok", "durationMs": 2}
        if method == "repl.eval" and code.strip() == "await browser.url()":
            with self.obs_lock:
                self.url_probe_calls += 1
            if self.url_probe_value is not None:
                return {"ok": True, "output": "", "value": self.url_probe_value, "durationMs": 1}
            return {"ok": True, "output": "", "value": "https://example.test/index", "durationMs": 1}
        if method == "repl.eval":
            match = re.search(r'macro:\s*"?(ACT-\d+)', code)
            if match:
                macro_id = match.group(1)
                module_id = MACRO_MODULE[macro_id]["moduleId"]
                with self.obs_lock:
                    self.macro_total_active += 1
                    self.macro_total_max = max(self.macro_total_max, self.macro_total_active)
                    active = self.macro_active.get(module_id, 0) + 1
                    self.macro_active[module_id] = active
                    self.macro_max[module_id] = max(self.macro_max.get(module_id, 0), active)
                    self.macro_calls.append((macro_id, module_id))
                try:
                    time.sleep(self.macro_delay)
                finally:
                    with self.obs_lock:
                        self.macro_active[module_id] -= 1
                        self.macro_total_active -= 1
                return {"ok": True, "output": "", "value": "ok", "durationMs": 2}
        return super().call(method, params, timeout=timeout)


def start_module_server(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, login: bool = False, max_browsers: int = 3, worker_class=ObservedWorker):
    monkeypatch.delenv("TEST_ASSISTANT_MAX_BROWSERS", raising=False)
    monkeypatch.setattr(server_module, "WorkerClient", worker_class)
    settings = Settings.create(
        repo_root=tmp_path, data_dir=tmp_path / "data", port=0, dwell="off", target_url="http://127.0.0.1:8765/demo/expense",
        login="{}" if login else "off", max_browsers=max_browsers,
    )
    server, app = server_module.create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for uid, name in [("alice", "甲"), ("bob", "乙"), ("carol", "丙"), ("dave", "丁"), ("erin", "戊"), ("frank", "己")]:
        payload = {"userId": uid, "role": "操作员", "displayName": name}
        if login:
            payload["password"] = "test-only-" + uid
        status, _ = api(app.base_url, "POST", "/api/accounts", payload)
        assert status == 201
    return server, app


def stop_module_server(server, app) -> None:
    server.shutdown()
    server.server_close()
    app.close()


BASE_DAILY = ["ACT-0002", "ACT-0005", "ACT-0012", "ACT-0034", "ACT-0062"]
CLASS_DAILY = ["ACT-0015", "ACT-0019", "ACT-0022", "ACT-0026"]
CHANGE_DAILY = ["ACT-0001", "ACT-0010", "ACT-0017", "ACT-0036"]
PROCESS_DAILY = ["ACT-0004", "ACT-0008", "ACT-0007", "ACT-0016", "ACT-0065"]


def test_license_module_catalog_and_helpers() -> None:
    assert [m["id"] for m in LICENSE_MODULES] == ["module_a", "module_b", "module_c", "module_d"]
    assert [m["name"] for m in LICENSE_MODULES] == ["模块 A", "模块 B", "模块 C", "模块 D"]
    assert [m["order"] for m in LICENSE_MODULES] == [1, 2, 3, 4]
    assert MODULE_LIMITS == {"maxAccounts": 64, "maxConcurrencyTotal": 64}
    assert len(MACRO_MODULE) == 161 and len(READONLY_MACROS) == 161
    assert {m["id"] for m in READONLY_MACROS} == set(MACRO_MODULE)
    assert sum(1 for item in MACRO_MODULE.values() if item["mapped"]) == 155
    assert sum(1 for item in MACRO_MODULE.values() if item["review"]) == 6
    assert set(review_macro_ids(READONLY_MACROS)) == {"ACT-0034", "ACT-0182", "ACT-0091", "ACT-0153", "ACT-0104", "ACT-0274"}
    for mid in ("ACT-0034", "ACT-0182"):
        info = macro_module(mid)
        assert info is not None and info["moduleId"] == info["moduleCode"] == "module_a"
        assert info["mapped"] is False and info["review"] is True and info["confidence"] == "low"
    assert macro_module("ACT-0091")["moduleId"] == "module_d" and macro_module("ACT-0091")["confidence"] == "medium"
    assert macro_module("ACT-0104")["moduleId"] == "module_d" and macro_module("ACT-0104")["review"] is True
    assert macro_module("ACT-9999") is None and macro_module(None) is None
    assert module_counts(READONLY_MACROS) == {"module_a": 44, "module_b": 27, "module_c": 16, "module_d": 74}
    assert module_counts(BUSINESS_MACROS) == {"module_a": 16, "module_b": 8, "module_c": 5, "module_d": 21}
    assert len(CALIBRATED_MACRO_IDS) == 50 and is_calibrated("ACT-0001") and not is_calibrated("ACT-0062")
    assert CALIBRATED_MACRO_IDS == frozenset(m["id"] for m in BUSINESS_MACROS)
    grouped = module_macro_ids(READONLY_MACROS)
    assert {key: len(value) for key, value in grouped.items()} == module_counts(READONLY_MACROS)
    calibrated = module_macro_ids(READONLY_MACROS, calibrated=True)
    assert {key: len(value) for key, value in calibrated.items()} == module_counts(BUSINESS_MACROS)
    assert all(mid in CALIBRATED_MACRO_IDS for value in calibrated.values() for mid in value)


def test_catalog_modules_and_accounts_eligible_contract(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        code, catalog = api(base, "GET", "/api/sim/catalog")
        assert code == 200
        modules = {m["id"]: m for m in catalog["modules"]}
        assert [m["id"] for m in catalog["modules"]] == ["module_a", "module_b", "module_c", "module_d"]
        assert catalog["moduleLimits"] == {"maxAccounts": 64, "maxConcurrencyTotal": 64}
        assert len(modules["module_a"]["macroIds"]) == 44 and len(modules["module_a"]["calibratedMacroIds"]) == 16
        assert len(modules["module_b"]["macroIds"]) == 27 and len(modules["module_b"]["calibratedMacroIds"]) == 8
        assert len(modules["module_c"]["macroIds"]) == 16 and len(modules["module_c"]["calibratedMacroIds"]) == 5
        assert len(modules["module_d"]["macroIds"]) == 74 and len(modules["module_d"]["calibratedMacroIds"]) == 21
        assert set(modules["module_a"]["reviewMacroIds"]) == {"ACT-0034", "ACT-0182"}
        assert set(modules["module_d"]["reviewMacroIds"]) == {"ACT-0104", "ACT-0153", "ACT-0091", "ACT-0274"}
        assert modules["module_b"]["reviewMacroIds"] == [] and modules["module_c"]["reviewMacroIds"] == []
        enabled = catalog["macros"]["enabled"]
        assert len(enabled) == 161
        for item in enabled:
            mapping = MACRO_MODULE[item["id"]]
            assert item["licenseModuleId"] == mapping["moduleId"] and item["licenseModule"] == mapping["moduleName"]
            assert item["moduleReview"] is bool(mapping["review"])
        assert sum(1 for item in enabled if item["moduleReview"]) == 6
        assert len(catalog["macros"]["batches"]) == 4
        accounts = api(base, "GET", "/api/accounts")[1]["accounts"]
        flags = {item["userId"]: item["eligible"] for item in accounts}
        assert flags == {name: True for name in ("alice", "bob", "carol", "dave", "erin", "frank")}
        assert all(isinstance(item["eligible"], bool) for item in accounts)
        assert "password" not in json.dumps(api(base, "GET", "/api/accounts")[1], ensure_ascii=False)
    finally:
        stop_module_server(server, app)


import json  # noqa: E402  (kept after helper definitions for readable tests)


def test_daily_modules_validation_boundaries(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        def post(payload):
            return api(base, "POST", "/api/sim/runs", payload)

        base_item = {"moduleId": "module_a", "macroIds": ["ACT-0002", "ACT-0005"], "userIds": ["alice"], "concurrency": 1}
        good = {"scenarioId": "daily-readonly", "intensity": "light", "seed": 1, "modules": [base_item]}
        bad_payloads = [
            {"scenarioId": "daily-readonly", "modules": []},
            {"scenarioId": "daily-readonly", "modules": "x"},
            {"scenarioId": "write-isolated", "confirmWrites": True, "modules": [base_item]},
            {"scenarioId": "highfreq-read", "modules": [base_item]},
            {**good, "modules": [{**base_item, "moduleId": "unknown"}]},
            {**good, "modules": [base_item, {**base_item, "userIds": ["bob"], "concurrency": 1}]},
            {**good, "modules": [{**base_item, "macroIds": []}]},
            {**good, "modules": [{**base_item, "macroIds": ["ACT-0002", "ACT-0002"]}]},
            {**good, "modules": [{**base_item, "macroIds": ["ACT-0002", "ACT-9999"]}]},
            {**good, "modules": [{**base_item, "macroIds": ["ACT-0002", "ACT-0001"]}]},
            {**good, "modules": [{**base_item, "userIds": []}]},
            {**good, "modules": [{**base_item, "userIds": ["alice", "alice"]}]},
            {**good, "modules": [{**base_item, "userIds": ["ghost"]}]},
            {**good, "modules": [{**base_item, "concurrency": 0}]},
            {**good, "modules": [{**base_item, "concurrency": True}]},
            {**good, "modules": [{**base_item, "concurrency": 1.5}]},
            {**good, "modules": [{**base_item, "userIds": ["alice", "bob"], "concurrency": 3}]},
        ]
        for payload in bad_payloads:
            code, error = post(payload)
            assert code == 400 and error["error"]["code"] == "INVALID_SIMULATION", (payload, code, error)
            assert error["error"]["message"]
        code, error = post({**good, "modules": None})
        assert code == 400
        code, write_error = post({"scenarioId": "write-isolated", "confirmWrites": True, "modules": [base_item]})
        assert code == 400 and "modules" in write_error["error"]["message"]
        assert app.store.list_simulations() == []
    finally:
        stop_module_server(server, app)


def test_daily_modules_concurrency_random_plan_and_snapshot(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=10)
    base = app.base_url
    try:
        app.worker.macro_delay = 0.05
        payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 42,
            "modules": [
                {"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob", "carol"], "concurrency": 1},
                {"moduleId": "module_b", "macroIds": CLASS_DAILY, "userIds": ["dave"], "concurrency": 1},
                {"moduleId": "module_c", "macroIds": CHANGE_DAILY, "userIds": ["erin"], "concurrency": 1},
            ],
        }
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        sim_id = started["id"]
        assert started["userCount"] == 5
        config = started["config"]
        assert config["moduleMode"] is True and config["concurrencyLimit"] == 3
        assert config["accountSource"] == "modules" and config["profileSource"] == "random-at-start", "configured accounts are exact; only profile layers and macro picks are random"
        stored_modules = config["modules"]
        assert [m["moduleId"] for m in stored_modules] == ["module_a", "module_b", "module_c"]
        assert [m["moduleName"] for m in stored_modules] == ["模块 A", "模块 B", "模块 C"]
        assert [m["userIds"] for m in stored_modules] == [["alice", "bob", "carol"], ["dave"], ["erin"]]
        assert [m["userCount"] for m in stored_modules] == [3, 1, 1]
        assert [m["macroCount"] for m in stored_modules] == [5, 4, 4]
        assert [m["concurrency"] for m in stored_modules] == [1, 1, 1]
        assert len(config["macroIds"]) == len(config["macros"]) == 13
        listing = api(base, "GET", "/api/sim/runs?limit=10")[1]["runs"]
        row = next(item for item in listing if item["id"] == sim_id)
        assert row["moduleMode"] is True and row["modules"] == stored_modules
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=8)
        assert final["status"] == "completed", final
        assert final["metrics"]["selectedUsers"] == 5 and final["metrics"]["completedUsers"] == 5
        assert final["metrics"]["completedSteps"] == 15 and final["metrics"]["failedSteps"] == 0
        assert final["config"]["modules"] == stored_modules
        assert len(app.worker.macro_calls) == 15
        allowed = {"module_a": set(BASE_DAILY), "module_b": set(CLASS_DAILY), "module_c": set(CHANGE_DAILY)}
        assert all(mid in allowed[mod] for mid, mod in app.worker.macro_calls)
        for module_id in allowed:
            assert app.worker.macro_max.get(module_id, 0) <= 1, app.worker.macro_max
        assert app.worker.macro_max.get("module_a") == 1 and app.worker.macro_total_max <= 3
        code, audit = api(base, "GET", "/api/sim/runs/" + sim_id + "/audit")
        assert code == 200 and len(audit["accounts"]) == 5
        for account in audit["accounts"]:
            uid = account["userId"]
            expected = next(m["moduleId"] for m in stored_modules if uid in m["userIds"])
            expected_name = next(m["moduleName"] for m in stored_modules if uid in m["userIds"])
            assert account["moduleId"] == expected and account["moduleName"] == expected_name
            business_steps = [s for s in account["steps"] if s["title"] != "登录目标系统"]
            assert len(business_steps) == 3 and account["stepsCompleted"] == 3
            ids = [s["macroId"] for s in business_steps]
            assert len(set(ids)) == 3 and set(ids).issubset(allowed[expected])
            assert all(s["status"] == "completed" for s in business_steps)
    finally:
        stop_module_server(server, app)


def test_daily_modules_allow_shared_account_across_modules(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=6)
    base = app.base_url
    try:
        app.worker.macro_delay = 0.03
        app.worker.login_delay = 0.02
        payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 31,
            "modules": [
                {"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob"], "concurrency": 2},
                {"moduleId": "module_b", "macroIds": CLASS_DAILY, "userIds": ["alice", "carol"], "concurrency": 1},
            ],
        }
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        sim_id = started["id"]
        assert started["userCount"] == 3 and started["eligibleCount"] == 6
        config = started["config"]
        assert [m["userIds"] for m in config["modules"]] == [["alice", "bob"], ["alice", "carol"]]
        assert [m["userCount"] for m in config["modules"]] == [2, 2]
        assert config["concurrencyLimit"] == 3 and config["moduleConcurrencyTotal"] == 3
        raw_started = app.store.get_simulation(sim_id)
        assert raw_started is not None and [user["user_id"] for user in raw_started["users"]] == ["alice", "bob", "carol"]
        assert len({user["run_id"] for user in raw_started["users"]}) == 3
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=12)
        assert final["status"] == "completed", final
        assert final["metrics"]["selectedUsers"] == 3 and final["metrics"]["completedUsers"] == 3
        assert final["metrics"]["completedSteps"] == 12 and final["metrics"]["failedSteps"] == 0
        allowed = {"module_a": set(BASE_DAILY), "module_b": set(CLASS_DAILY)}
        assert len(app.worker.macro_calls) == 12
        assert all(mid in allowed[mod] for mid, mod in app.worker.macro_calls)
        assert app.worker.macro_max.get("module_a", 0) <= 2
        assert app.worker.macro_max.get("module_b") == 1
        assert app.worker.macro_total_max <= 3
        open_users = [str(params.get("userId") or "") for method, params in app.worker.calls if method == "session.open"]
        assert sorted(open_users) == ["alice", "bob", "carol"]
        assert app.worker.login_calls == 3 and len(set(app.worker.login_session_ids)) == 3
        code, audit = api(base, "GET", "/api/sim/runs/" + sim_id + "/audit")
        assert code == 200
        by_user = {account["userId"]: account for account in audit["accounts"]}
        assert set(by_user) == {"alice", "bob", "carol"}
        for account in by_user.values():
            business = [step for step in account["steps"] if step["title"] != "登录目标系统"]
            assert all(step.get("moduleId") for step in business)
            assert all(step["macroId"] in allowed[step["moduleId"]] for step in business)
            assert all(left["macroId"] != right["macroId"] for left, right in zip(business, business[1:]))
        alice = by_user["alice"]
        assert [step["moduleId"] for step in alice["steps"] if step.get("moduleId")].count("module_a") == 3
        assert [step["moduleId"] for step in alice["steps"] if step.get("moduleId")].count("module_b") == 3
        assert alice["moduleId"] == "module_a" and alice["moduleName"] == "模块 A"
        assert alice["moduleIds"] == ["module_a", "module_b"]
        assert alice["modules"] == [
            {"moduleId": "module_a", "moduleName": "模块 A"},
            {"moduleId": "module_b", "moduleName": "模块 B"},
        ]
        assert [step["moduleId"] for step in by_user["bob"]["steps"] if step.get("moduleId")] == ["module_a"] * 3
        assert [step["moduleId"] for step in by_user["carol"]["steps"] if step.get("moduleId")] == ["module_b"] * 3
        assert app.runner.list_sessions() == []
    finally:
        stop_module_server(server, app)


def test_daily_modules_reject_over_limit_unique_accounts_and_total_concurrency(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=10)
    base = app.base_url
    try:
        extra = [f"tester-{index:02d}" for index in range(59)]
        for index, uid in enumerate(extra):
            status, _ = api(base, "POST", "/api/accounts", {"userId": uid, "role": "操作员", "displayName": f"虚拟账号{index}"})
            assert status == 201
        all_ids = ["alice", "bob", "carol", "dave", "erin", "frank", *extra]
        assert len(all_ids) == 65
        pools = {"module_a": BASE_DAILY, "module_b": CLASS_DAILY, "module_c": CHANGE_DAILY, "module_d": PROCESS_DAILY}
        groups = [all_ids[0:17], all_ids[17:34], all_ids[34:50], all_ids[50:65]]
        too_many = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 5,
            "modules": [
                {"moduleId": mid, "macroIds": pools[mid], "userIds": group, "concurrency": 1}
                for mid, group in zip(("module_a", "module_b", "module_c", "module_d"), groups)
            ],
        }
        code, error = api(base, "POST", "/api/sim/runs", too_many)
        assert code == 400 and error["error"]["code"] == "INVALID_SIMULATION"
        assert "64" in error["error"]["message"] and "65" in error["error"]["message"]
        shared = all_ids[:17]
        too_concurrent = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 5,
            "modules": [
                {"moduleId": mid, "macroIds": pools[mid], "userIds": shared, "concurrency": 17}
                for mid in ("module_a", "module_b", "module_c", "module_d")
            ],
        }
        code, error = api(base, "POST", "/api/sim/runs", too_concurrent)
        assert code == 400 and error["error"]["code"] == "INVALID_SIMULATION"
        assert "并发" in error["error"]["message"] and "68" in error["error"]["message"]
        assert app.store.list_simulations() == []
    finally:
        stop_module_server(server, app)


def test_daily_login_gate_k2_and_transient_retry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=6)
    base = app.base_url
    try:
        app.simulations.login_backoff_range_ms = (10, 20)
        app.worker.login_delay = 0.08
        app.worker.macro_delay = 0.005
        payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 7,
            "modules": [{"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob", "carol", "dave"], "concurrency": 4}],
        }
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        sim_id = started["id"]
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=10)
        assert final["status"] == "completed", final
        assert app.worker.login_calls == 4 and app.worker.login_max == 2
        assert final["metrics"]["completedUsers"] == 4 and len(app.worker.macro_calls) == 12
        assert app.runner.list_sessions() == []
    finally:
        stop_module_server(server, app)


def test_daily_login_retry_success_exhaustion_and_no_retry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=2)
    base = app.base_url
    try:
        payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 3,
            "modules": [{"moduleId": "module_a", "macroIds": ["ACT-0002", "ACT-0005"], "userIds": ["alice"], "concurrency": 1}],
        }
        # Transient pre-submit failure -> stays running during backoff -> one clean-session retry succeeds.
        app.simulations.login_backoff_range_ms = (300, 300)
        app.worker.login_errors = ["Page.loadEventFired: timeout"]
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        sim_id = started["id"]
        wait_for(lambda: app.worker.login_calls >= 1, timeout=3, interval=0.01)
        raw_during = app.store.get_simulation(sim_id)
        assert raw_during is not None and raw_during["users"][0]["status"] == "running"
        assert raw_during["users"][0]["error"] is None
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=8)
        assert final["status"] == "completed", final
        assert app.worker.login_calls == 2 and len(app.worker.login_session_ids) == 2
        assert app.worker.login_session_ids[0] != app.worker.login_session_ids[1]
        assert len(app.worker.macro_calls) == 2 and app.worker.login_errors == []  # plan count=min(stepsPerUser=3, moduleMacros=2)
        assert app.runner.list_sessions() == []

        # Transient twice -> exhausted -> failed with attempts and last stage in message.
        app.worker.login_calls = 0
        app.worker.login_session_ids.clear()
        app.worker.macro_calls.clear()
        app.worker.login_errors = ["Page.loadEventFired: timeout", "LOGIN_FORM_NOT_READY: 等待账号输入框就绪超时（表单总预算=75000ms）"]
        app.simulations.login_backoff_range_ms = (10, 20)
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        sim_id = started["id"]
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=8)
        assert final["status"] == "failed", final
        assert app.worker.login_calls == 2 and app.worker.macro_calls == []
        audit = api(base, "GET", "/api/sim/runs/" + sim_id + "/audit")[1]
        assert audit["accounts"][0]["status"] == "failed" and audit["accounts"][0]["stepsCompleted"] == 0
        account_error = audit["accounts"][0]["error"] or ""
        assert "共尝试 2 次" in account_error and "LOGIN_FORM_NOT_READY" in account_error and "最后阶段" in account_error
        assert audit["accounts"][0]["steps"] == []
        assert app.runner.list_sessions() == []

        # Non-transient authentication error -> no retry.
        app.worker.login_calls = 0
        app.worker.login_session_ids.clear()
        app.worker.login_errors = ["登录后页面未在限定时间内离开登录页，请检查账号密码或页面验证要求"]
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + started["id"])[1]), timeout=8)
        assert final["status"] == "failed" and app.worker.login_calls == 1 and app.worker.macro_calls == []
        audit = api(base, "GET", "/api/sim/runs/" + started["id"] + "/audit")[1]
        assert "共尝试 2 次" not in (audit["accounts"][0]["error"] or "") and "登录后页面未在限定时间内离开登录页" in (audit["accounts"][0]["error"] or "")

        # Broad generic timeout is not in the pre-submit whitelist -> no retry either.
        app.worker.login_calls = 0
        app.worker.login_session_ids.clear()
        app.worker.login_errors = ["simulated generic timed out while waiting"]
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + started["id"])[1]), timeout=8)
        assert final["status"] == "failed" and app.worker.login_calls == 1
    finally:
        stop_module_server(server, app)


def test_daily_module_admission_is_fair_and_never_holds_pool_waiting_semaphore(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=2)
    base = app.base_url
    try:
        app.worker.macro_delay = 0.12
        payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 17,
            "modules": [
                {"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob", "carol", "dave"], "concurrency": 1},
                {"moduleId": "module_c", "macroIds": CHANGE_DAILY, "userIds": ["erin"], "concurrency": 1},
            ],
        }
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        assert started["config"]["concurrencyLimit"] == 2
        sim_id = started["id"]
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=15)
        assert final["status"] == "completed", final
        calls = app.worker.macro_calls
        assert len(calls) == 15 and final["metrics"]["completedSteps"] == 15
        modules_seq = [module_id for _mid, module_id in calls]
        first_base = modules_seq.index("module_a")
        first_change = modules_seq.index("module_c")
        # Both configured modules must get work in the opening wave instead of the second module waiting behind a whole module's queue.
        assert first_base < 4 and first_change < 4, modules_seq
        assert first_change < 4 and app.worker.macro_max.get("module_a") == 1
        assert app.worker.macro_max.get("module_c") == 1 and app.worker.macro_total_max == 2
        assert all(mid in set(BASE_DAILY) for mid, mod in calls if mod == "module_a")
        assert all(mid in set(CHANGE_DAILY) for mid, mod in calls if mod == "module_c")
    finally:
        stop_module_server(server, app)


def test_daily_stop_cancels_queued_cold_logins(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=6)
    base = app.base_url
    try:
        app.worker.login_delay = 0.35
        app.worker.macro_delay = 0.01
        payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 23,
            "modules": [{"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob", "carol", "dave", "erin"], "concurrency": 5}],
        }
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        sim_id = started["id"]
        wait_for(lambda: app.worker.login_active == 2 and app.worker.login_calls == 2, timeout=3, interval=0.01)
        started_before_stop = app.worker.login_calls
        assert started_before_stop == 2
        code, stopping = api(base, "POST", "/api/sim/runs/" + sim_id + "/stop", {})
        assert code == 200 and stopping["status"] == "stopping"
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=5)
        assert final["status"] == "stopped", final
        # The two in-flight cold logins finish/abort normally, but the three accounts queued on the K=2 gate never start login.
        assert app.worker.login_calls == started_before_stop == 2
        assert app.worker.login_max == 2 and app.worker.macro_calls == []
        assert app.runner.list_sessions() == []
    finally:
        stop_module_server(server, app)


def test_daily_pause_blocks_new_module_slot_starts_until_resume(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=3)
    base = app.base_url
    try:
        app.worker.macro_delay = 0.30
        payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 29,
            "modules": [
                {"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob", "carol", "dave"], "concurrency": 1},
                {"moduleId": "module_b", "macroIds": CLASS_DAILY, "userIds": ["erin"], "concurrency": 1},
            ],
        }
        code, started = api(base, "POST", "/api/sim/runs", payload)
        assert code == 202, started
        sim_id = started["id"]
        # Wait until both modules have an in-flight macro before pausing; pausing after only one call races the other module's admission.
        wait_for(lambda: app.worker.macro_total_active >= 2 and len(app.worker.macro_calls) >= 2, timeout=3, interval=0.01)
        code, paused = api(base, "POST", "/api/sim/runs/" + sim_id + "/pause", {})
        assert code == 200 and paused["status"] == "paused"
        calls_at_pause = len(app.worker.macro_calls)
        time.sleep(0.75)  # long enough for an in-flight macro to finish and a wrongly admitted queued macro to start
        during_pause = api(base, "GET", "/api/sim/runs/" + sim_id)[1]
        assert during_pause["status"] == "paused"
        assert len(app.worker.macro_calls) == calls_at_pause, app.worker.macro_calls
        code, resumed = api(base, "POST", "/api/sim/runs/" + sim_id + "/resume", {})
        assert code == 200 and resumed["status"] == "running"
        final = wait_for(lambda: (lambda s: s if s["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=15)
        assert final["status"] == "completed", final
        assert len(app.worker.macro_calls) == 15 and len(app.worker.macro_calls) > calls_at_pause
        assert app.worker.macro_max.get("module_a") == 1 and app.worker.macro_max.get("module_b") == 1
        assert app.worker.macro_total_max == 2
    finally:
        stop_module_server(server, app)
