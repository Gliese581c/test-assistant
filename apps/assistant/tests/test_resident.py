from __future__ import annotations

import sys
import time
from datetime import datetime
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_simulation_api import api, wait_for
from test_modules import BASE_DAILY, CLASS_DAILY, start_module_server, stop_module_server

from test_assistant.simulation import BUSINESS_MACROS
from test_assistant.simulation_modules import module_macro_ids

CAL = module_macro_ids(BUSINESS_MACROS, calibrated=True)


def tune_resident(app, *, interval=(250, 300), initial=10, jitter_ms=0, backoff=(10, 20), poll=0.01):
    residents = app.residents
    residents.interval_range_ms = interval
    residents.batch_interval_range_ms = interval
    residents.initial_offset_max_ms = initial
    residents.login_jitter_max_ms = jitter_ms
    residents.login_backoff_range_ms = backoff
    residents.poll_seconds = poll


def parse_ts(value: str) -> float:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def test_resident_module_payload_validation_and_defaults(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=2)
    base = app.base_url
    try:
        assert app.residents.interval_range_ms == (29 * 60 * 1000, 31 * 60 * 1000)
        assert app.residents.batch_interval_range_ms == (24 * 60 * 1000, 36 * 60 * 1000)
        assert app.residents.initial_offset_max_ms == 60 * 1000
        assert app.residents.reentry_offset_max_ms == 60 * 1000
        tune_resident(app)
        base_item = {"moduleId": "module_a", "macroIds": CAL["module_a"][:2], "userIds": ["alice", "bob"], "concurrency": 1}
        good = {"accountSource": "custom", "modules": [base_item]}
        bad_payloads = [
            {"accountSource": "custom", "modules": []},
            {"accountSource": "custom", "modules": "x"},
            {"accountSource": "custom", "modules": [base_item] * 5},
            {"accountSource": "random", "modules": [base_item]},
            {**good, "modules": [{**base_item, "moduleId": "unknown"}]},
            {**good, "modules": [base_item, {**base_item, "userIds": ["carol"], "concurrency": 1}]},
            {**good, "modules": [{**base_item, "macroIds": []}]},
            {**good, "modules": [{**base_item, "macroIds": [CAL["module_a"][0], CAL["module_a"][0]]}]},
            {**good, "modules": [{**base_item, "macroIds": CAL["module_a"][:1]}]},
            {**good, "modules": [{**base_item, "macroIds": [CAL["module_a"][0], "ACT-0062"]}]},
            {**good, "modules": [{**base_item, "macroIds": [CAL["module_a"][0], "ACT-9999"]}]},
            {**good, "modules": [{**base_item, "macroIds": [CAL["module_a"][0], "ACT-0015"]}]},
            {**good, "modules": [{**base_item, "userIds": []}]},
            {**good, "modules": [{**base_item, "userIds": ["alice", "alice"]}]},
            {**good, "modules": [{**base_item, "userIds": ["alice", "ghost"]}]},
            {**good, "modules": [{**base_item, "userIds": ["alice", "nobody"]}]},
            {**good, "modules": [{**base_item, "userIds": ["alice"], "concurrency": True}]},
            {**good, "modules": [{**base_item, "userIds": ["alice"], "concurrency": 0}]},
            {**good, "modules": [{**base_item, "concurrency": 3}]},
            {"accountSource": "daily-sample", "modules": [{"moduleId": "module_a", "macroIds": CAL["module_a"][:2], "concurrency": 1}]},
            {"accountSource": "daily-sample", "dailyRunId": "sim-not-found", "modules": [{"moduleId": "module_a", "macroIds": CAL["module_a"][:2], "concurrency": 1}]},
        ]
        for payload in bad_payloads:
            code, error = api(base, "POST", "/api/resident/runs", payload)
            assert code == 400, (payload, code, error)
            assert error["error"]["code"] == "INVALID_RESIDENT" and error["error"]["message"], error
        code, error = api(base, "POST", "/api/resident/runs", {**good, "modules": None})
        assert code == 400
        assert app.runner.max_browsers == 2 and app.runner.list_sessions() == []
        assert app.store.list_resident_runs() == []
        assert api(base, "GET", "/api/resident/active")[1]["run"] is None
    finally:
        stop_module_server(server, app)


def test_resident_batches_per_module_rotation_pause_resume_and_auto_complete(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=1)
    base = app.base_url
    try:
        tune_resident(app, interval=(1600, 1700), initial=30, poll=0.01)
        app.worker.macro_delay = 0.05
        macros = CAL["module_a"][:3]
        payload = {
            "accountSource": "custom", "title": "批次轮转测试", "seed": 11,
            "modules": [{"moduleId": "module_a", "macroIds": macros, "userIds": ["alice", "bob", "carol", "dave"], "concurrency": 1}],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        run = started["run"]
        assert run["status"] == "running" and run["taskType"] == "resident"
        assert run["poolSize"] == 4 and run["concurrencyTotal"] == 1 and run["moduleMode"] is True
        assert run["originalMaxBrowsers"] == 1 and run["raisedMaxBrowsers"] is True and run["currentMaxBrowsers"] == 4
        assert run["intervalRangeMs"] == [1600, 1700] and run["initialOffsetMaxMs"] == 30
        assert run["accountSource"] == "custom" and run["onlineAccounts"] == 0
        assert started["config"]["schedulingMode"] == "batch" and started["config"]["batchSize"] == 1
        stored_module = started["config"]["modules"][0]
        assert stored_module["moduleId"] == "module_a" and stored_module["moduleName"] == "模块 A"
        assert stored_module["macroIds"] == macros and stored_module["macroCount"] == 3
        assert stored_module["userIds"] == ["alice", "bob", "carol", "dave"] and stored_module["userCount"] == 4
        assert stored_module["concurrency"] == 1
        assert app.runner.max_browsers == 4 and app.worker.max_sessions == 4
        assert len(started["accounts"]) == 4
        for account in started["accounts"]:
            assert account["moduleId"] == "module_a" and account["moduleName"] == "模块 A"
            assert account["status"] == "waiting"

        initial = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert all(a["status"] == "waiting" and not a["sessionOnline"] for a in initial["accounts"])
        assert len(app.runner.list_sessions()) == 0
        assert all(item["moduleId"] == "module_a" and item["moduleName"] == "模块 A" for item in initial["accounts"])

        # First batch logs in only concurrency N accounts (alice first); they stay online after finishing until the next batch starts.
        first = wait_for(lambda: (lambda s: s if sum(a["activitiesCompleted"] for a in s["accounts"]) == 1 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=4, interval=0.01)
        counts = {a["userId"]: a["activitiesCompleted"] for a in first["accounts"]}
        assert counts == {"alice": 1, "bob": 0, "carol": 0, "dave": 0}
        summary = first["modules"][0]
        assert summary["online"] == 1 and summary["concurrency"] == 1 and summary["executing"] == 0 and summary["waiting"] == 1
        assert {a["userId"]: (a["status"], a["sessionOnline"]) for a in first["accounts"]} == {
            "alice": ("active", True), "bob": ("waiting", False), "carol": ("waiting", False), "dave": ("waiting", False),
        }
        assert len(app.runner.list_sessions()) == 1
        assert app.worker.peak_sessions == 1 and app.worker.session_open_calls == 1
        for account in first["accounts"]:
            assert account["nextDueAt"] is not None

        # The completed batch's one session stays online while paused; other accounts stay logged out.
        code, paused = api(base, "POST", "/api/resident/runs/" + rid + "/pause", {})
        assert code == 200 and paused["run"]["status"] == "paused"
        time.sleep(1.0)
        held = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert sum(a["activitiesCompleted"] for a in held["accounts"]) == 1
        assert held["run"]["status"] == "paused" and len(app.runner.list_sessions()) == 1 and app.runner.max_browsers == 4
        code, resumed = api(base, "POST", "/api/resident/runs/" + rid + "/resume", {})
        assert code == 200 and resumed["run"]["status"] == "running"
        wait_for(lambda: sum(a["activitiesCompleted"] for a in api(base, "GET", "/api/resident/runs/" + rid)[1]["accounts"]) >= 2, timeout=3, interval=0.01)

        # The four-account pool rotates in batches of one; after the whole pool has taken one turn the run ends itself.
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=8, interval=0.02)
        assert done["run"]["finishedAt"]
        assert all(a["activitiesCompleted"] == 1 for a in done["accounts"])
        assert all(a["status"] == "stopped" for a in done["accounts"])
        assert app.runner.max_browsers == 1 and app.worker.max_sessions == 1 and app.runner.list_sessions() == []
        assert app.worker.peak_sessions == 1 and app.worker.session_open_calls == 4
        assert done["run"]["onlineAccounts"] == 0 and done["run"]["currentMaxBrowsers"] == 1
        assert done["modules"][0]["online"] == 0 and done["modules"][0]["executing"] == 0 and done["modules"][0]["waiting"] == 0
        assert api(base, "GET", "/api/resident/active")[1]["run"] is None
        assert app.worker.macro_max.get("module_a", 0) <= 1 and app.worker.macro_total_max <= 1
        code, audit = api(base, "GET", "/api/resident/runs/" + rid + "/audit")
        assert code == 200 and audit["task"]["intervalRangeMs"] == [1600, 1700] and audit["task"]["moduleMode"] is True
        assert len(audit["modules"]) == 1
        for account in audit["accounts"]:
            assert account["moduleId"] == "module_a" and account["moduleName"] == "模块 A"
            ids = [step["macroId"] for step in account["steps"]]
            assert len(ids) == 1 and set(ids).issubset(set(macros))
            assert all(step.get("moduleId") == "module_a" for step in account["steps"])
    finally:
        stop_module_server(server, app)

def test_resident_modules_reject_over_limit_unique_accounts_and_total_concurrency(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=2)
    base = app.base_url
    try:
        tune_resident(app)
        extra = [f"tester-{index:02d}" for index in range(59)]
        for index, uid in enumerate(extra):
            status, _ = api(base, "POST", "/api/accounts", {"userId": uid, "role": "操作员", "displayName": f"虚拟账号{index}"})
            assert status == 201
        all_ids = ["alice", "bob", "carol", "dave", "erin", "frank", *extra]
        assert len(all_ids) == 65
        pools = {mid: CAL[mid][:2] for mid in ("module_a", "module_b", "module_c", "module_d")}
        groups = [all_ids[0:17], all_ids[17:34], all_ids[34:50], all_ids[50:65]]
        too_many = {
            "accountSource": "custom",
            "modules": [
                {"moduleId": mid, "macroIds": pools[mid], "userIds": group, "concurrency": 1}
                for mid, group in zip(("module_a", "module_b", "module_c", "module_d"), groups)
            ],
        }
        code, error = api(base, "POST", "/api/resident/runs", too_many)
        assert code == 400 and error["error"]["code"] == "INVALID_RESIDENT"
        assert "64" in error["error"]["message"] and "65" in error["error"]["message"]
        shared = all_ids[:17]
        too_concurrent = {
            "accountSource": "custom",
            "modules": [
                {"moduleId": mid, "macroIds": pools[mid], "userIds": shared, "concurrency": 17}
                for mid in ("module_a", "module_b", "module_c", "module_d")
            ],
        }
        code, error = api(base, "POST", "/api/resident/runs", too_concurrent)
        assert code == 400 and error["error"]["code"] == "INVALID_RESIDENT"
        assert "并发" in error["error"]["message"] and "68" in error["error"]["message"]
        assert app.store.list_resident_runs() == []
        assert app.runner.max_browsers == 2 and app.runner.list_sessions() == []
        assert api(base, "GET", "/api/resident/active")[1]["run"] is None
    finally:
        stop_module_server(server, app)


def test_resident_overlapping_accounts_run_modules_in_same_batch_and_pool_pass_completes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=2)
    base = app.base_url
    try:
        tune_resident(app, interval=(1300, 1400), initial=10, jitter_ms=0, backoff=(10, 20), poll=0.01)
        app.worker.login_delay = 0.02
        app.worker.macro_delay = 0.05
        macros_a = CAL["module_a"][:3]
        macros_b = CAL["module_b"][:3]
        payload = {
            "accountSource": "custom", "title": "重叠账号批次轮转", "seed": 13,
            "modules": [
                {"moduleId": "module_a", "macroIds": macros_a, "userIds": ["alice", "bob"], "concurrency": 1},
                {"moduleId": "module_b", "macroIds": macros_b, "userIds": ["alice", "carol"], "concurrency": 1},
            ],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        run = started["run"]
        assert run["poolSize"] == 3 and run["concurrencyTotal"] == 2 and run["moduleMode"] is True
        assert run["originalMaxBrowsers"] == 2 and run["raisedMaxBrowsers"] is True and run["currentMaxBrowsers"] == 3
        assert started["config"]["modules"][0]["userIds"] == ["alice", "bob"]
        assert started["config"]["modules"][1]["userIds"] == ["alice", "carol"]
        assert len(started["accounts"]) == 3
        assert {account["userId"]: account["moduleIds"] for account in started["accounts"]} == {
            "alice": ["module_a", "module_b"], "bob": ["module_a"], "carol": ["module_b"],
        }
        assert {account["userId"]: account["moduleId"] for account in started["accounts"]} == {
            "alice": "module_a", "bob": "module_a", "carol": "module_b",
        }
        started_initial = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert all(a["status"] == "waiting" and not a["sessionOnline"] for a in started_initial["accounts"])
        assert app.runner.list_sessions() == []

        # Batch 1: module A and module B each rotate to alice; only alice logs in once and runs one macro for each module sequentially.
        first = wait_for(lambda: (lambda s: s if sum(a["activitiesCompleted"] for a in s["accounts"]) == 2 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=4, interval=0.01)
        counts = {a["userId"]: a["activitiesCompleted"] for a in first["accounts"]}
        assert counts == {"alice": 2, "bob": 0, "carol": 0}
        assert {a["userId"]: (a["status"], a["sessionOnline"]) for a in first["accounts"]} == {
            "alice": ("active", True), "bob": ("waiting", False), "carol": ("waiting", False),
        }
        for item in first["modules"]:
            assert item["online"] == 1 and item["concurrency"] == 1 and item["executing"] == 0
        assert len(app.runner.list_sessions()) == 1 and app.runner.max_browsers == 3
        assert app.worker.peak_sessions == 1

        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=6, interval=0.02)
        assert done["run"]["finishedAt"] and app.runner.max_browsers == 2 and app.worker.max_sessions == 2 and app.runner.list_sessions() == []
        assert all(a["status"] == "stopped" for a in done["accounts"])
        assert app.worker.macro_max.get("module_a", 0) <= 1 and app.worker.macro_max.get("module_b", 0) <= 1
        assert app.worker.macro_total_max <= 2
        assert app.worker.login_calls == 3 and app.worker.login_max <= 2
        assert sum(1 for method, _params in app.worker.calls if method == "session.open") == 3
        assert app.worker.session_open_calls == 3 and app.worker.peak_sessions == 2
        code, audit = api(base, "GET", "/api/resident/runs/" + rid + "/audit")
        assert code == 200
        audit_by_user = {account["userId"]: account for account in audit["accounts"]}
        alice = audit_by_user["alice"]
        assert alice["moduleIds"] == ["module_a", "module_b"]
        steps = alice["steps"]
        assert len(steps) == 2 and [step["moduleId"] for step in steps] == ["module_a", "module_b"]
        assert all(step.get("batchSeq") == 1 for step in steps)
        assert all(step["macroId"] in set(macros_a if step["moduleId"] == "module_a" else macros_b) for step in steps)
        assert all(left["macroId"] != right["macroId"] for left, right in zip(steps, steps[1:]))
        bob_steps = audit_by_user["bob"]["steps"]
        carol_steps = audit_by_user["carol"]["steps"]
        assert len(bob_steps) == 1 and bob_steps[0]["moduleId"] == "module_a" and bob_steps[0]["macroId"] in set(macros_a)
        assert len(carol_steps) == 1 and carol_steps[0]["moduleId"] == "module_b" and carol_steps[0]["macroId"] in set(macros_b)
        assert all(step.get("batchSeq") == 2 for step in bob_steps + carol_steps)
        assert all(mid in set(macros_a) for mid, mod in app.worker.macro_calls if mod == "module_a")
        assert all(mid in set(macros_b) for mid, mod in app.worker.macro_calls if mod == "module_b")
    finally:
        stop_module_server(server, app)
def test_resident_daily_sample_reuses_overlapping_module_membership(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=3)
    base = app.base_url
    try:
        tune_resident(app, interval=(1300, 1400), initial=10, poll=0.01)
        app.worker.macro_delay = 0.02
        daily_payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 41,
            "modules": [
                {"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob"], "concurrency": 1},
                {"moduleId": "module_b", "macroIds": CLASS_DAILY, "userIds": ["alice", "carol"], "concurrency": 2},
            ],
        }
        code, daily = api(base, "POST", "/api/sim/runs", daily_payload)
        assert code == 202, daily
        daily_id = daily["id"]
        daily_done = wait_for(lambda: (lambda s: s if s["status"] == "completed" else None)(api(base, "GET", "/api/sim/runs/" + daily_id)[1]), timeout=10)
        assert daily_done["userCount"] == 3
        assert [module["userIds"] for module in daily_done["config"]["modules"]] == [["alice", "bob"], ["alice", "carol"]]
        macros_a = CAL["module_a"][:2]
        macros_b = CAL["module_b"][:2]
        sample_req = {
            "accountSource": "daily-sample", "dailyRunId": daily_id, "title": "重叠样本沿用", "seed": 11,
            "modules": [
                {"moduleId": "module_a", "macroIds": macros_a, "concurrency": 1},
                {"moduleId": "module_b", "macroIds": macros_b, "concurrency": 2},
            ],
        }
        base_opens = app.worker.session_open_calls
        app.worker.peak_sessions = 0
        code, started = api(base, "POST", "/api/resident/runs", sample_req)
        assert code == 202, started
        rid = started["run"]["id"]
        assert started["run"]["poolSize"] == 3 and started["run"]["concurrencyTotal"] == 3 and started["config"]["batchSize"] == 3
        assert started["config"]["modules"][0]["userIds"] == ["alice", "bob"]
        assert started["config"]["modules"][1]["userIds"] == ["alice", "carol"]
        assert {account["userId"]: account["moduleIds"] for account in started["accounts"]} == {
            "alice": ["module_a", "module_b"], "bob": ["module_a"], "carol": ["module_b"],
        }
        running = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert all(a["status"] == "waiting" and not a["sessionOnline"] for a in running["accounts"])
        assert running["run"]["onlineAccounts"] == 0 and len(app.runner.list_sessions()) == 0 and app.runner.max_browsers == 3
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=8, interval=0.02)
        assert done["run"]["finishedAt"] and app.runner.list_sessions() == [] and app.runner.max_browsers == 3
        assert app.worker.peak_sessions == 3 and app.worker.session_open_calls == base_opens + 5
        assert {account["userId"]: account["activitiesCompleted"] for account in done["accounts"]} == {"alice": 3, "bob": 1, "carol": 2}
        code, audit = api(base, "GET", "/api/resident/runs/" + rid + "/audit")
        assert code == 200
        audit_by_user = {account["userId"]: account for account in audit["accounts"]}
        alice = audit_by_user["alice"]
        module_ids = [step["moduleId"] for step in alice["steps"]]
        assert module_ids == ["module_a", "module_b", "module_b"]
        assert all(step["macroId"] in set(macros_a if step["moduleId"] == "module_a" else macros_b) for step in alice["steps"])
        assert all(left["macroId"] != right["macroId"] for left, right in zip(alice["steps"], alice["steps"][1:]))
        assert audit_by_user["bob"]["moduleIds"] == ["module_a"] and len(audit_by_user["bob"]["steps"]) == 1
        assert audit_by_user["carol"]["moduleIds"] == ["module_b"] and len(audit_by_user["carol"]["steps"]) == 2
    finally:
        stop_module_server(server, app)
def test_resident_login_gate_k2_is_separate_from_activity_n(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=2)
    base = app.base_url
    try:
        tune_resident(app, interval=(1400, 1400), initial=5, backoff=(10, 20), poll=0.01)
        app.worker.login_delay = 0.08
        app.worker.macro_delay = 0.005
        payload = {
            "accountSource": "custom", "seed": 5,
            "modules": [
                {"moduleId": "module_a", "macroIds": CAL["module_a"][:2], "userIds": ["alice", "bob", "carol"], "concurrency": 1},
                {"moduleId": "module_b", "macroIds": CAL["module_b"][:2], "userIds": ["bob", "carol"], "concurrency": 1},
            ],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        assert started["run"]["originalMaxBrowsers"] == 2 and started["run"]["raisedMaxBrowsers"] is True and started["run"]["currentMaxBrowsers"] == 3
        assert started["run"]["concurrencyTotal"] == 2
        assert all(a["status"] == "waiting" and not a["sessionOnline"] for a in started["accounts"])
        assert app.runner.list_sessions() == []
        # Batch 1 logs in alice (module A) and bob (module B) concurrently; both pass the K=2 login gate while activity N=1 still applies.
        first = wait_for(lambda: (lambda s: s if sum(a["activitiesCompleted"] for a in s["accounts"]) == 2 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=10, interval=0.01)
        assert {account["userId"]: account["activitiesCompleted"] for account in first["accounts"]} == {"alice": 1, "bob": 1, "carol": 0}
        assert len(app.runner.list_sessions()) == 2 and app.worker.peak_sessions == 2
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=10, interval=0.02)
        assert done["run"]["finishedAt"]
        assert {account["userId"]: account["activitiesCompleted"] for account in done["accounts"]} == {"alice": 1, "bob": 2, "carol": 1}
        assert app.worker.login_calls == 4 and app.worker.login_max == 2
        assert app.worker.session_open_calls == 4 and app.worker.peak_sessions == 2
        assert app.worker.macro_max.get("module_a") == 1 and app.worker.macro_max.get("module_b") == 1
        assert app.worker.macro_total_max <= 2
        assert app.runner.max_browsers == 2 and app.worker.max_sessions == 2 and app.runner.list_sessions() == []
        assert all(account["status"] == "stopped" for account in done["accounts"])
    finally:
        stop_module_server(server, app)
def test_resident_transient_login_retry_success_on_clean_session(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=2)
    base = app.base_url
    try:
        tune_resident(app, interval=(60_000, 61_000), initial=80, backoff=(250, 250), poll=0.01)
        app.worker.login_errors = ["Page.loadEventFired: timeout"]
        app.worker.macro_delay = 0.2
        payload = {
            "accountSource": "custom", "seed": 6,
            "modules": [{"moduleId": "module_a", "macroIds": CAL["module_a"][:2], "userIds": ["alice"], "concurrency": 1}],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        wait_for(lambda: app.worker.login_calls == 1 and app.worker.login_errors == [], timeout=3, interval=0.01)
        during = api(base, "GET", "/api/resident/runs/" + rid)[1]
        account = during["accounts"][0]
        assert account["status"] == "starting" and account["error"] is None and account["activitiesCompleted"] == 0
        assert account["loginAttempts"] == 1
        # Retry opens a clean session; before the initial batch offset expires the account is active and online.
        ready = wait_for(lambda: (lambda s: s if s["accounts"][0]["status"] == "active" and s["accounts"][0]["sessionOnline"] and s["accounts"][0].get("loginAttempts") == 2 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=4, interval=0.005)
        account = ready["accounts"][0]
        assert app.worker.login_calls == 2 and len(app.worker.login_session_ids) == 2
        assert app.worker.login_session_ids[0] != app.worker.login_session_ids[1]
        assert account["error"] is None
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=4, interval=0.01)
        account = done["accounts"][0]
        assert account["status"] == "stopped" and account["error"] is None
        assert account["activitiesCompleted"] == 1 and account["lastResult"] == "completed"
        assert all(mid in CAL["module_a"][:2] for mid, _mod in app.worker.macro_calls)
        assert app.runner.list_sessions() == [] and app.runner.max_browsers == 2 and app.worker.max_sessions == 2
    finally:
        stop_module_server(server, app)
def test_resident_login_exhaustion_keeps_run_for_manual_recovery_and_non_retry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=1)
    base = app.base_url
    try:
        tune_resident(app, interval=(60_000, 61_000), initial=20, backoff=(10, 20), poll=0.01)
        app.worker.login_errors = ["Page.loadEventFired: timeout", "Page.readyState: loading"]
        payload = {
            "accountSource": "custom", "seed": 8,
            "modules": [{"moduleId": "module_a", "macroIds": CAL["module_a"][:2], "userIds": ["alice"], "concurrency": 1}],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        snap = wait_for(lambda: (lambda s: s if s["accounts"][0]["status"] == "needs_attention" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=6, interval=0.01)
        account = snap["accounts"][0]
        assert snap["run"]["status"] == "running"
        assert app.worker.login_calls == 2 and app.worker.macro_calls == []
        assert account["loginAttempts"] == 2
        assert "共尝试 2 次" in account["error"] and "最后阶段：login" in account["error"] and "Page.readyState" in account["error"]
        assert account["sessionOnline"] is False and account["activitiesCompleted"] == 0
        assert app.runner.list_sessions() == [] and app.runner.max_browsers == 1
        time.sleep(0.3)
        assert app.worker.login_calls == 2  # needs_attention is not retried automatically
        still = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert still["run"]["status"] == "running" and still["accounts"][0]["status"] == "needs_attention"

        code, paused = api(base, "POST", "/api/resident/runs/" + rid + "/pause", {})
        assert code == 200 and paused["run"]["status"] == "paused"
        code, error = api(base, "POST", "/api/resident/runs/" + rid + "/accounts/alice/resume", {})
        assert code == 400 and "暂停" in error["error"]["message"]
        assert app.worker.login_calls == 2
        code, resumed = api(base, "POST", "/api/resident/runs/" + rid + "/resume", {})
        assert code == 200 and resumed["run"]["status"] == "running"

        # A failed account that never took part in a batch is not "covered"; after manual recovery it executes a batch and the run completes.
        code, recovered = api(base, "POST", "/api/resident/runs/" + rid + "/accounts/alice/resume", {})
        assert code == 200, recovered
        account = recovered["accounts"][0]
        assert account["status"] == "waiting" and account["error"] is None
        assert account["moduleId"] == "module_a" and account["moduleName"] == "模块 A"
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=4, interval=0.02)
        account = done["accounts"][0]
        assert app.worker.login_calls == 3 and account["status"] == "stopped" and account["error"] is None
        assert account["activitiesCompleted"] == 1 and account["lastResult"] == "completed"
        assert account["lastMacroId"] in CAL["module_a"][:2] and account["moduleId"] == "module_a"
        assert account["sessionOnline"] is False
        assert app.runner.list_sessions() == [] and app.runner.max_browsers == 1

        # Authentication failure is not transient: one attempt only, immediately needs_attention; run stays open until stopped.
        app.worker.login_calls = 0
        app.worker.login_session_ids.clear()
        app.worker.macro_calls.clear()
        app.worker.login_errors = ["登录后页面未在限定时间内离开登录页，请检查账号密码或页面验证要求"]
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid2 = started["run"]["id"]
        snap = wait_for(lambda: (lambda s: s if s["accounts"][0]["status"] == "needs_attention" else None)(api(base, "GET", "/api/resident/runs/" + rid2)[1]), timeout=6, interval=0.02)
        account = snap["accounts"][0]
        assert snap["run"]["status"] == "running"
        assert app.worker.login_calls == 1 and app.worker.macro_calls == []
        assert "共尝试 1 次" in account["error"] and "最后阶段：login" in account["error"] and "账号密码" in account["error"]
        assert account["loginAttempts"] == 1 and account["sessionOnline"] is False
        code, stopped = api(base, "POST", "/api/resident/runs/" + rid2 + "/stop", {})
        assert code == 200 and stopped["run"]["status"] == "stopped" and app.runner.list_sessions() == []
    finally:
        stop_module_server(server, app)
def test_resident_daily_sample_reuse_locks_accounts_and_modules(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=3)
    base = app.base_url
    try:
        tune_resident(app, interval=(1400, 1450), initial=10, poll=0.01)
        app.worker.macro_delay = 0.01
        daily_payload = {
            "scenarioId": "daily-readonly", "intensity": "light", "seed": 5,
            "modules": [
                {"moduleId": "module_a", "macroIds": BASE_DAILY, "userIds": ["alice", "bob"], "concurrency": 1},
                {"moduleId": "module_b", "macroIds": CLASS_DAILY, "userIds": ["carol"], "concurrency": 1},
            ],
        }
        code, daily = api(base, "POST", "/api/sim/runs", daily_payload)
        assert code == 202, daily
        daily_id = daily["id"]
        daily_done = wait_for(lambda: (lambda s: s if s["status"] == "completed" else None)(api(base, "GET", "/api/sim/runs/" + daily_id)[1]), timeout=8)
        assert daily_done["config"]["modules"][0]["userIds"] == ["alice", "bob"]
        assert daily_done["config"]["modules"][1]["userIds"] == ["carol"]

        base_macros = CAL["module_a"][:3]
        class_macros = CAL["module_b"][:2]
        sample_modules = [
            {"moduleId": "module_a", "macroIds": base_macros, "concurrency": 1},
            {"moduleId": "module_b", "macroIds": class_macros, "concurrency": 1},
        ]
        sample_req = {"accountSource": "daily-sample", "dailyRunId": daily_id, "title": "沿用样本", "seed": 9, "modules": sample_modules}
        base_opens = app.worker.session_open_calls
        app.worker.peak_sessions = 0
        code, started = api(base, "POST", "/api/resident/runs", sample_req)
        assert code == 202, started
        rid = started["run"]["id"]
        run = started["run"]
        assert run["accountSource"] == "daily-sample" and run["dailyRunId"] == daily_id
        assert run["poolSize"] == 3 and run["concurrencyTotal"] == 2 and run["moduleMode"] is True
        assert run["originalMaxBrowsers"] == 3 and run["raisedMaxBrowsers"] is False and run["currentMaxBrowsers"] == 3
        assignment = {a["userId"]: (a["moduleId"], a["moduleName"]) for a in started["accounts"]}
        assert assignment == {"alice": ("module_a", "模块 A"), "bob": ("module_a", "模块 A"), "carol": ("module_b", "模块 B")}
        stored = {m["moduleId"]: m for m in started["config"]["modules"]}
        assert stored["module_a"]["userIds"] == ["alice", "bob"] and stored["module_a"]["macroIds"] == base_macros and stored["module_a"]["macroCount"] == 3
        assert stored["module_b"]["userIds"] == ["carol"] and stored["module_b"]["macroIds"] == class_macros and stored["module_b"]["macroCount"] == 2
        assert stored["module_a"]["concurrency"] == 1 and stored["module_b"]["concurrency"] == 1
        running = wait_for(lambda: (lambda s: s if sum(a["activitiesCompleted"] for a in s["accounts"]) == 2 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=8, interval=0.01)
        assert {a["userId"]: (a["status"], a["sessionOnline"]) for a in running["accounts"]} == {
            "alice": ("active", True), "bob": ("waiting", False), "carol": ("active", True),
        }
        assert len(app.runner.list_sessions()) == 2 and app.worker.peak_sessions == 2
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=8, interval=0.02)
        assert done["run"]["finishedAt"] and app.runner.list_sessions() == []
        assert app.runner.max_browsers == 3 and app.worker.max_sessions == 3
        assert app.worker.session_open_calls == base_opens + 4 and app.worker.peak_sessions == 2
        assert {a["userId"]: a["activitiesCompleted"] for a in done["accounts"]} == {"alice": 1, "bob": 1, "carol": 2}
        code, audit = api(base, "GET", "/api/resident/runs/" + rid + "/audit")
        assert code == 200
        for account in audit["accounts"]:
            expected_macros = set(base_macros if account["userId"] in {"alice", "bob"} else class_macros)
            expected_module = "module_a" if account["userId"] in {"alice", "bob"} else "module_b"
            assert account["moduleId"] == expected_module
            ids = [step["macroId"] for step in account["steps"]]
            assert ids and set(ids).issubset(expected_macros)
            assert all(left != right for left, right in zip(ids, ids[1:]))
            assert all(step["moduleId"] == expected_module for step in account["steps"])

        # Without dailyRunId the latest finished daily sample is used automatically; the run also auto-completes.
        code, again = api(base, "POST", "/api/resident/runs", {"modules": sample_modules, "seed": 10, "accountSource": "daily-sample"})
        assert code == 202, again
        assert again["run"]["dailyRunId"] == daily_id and again["run"]["poolSize"] == 3
        assert {a["userId"]: a["moduleId"] for a in again["accounts"]} == {"alice": "module_a", "bob": "module_a", "carol": "module_b"}
        done_again = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + again["run"]["id"])[1]), timeout=8, interval=0.02)
        assert done_again["run"]["finishedAt"] and app.runner.list_sessions() == [] and app.runner.max_browsers == 3

        bad_requests = [
            {"accountSource": "daily-sample", "dailyRunId": daily_id, "modules": [sample_modules[0]]},
            {"accountSource": "daily-sample", "dailyRunId": daily_id, "modules": sample_modules + [{"moduleId": "module_d", "macroIds": CAL["module_d"][:2], "concurrency": 1}]},
            {"accountSource": "daily-sample", "dailyRunId": daily_id, "modules": [{"moduleId": "module_a", "macroIds": base_macros + ["ACT-0062"], "concurrency": 1}, sample_modules[1]]},
            {"accountSource": "daily-sample", "dailyRunId": daily_id, "modules": [{"moduleId": "module_a", "macroIds": base_macros + ["ACT-0015"], "concurrency": 1}, sample_modules[1]]},
            {"accountSource": "daily-sample", "dailyRunId": daily_id, "modules": [{"moduleId": "module_a", "macroIds": base_macros, "concurrency": 3}, sample_modules[1]]},
            {"accountSource": "daily-sample", "dailyRunId": daily_id, "modules": [{"moduleId": "module_a", "macroIds": base_macros[:1], "concurrency": 1}, sample_modules[1]]},
        ]
        for bad in bad_requests:
            code, error = api(base, "POST", "/api/resident/runs", bad)
            assert code == 400 and error["error"]["message"], (bad, code, error)

        # A legacy daily run has no module ownership metadata and cannot seed the new module scheduler.
        legacy = {"scenarioId": "daily-readonly", "intensity": "light", "seed": 2, "userIds": ["alice"], "macroIds": ["ACT-0002", "ACT-0005"]}
        code, old_daily = api(base, "POST", "/api/sim/runs", legacy)
        assert code == 202, old_daily
        wait_for(lambda: api(base, "GET", "/api/sim/runs/" + old_daily["id"])[1]["status"] == "completed", timeout=8)
        code, error = api(base, "POST", "/api/resident/runs", {"accountSource": "daily-sample", "dailyRunId": old_daily["id"], "modules": [{"moduleId": "module_a", "macroIds": base_macros, "concurrency": 1}]})
        assert code == 400 and "缺少有效" in error["error"]["message"]
    finally:
        stop_module_server(server, app)


def test_resident_resume_account_waits_for_old_worker_cleanup_without_stuck_starting(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=1)
    base = app.base_url
    try:
        tune_resident(app, interval=(60_000, 61_000), initial=20, backoff=(10, 20))
        app.residents.resume_join_timeout_s = 0.2
        app.worker.login_errors = ["Page.loadEventFired: timeout", "Page.readyState: loading"]
        app.worker.close_delay = 1.2
        payload = {
            "accountSource": "custom", "seed": 12,
            "modules": [{"moduleId": "module_a", "macroIds": CAL["module_a"][:2], "userIds": ["alice"], "concurrency": 1}],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        failed = wait_for(lambda: (lambda s: s if s["accounts"][0]["status"] == "needs_attention" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=6, interval=0.01)
        original_error = failed["accounts"][0]["error"]
        assert failed["accounts"][0]["loginAttempts"] == 2 and "共尝试 2 次" in original_error
        assert app.worker.login_calls == 2
        # The old worker is still blocked closing its failed session. Recovery must refuse without mutating the terminal row.
        began = time.monotonic()
        code, error = api(base, "POST", "/api/resident/runs/" + rid + "/accounts/alice/resume", {})
        assert code == 400 and "收尾" in error["error"]["message"] and "稍后重试" in error["error"]["message"]
        assert time.monotonic() - began >= 0.15
        still_failed = api(base, "GET", "/api/resident/runs/" + rid)[1]["accounts"][0]
        assert still_failed["status"] == "needs_attention" and still_failed["error"] == original_error
        assert still_failed["loginAttempts"] == 2 and app.worker.login_calls == 2
        # Once the old worker finishes cleanup, a retry succeeds, resets attempts/error and re-enters quickly with the same module.
        wait_for(lambda: len(app.runner.list_sessions()) == 0, timeout=4, interval=0.02)
        app.worker.close_delay = 0.0
        time.sleep(0.05)
        code, recovered = api(base, "POST", "/api/resident/runs/" + rid + "/accounts/alice/resume", {})
        assert code == 200, recovered
        account = recovered["accounts"][0]
        assert account["status"] == "waiting" and account["error"] is None
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=4, interval=0.02)
        account = done["accounts"][0]
        assert account["status"] == "stopped" and account["error"] is None
        assert account["activitiesCompleted"] == 1 and account["lastResult"] == "completed"
        assert account["moduleId"] == "module_a" and app.worker.login_calls == 3
        assert app.runner.list_sessions() == [] and app.runner.max_browsers == 1
    finally:
        stop_module_server(server, app)


def test_resident_batches_start_interval_per_module_rotation_and_pool_pass_completion(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, max_browsers=2)
    base = app.base_url
    try:
        tune_resident(app, interval=(1500, 1600), initial=20, poll=0.01)
        app.worker.macro_delay = 0.02
        macros = CAL["module_a"][:3]
        payload = {
            "accountSource": "custom", "seed": 21,
            "modules": [{"moduleId": "module_a", "macroIds": macros, "userIds": ["alice", "bob", "carol", "dave", "erin"], "concurrency": 2}],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        assert started["run"]["poolSize"] == 5 and started["run"]["concurrencyTotal"] == 2
        assert started["config"]["batchSize"] == 2 and started["run"]["intervalRangeMs"] == [1500, 1600]
        initial = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert all(a["status"] == "waiting" and not a["sessionOnline"] for a in initial["accounts"])
        assert app.runner.list_sessions() == []
        # Batch 1 runs exactly N=2 accounts (alice,bob); only they are logged in, and they stay online until the next batch starts.
        first = wait_for(lambda: (lambda s: s if sum(a["activitiesCompleted"] for a in s["accounts"]) == 2 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=4, interval=0.01)
        assert {a["userId"]: a["activitiesCompleted"] for a in first["accounts"]} == {"alice": 1, "bob": 1, "carol": 0, "dave": 0, "erin": 0}
        assert {a["userId"]: (a["status"], a["sessionOnline"]) for a in first["accounts"]} == {
            "alice": ("active", True), "bob": ("active", True), "carol": ("waiting", False), "dave": ("waiting", False), "erin": ("waiting", False),
        }
        assert len(app.runner.list_sessions()) == 2 and app.worker.peak_sessions == 2
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=8, interval=0.02)
        assert done["run"]["finishedAt"]
        assert {a["userId"]: a["activitiesCompleted"] for a in done["accounts"]} == {"alice": 2, "bob": 1, "carol": 1, "dave": 1, "erin": 1}
        assert app.worker.macro_max.get("module_a", 0) <= 2 and app.worker.macro_total_max <= 2
        assert set(app.worker.macro_max) == {"module_a"}
        assert app.runner.list_sessions() == [] and app.runner.max_browsers == 2 and app.worker.max_sessions == 2
        assert app.worker.session_open_calls == 6 and app.worker.peak_sessions == 2
        code, audit = api(base, "GET", "/api/resident/runs/" + rid + "/audit")
        assert code == 200
        by_batch: dict[int, list[tuple[str, float]]] = {}
        for account in audit["accounts"]:
            for step in account["steps"]:
                assert step["moduleId"] == "module_a" and step["macroId"] in set(macros)
                by_batch.setdefault(int(step["batchSeq"]), []).append((account["userId"], parse_ts(step["startedAt"])))
        assert sorted(by_batch) == [1, 2, 3]
        assert {uid for uid, _ts in by_batch[1]} == {"alice", "bob"}
        assert {uid for uid, _ts in by_batch[2]} == {"carol", "dave"}
        assert {uid for uid, _ts in by_batch[3]} == {"alice", "erin"}
        starts = [min(ts for _uid, ts in by_batch[seq]) for seq in (1, 2, 3)]
        gaps_ms = [round((starts[index + 1] - starts[index]) * 1000) for index in range(2)]
        assert all(1300 <= gap <= 2000 for gap in gaps_ms), gaps_ms
    finally:
        stop_module_server(server, app)


def test_resident_sessions_stay_logged_in_until_next_batch_and_n_caps_logged_in_users(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_module_server(tmp_path, monkeypatch, login=True, max_browsers=2)
    base = app.base_url
    try:
        tune_resident(app, interval=(1500, 1600), initial=10, jitter_ms=0, backoff=(10, 20), poll=0.01)
        app.worker.login_delay = 0.02
        app.worker.macro_delay = 0.01
        macros_a = CAL["module_a"][:3]
        macros_b = CAL["module_b"][:3]
        payload = {
            "accountSource": "custom", "seed": 17,
            "modules": [
                {"moduleId": "module_a", "macroIds": macros_a, "userIds": ["alice", "bob", "carol", "dave"], "concurrency": 2},
                {"moduleId": "module_b", "macroIds": macros_b, "userIds": ["alice", "bob", "carol", "dave"], "concurrency": 2},
            ],
        }
        code, started = api(base, "POST", "/api/resident/runs", payload)
        assert code == 202, started
        rid = started["run"]["id"]
        assert started["run"]["poolSize"] == 4 and started["run"]["concurrencyTotal"] == 4
        # Nobody logs in at startup: the whole 4-account pool stays logged out until the first batch picks alice+bob.
        initial = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert all(a["status"] == "waiting" and not a["sessionOnline"] for a in initial["accounts"])
        assert app.runner.list_sessions() == [] and app.worker.login_calls == 0
        # Batch 1 (N=2 per module, same accounts in both modules) logs in only alice+bob; they run 2 macros each and stay online.
        first = wait_for(lambda: (lambda s: s if sum(a["activitiesCompleted"] for a in s["accounts"]) == 4 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=6, interval=0.01)
        assert {a["userId"]: a["activitiesCompleted"] for a in first["accounts"]} == {"alice": 2, "bob": 2, "carol": 0, "dave": 0}
        assert {a["userId"]: (a["status"], a["sessionOnline"]) for a in first["accounts"]} == {
            "alice": ("active", True), "bob": ("active", True), "carol": ("waiting", False), "dave": ("waiting", False),
        }
        assert len(app.runner.list_sessions()) == 2 and app.worker.peak_sessions == 2 and app.runner.max_browsers == 4
        assert app.worker.login_calls == 2 and app.worker.park_calls == 0
        # Batch 2 releases alice+bob before logging in carol+dave; logged-in sessions never exceed concurrency N=2.
        done = wait_for(lambda: (lambda s: s if s["run"]["status"] == "completed" else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=8, interval=0.02)
        assert done["run"]["finishedAt"]
        assert {a["userId"]: a["activitiesCompleted"] for a in done["accounts"]} == {"alice": 2, "bob": 2, "carol": 2, "dave": 2}
        assert app.worker.login_calls == 4 and app.worker.login_max == 2
        assert app.worker.session_open_calls == 4 and app.worker.peak_sessions == 2
        assert app.worker.park_calls == 0
        assert all(a["status"] == "stopped" for a in done["accounts"])
        assert app.runner.list_sessions() == [] and app.runner.max_browsers == 2 and app.worker.max_sessions == 2
    finally:
        stop_module_server(server, app)
