from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

import pytest

import test_assistant.server as server_module
from test_assistant.config import Settings


class SimFakeWorker:
    instances: list["SimFakeWorker"] = []

    def __init__(self, *args, **kwargs) -> None:
        self.handler = None
        self.env = dict(kwargs.get("env") or {})
        self.max_sessions = int(self.env.get("TEST_ASSISTANT_MAX_BROWSERS", "2"))
        self.calls: list[tuple[str, dict]] = []
        self.sessions: dict[str, dict] = {}
        self.parked_sessions: set[str] = set()
        self.park_calls = 0
        self.next_session = 0
        self.lock = threading.Lock()
        self.repl_error = None
        self.challenge_on_ax = False
        self._ax_challenged = False
        self.fail_transient_count = 0
        self.always_fail_target = False
        self.heal_mode = False
        SimFakeWorker.instances.append(self)

    def start(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def set_notification_handler(self, handler) -> None:
        self.handler = handler

    def pool_view(self) -> dict:
        return {"maxSessions": self.max_sessions, "active": len(self.sessions), "waiting": 0, "sessions": []}

    def call(self, method: str, params: dict | None = None, *, timeout=None):
        params = params or {}
        with self.lock:
            self.calls.append((method, params))
        if method == "ping":
            return {"protocolVersion": 1, "pid": 1, "pool": self.pool_view()}
        if method == "diagnostics.browser":
            return {"found": True, "executable": "C:/fake/chrome.exe", "checked": ["C:/fake/chrome.exe"], "headless": True, "source": "explicit"}
        if method == "pool.setMaxSessions":
            self.max_sessions = int(params["maxSessions"])
            return self.pool_view()
        if method == "session.open":
            with self.lock:
                self.next_session += 1
                sid = f"session-{self.next_session}"
                self.sessions[sid] = {"sessionId": sid, "userId": params.get("userId"), "role": params.get("role"), "headless": True}
                return self.sessions[sid]
        if method == "session.park":
            with self.lock:
                self.park_calls += 1
                self.parked_sessions.add(str(params["sessionId"]))
            return {"parked": True}
        if method == "session.close":
            with self.lock:
                self.sessions.pop(params["sessionId"], None)
                self.parked_sessions.discard(str(params.get("sessionId")))
            return {"closed": True}
        if method == "repl.eval":
            code = str(params.get("code") or "")
            if self.repl_error:
                return {"ok": False, "error": self.repl_error, "durationMs": 2}
            if self.heal_mode and "app.example.invalid" in code and "REPAIRED_MARKER" not in code:
                return {"ok": False, "error": "ACT-0001 只读页面未加载", "durationMs": 2}
            if self.challenge_on_ax and "app.example.invalid" in code and not self._ax_challenged:
                self._ax_challenged = True
                return {"ok": False, "error": "检测到验证码，请手动完成验证", "durationMs": 3}
            if "app.example.invalid" in code and self.always_fail_target:
                return {"ok": False, "error": "timed out: 模拟网络超时", "durationMs": 2}
            if "app.example.invalid" in code and self.fail_transient_count > 0:
                self.fail_transient_count -= 1
                return {"ok": False, "error": "timed out: 模拟瞬时超时", "durationMs": 2}
            session = self.sessions.get(params["sessionId"])
            if session and self.handler:
                self.handler("browser.action", {
                    "sessionId": params["sessionId"], "ts": "2026-12-22T00:00:00.000Z", "action": "title",
                    "target": "page", "ok": True, "durationMs": 1, "detail": {},
                })
            return {"ok": True, "output": "", "value": "ok", "durationMs": 2}
        raise AssertionError(f"unexpected RPC {method}")


def api(base_url: str, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = Request(base_url + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urlopen(request, timeout=8) as response:
            return response.status, json.loads(response.read().decode("utf-8"))
    except HTTPError as error:
        return error.code, json.loads(error.read().decode("utf-8"))


def wait_for(predicate, timeout: float = 8.0, interval: float = 0.04):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = predicate()
        if last:
            return last
        time.sleep(interval)
    raise AssertionError(f"condition not met; last={last!r}")


def start_sim_server(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, **kwargs):
    monkeypatch.delenv("TEST_ASSISTANT_MAX_BROWSERS", raising=False)
    monkeypatch.setattr(server_module, "WorkerClient", SimFakeWorker)
    options = {
        "repo_root": tmp_path, "data_dir": tmp_path / "data", "port": 0, "dwell": "off",
        "target_url": "http://127.0.0.1:8765/demo/expense", "login": "off",
        "max_browsers": 3,
    }
    options.update(kwargs)
    settings = Settings.create(**options)
    server, app = server_module.create_server(settings)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    for user_id, name in [("alice", "甲"), ("bob", "乙"), ("carol", "丙"), ("dave", "丁"), ("erin", "戊"), ("frank", "己")]:
        status, _ = api(app.base_url, "POST", "/api/accounts", {"userId": user_id, "role": "操作员", "displayName": name})
        assert status == 201
    return server, app


def stop_sim_server(server, app) -> None:
    server.shutdown()
    server.server_close()
    app.close()


def test_simulation_catalog_sampling_run_report_and_export(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        status, catalog = api(base, "GET", "/api/sim/catalog")
        assert status == 200
        profiles = catalog["profiles"]
        assert profiles["totalAccounts"] == 6 and profiles["eligibleCount"] == 6 and profiles["randomAtStart"] is True
        assert [row["label"] for row in profiles["layers"]] == ["常规业务型", "低频间歇型", "高频深度型", "重度批量型", "极低频查询型"]
        assert "eligibleLayers" not in profiles and "sourceError" not in profiles and "matchedAccounts" not in profiles
        assert "alice" not in json.dumps(catalog, ensure_ascii=False)
        scenarios = {item["id"]: item for item in catalog["scenarios"]}
        assert set(scenarios) == {"daily-readonly", "highfreq-read", "light-longtail", "p2-longtail-readonly", "write-isolated"}
        assert scenarios["daily-readonly"]["ready"] is True and scenarios["daily-readonly"]["recommendedUsers"] == 6
        assert scenarios["daily-readonly"]["macroCount"] == 161 and scenarios["daily-readonly"]["ready"] is True
        assert scenarios["light-longtail"]["macroCount"] == 5
        assert scenarios["highfreq-read"]["ready"] is True and scenarios["highfreq-read"]["macroCount"] == 50
        assert scenarios["p2-longtail-readonly"]["ready"] is True and scenarios["p2-longtail-readonly"]["macroCount"] == 111
        assert scenarios["write-isolated"]["ready"] is True and scenarios["write-isolated"]["macroCount"] == 166
        macros = catalog["macros"]
        assert len(macros["enabled"]) == 161 and macros["batches"][0]["id"] == "G0P0P1"
        assert macros["batches"][0]["status"] == "enabled" and macros["batches"][0]["macroCount"] == 50
        batches = {b["id"]: b for b in macros["batches"]}
        assert batches["P2"]["status"] == "enabled" and len(batches["P2"]["macros"]) == 111
        assert batches["write"]["status"] == "isolated" and len(batches["write"]["macros"]) == 166
        assert all(m["readOnly"] is False and m["requiresIsolation"] is True and m["requiresConfirm"] is True for m in batches["write"]["macros"])
        assert len(catalog["templates"]) == 4 and catalog["policy"]["maxRetries"] == 2 and catalog["policy"]["selfHeal"] is True and catalog["presets"] == []
        assert catalog["baseline"]["applicable"] is True and catalog["baseline"]["p0"]["coveragePct"] == 63.92

        # user count and confirmation boundaries
        for bad_count in (0, -1, 6, 1.5, True, "3"):
            code, error = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": bad_count, "intensity": "standard"})
            assert code == 400 and error["error"]["code"] == "INVALID_SIMULATION", (bad_count, code, error)
        code, full = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 6, "intensity": "standard", "seed": 1})
        assert code == 400 and "二次确认" in full["error"]["message"]
        code, refused = api(base, "POST", "/api/sim/runs", {"scenarioId": "unknown-scenario", "userCount": 2, "intensity": "standard"})
        assert code == 400 and "INVALID_SIMULATION" == refused["error"]["code"]

        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 3, "intensity": "standard", "seed": 42})
        assert code == 202, started
        sim_id = started["id"]
        assert started["userCount"] == 3 and started["eligibleCount"] == 6 and sim_id.startswith("sim-")
        snapshot = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]))
        assert snapshot["status"] == "completed" and snapshot["metrics"]["selectedUsers"] == 3
        metrics = snapshot["metrics"]
        assert metrics["plannedSteps"] == 15 and metrics["completedSteps"] == 15 and metrics["failedSteps"] == 0
        assert metrics["succeededUsers"] == 3 and metrics["successRatePct"] == 100.0
        assert metrics["enabledMacros"] == 161 and metrics["triggeredMacros"] > 0 and metrics["macroCoveragePct"] > 0
        assert metrics["retryCount"] == 0 and metrics["circuitOpened"] == 0
        assert sum(metrics["templateCounts"].values()) == 15 and "fiveMinPeakConcurrency" in metrics
        assert sum(row["planned"] for row in snapshot["profileRows"]) == 3
        assert len(snapshot["macroRows"]) == 161 and "ACT-0001" in {row["id"] for row in snapshot["macroRows"]}
        assert snapshot["baseline"]["applicable"] is True and len(snapshot["recentSteps"]) <= 8
        raw = app.store.get_simulation(sim_id)
        assert raw is not None and len(raw["users"]) == 3 and all(row["status"] == "completed" for row in raw["users"])
        selected_users = {row["user_id"] for row in raw["users"]}
        assert selected_users <= {"alice", "bob", "carol", "dave", "erin", "frank"}
        assert started["config"]["profileSource"] == "random-at-start"
        for row in raw["users"]:
            detail = app.store.get_run_detail(row["run_id"])
            assert detail is not None and detail["status"] == "completed" and detail["actions"]
        # same seed/sample size reproduces the same selected users; second run remains separate
        code, second = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 3, "intensity": "standard", "seed": 42})
        assert code == 202 and second["id"] != sim_id
        second_done = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + second["id"])[1]))
        assert second_done["status"] == "completed"
        assert {row["user_id"] for row in app.store.get_simulation(second["id"])["users"]} == selected_users
        status, runs = api(base, "GET", "/api/sim/runs?limit=5")
        assert status == 200 and [item["id"] for item in runs["runs"]][:2] == [second["id"], sim_id]
        with urlopen(base + "/api/sim/runs/" + sim_id + "/report/export?format=json", timeout=8) as response:
            payload = json.loads(response.read().decode("utf-8"))
            assert response.status == 200 and payload["id"] == sim_id and payload["metrics"]["completedSteps"] == 15
        with urlopen(base + "/api/sim/runs/" + sim_id + "/report/export?format=csv", timeout=8) as response:
            csv_text = response.read().decode("utf-8-sig")
            assert response.status == 200 and "metrics" in csv_text and "ACT-0001" in csv_text
        code, bad_export = api(base, "GET", "/api/sim/runs/" + sim_id + "/report/export?format=xml")
        assert code == 400 and bad_export["error"]["code"] == "INVALID_SIM_EXPORT"
    finally:
        stop_sim_server(server, app)


def test_simulation_pause_resume_stop_and_user_count_override(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch, dwell='{"type":"uniform","minMs":500,"maxMs":900}')
    base = app.base_url
    try:
        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 3, "intensity": "standard", "seed": 7})
        assert code == 202, started
        sim_id = started["id"]
        wait_for(lambda: api(base, "GET", "/api/sim/runs/" + sim_id)[1]["status"] == "running", timeout=5)
        code, paused = api(base, "POST", "/api/sim/runs/" + sim_id + "/pause", {})
        assert code == 200 and paused["status"] == "paused" and paused["pauseKind"] == "user"
        time.sleep(0.2)
        frozen = api(base, "GET", "/api/sim/runs/" + sim_id)[1]
        completed_before = frozen["metrics"]["completedSteps"]
        time.sleep(0.45)
        still = api(base, "GET", "/api/sim/runs/" + sim_id)[1]
        assert still["status"] == "paused" and still["metrics"]["completedSteps"] == completed_before
        code, resumed = api(base, "POST", "/api/sim/runs/" + sim_id + "/resume", {})
        assert code == 200 and resumed["status"] in {"running", "completed"}
        code, stopping = api(base, "POST", "/api/sim/runs/" + sim_id + "/stop", {})
        assert code == 200 and stopping["status"] in {"stopping", "stopped", "completed"}
        final = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]), timeout=8)
        assert final["status"] == "stopped"
        assert final["metrics"]["completedSteps"] + final["metrics"]["failedSteps"] + final["metrics"]["pendingSteps"] <= final["metrics"]["plannedSteps"]
        assert final["metrics"]["activeUsers"] == 0
    finally:
        stop_sim_server(server, app)


def test_simulation_manual_challenge_continue_and_skip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    worker = app.worker
    try:
        worker.challenge_on_ax = True
        worker._ax_challenged = False
        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 2, "intensity": "standard", "seed": 5})
        assert code == 202, started
        sim_id = started["id"]
        paused = wait_for(lambda: (lambda item: item if item["status"] == "paused" else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]))
        assert paused["pauseKind"] == "manual_challenge" and paused["blockedUserId"]
        blocked = paused["blockedUserId"]
        assert paused["metrics"]["waitingManualUsers"] == 1
        code, refused = api(base, "POST", "/api/sim/runs/" + sim_id + "/resume", {})
        assert code == 400 and refused["error"]["code"] == "INVALID_SIMULATION_CONTROL"
        code, resumed = api(base, "POST", "/api/sim/runs/" + sim_id + "/resume", {"confirmed": True})
        assert code == 200 and resumed["status"] == "running"
        final = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]))
        assert final["status"] == "completed"
        assert final["metrics"]["failedSteps"] == 1 and final["metrics"]["completedSteps"] == 9
        assert final["metrics"]["succeededUsers"] == 2 and final["metrics"]["waitingManualUsers"] == 0
        assert any("宏执行失败" in item["text"] for item in final["attention"])

        # skip the blocked account and let other selected users continue
        worker.challenge_on_ax = True
        worker._ax_challenged = False
        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 2, "intensity": "standard", "seed": 8})
        assert code == 202, started
        sim_id = started["id"]
        paused = wait_for(lambda: (lambda item: item if item["status"] == "paused" else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]))
        blocked = paused["blockedUserId"]
        code, wrong = api(base, "POST", "/api/sim/runs/" + sim_id + "/skip", {"userId": "not-the-blocked-user"})
        assert code == 400 and wrong["error"]["code"] == "INVALID_SIMULATION_CONTROL"
        code, skipped = api(base, "POST", "/api/sim/runs/" + sim_id + "/skip", {"userId": blocked})
        assert code == 200 and skipped["status"] == "running"
        final = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]))
        assert final["status"] == "completed"
        assert final["metrics"]["skippedUsers"] == 1 and final["metrics"]["succeededUsers"] >= 1
        raw = app.store.get_simulation(sim_id)
        assert any(row["status"] == "skipped" for row in raw["users"])
        code, missing = api(base, "GET", "/api/sim/runs/sim-missing")
        assert code == 404 and missing["error"]["code"] == "SIM_RUN_NOT_FOUND"
    finally:
        worker.challenge_on_ax = False
        stop_sim_server(server, app)




def test_simulation_policy_presets_quotas_retry_and_circuit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    worker = app.worker
    try:
        code, updated = api(base, "PUT", "/api/sim/settings", {"policy": {
            "autoRetry": True, "maxRetries": 1, "circuitBreaker": True, "circuitThreshold": 2,
            "readPauseProbability": 0.2, "readPauseFactor": 2.0,
        }})
        assert code == 200 and updated["policy"]["maxRetries"] == 1 and updated["policy"]["circuitThreshold"] == 2
        code, invalid = api(base, "PUT", "/api/sim/settings", {"maxRetries": 9})
        assert code == 400 and invalid["error"]["code"] == "INVALID_SIM_SETTINGS"
        code, settings = api(base, "GET", "/api/sim/settings")
        assert code == 200 and settings["policy"]["autoRetry"] is True

        code, created = api(base, "POST", "/api/sim/presets", {
            "name": "三点小样本", "scenarioId": "daily-readonly", "intensity": "standard",
            "userCount": 3, "seed": 42,
        })
        assert code == 201 and created["preset"]["userCount"] == 3
        assert sum(created["preset"]["quotas"].values()) == 0 and len(created["presets"]) == 1
        preset_id = created["preset"]["id"]
        for bad_payload in (
            {"name": "", "scenarioId": "daily-readonly", "intensity": "standard", "userCount": 3, "seed": 1},
            {"name": "零人", "scenarioId": "daily-readonly", "intensity": "standard", "userCount": 0, "seed": 1},
        ):
            status, error = api(base, "POST", "/api/sim/presets", bad_payload)
            assert status == 400 and error["error"]["code"] == "INVALID_SIM_PRESET"
        code, after_delete = api(base, "DELETE", "/api/sim/presets/" + preset_id)
        assert code == 200 and after_delete["presets"] == []

        # random profile assignment happens for the accounts of this run; light = 3 steps each
        code, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "daily-readonly", "intensity": "light", "userCount": 2, "seed": 9,
        })
        assert code == 202, started
        layer_run_id = started["id"]
        layer_final = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + layer_run_id)[1]))
        assert layer_final["status"] == "completed" and layer_final["metrics"]["completedSteps"] == 6
        layer_raw = app.store.get_simulation(layer_run_id)
        layers = [row["layer"] for row in layer_raw["users"]]
        assert len(layers) == 2 and set(layers) <= {"常规业务型", "低频间歇型", "高频深度型", "重度批量型", "极低频查询型"}
        layer_config = json.loads(layer_raw["run"]["config_json"])
        assert layer_config["profileSource"] == "random-at-start" and sum(layer_config["quotas"].values()) == 2
        assert sum(row["planned"] for row in layer_final["profileRows"]) == 2
        same_seed = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "intensity": "light", "userCount": 2, "seed": 9})[1]
        same_seed_done = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + same_seed["id"])[1]))
        same_seed_raw = app.store.get_simulation(same_seed["id"])
        assert {(row["user_id"], row["layer"]) for row in layer_raw["users"]} == {(row["user_id"], row["layer"]) for row in same_seed_raw["users"]}
        assert same_seed_done["status"] == "completed"

        # transient failure is retried once, then succeeds; only attempts metadata increments retryCount
        worker.fail_transient_count = 1
        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "intensity": "standard", "userCount": 2, "seed": 42})
        assert code == 202, started
        retry_id = started["id"]
        retry_final = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + retry_id)[1]), timeout=15)
        assert retry_final["status"] == "completed" and retry_final["metrics"]["completedSteps"] == 10
        assert retry_final["metrics"]["failedSteps"] == 0 and retry_final["metrics"]["retryCount"] == 1
        assert any("重试" in item["text"] for item in retry_final["attention"])

        # repeated failures of the same macro open the circuit; later steps using it are skipped as failed
        code, updated = api(base, "PUT", "/api/sim/settings", {"autoRetry": False, "maxRetries": 0, "circuitBreaker": True, "circuitThreshold": 2})
        assert code == 200 and updated["policy"]["autoRetry"] is False
        worker.always_fail_target = True
        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "intensity": "standard", "userCount": 2, "seed": 42})
        assert code == 202, started
        circuit_id = started["id"]
        circuit_final = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + circuit_id)[1]), timeout=20)
        assert circuit_final["status"] == "failed" and circuit_final["metrics"]["failedSteps"] == 10
        assert circuit_final["metrics"]["circuitOpened"] >= 1
        assert any("熔断" in item["text"] for item in circuit_final["attention"])
        raw = app.store.get_simulation(circuit_id)
        details = [json.loads(step["detail_json"] or "{}") for step in raw["steps"]]
        assert any(detail.get("failureClass") == "transient" for detail in details)
        assert any(detail.get("circuitOpened") is True for detail in details)
    finally:
        worker.always_fail_target = False
        worker.fail_transient_count = 0
        stop_sim_server(server, app)


def test_simulation_without_profile_file_still_starts_with_random_layers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        assert not list(tmp_path.glob("profile*"))
        status, catalog = api(base, "GET", "/api/sim/catalog")
        assert status == 200 and catalog["profiles"]["totalAccounts"] == 6 and catalog["profiles"]["eligibleCount"] == 6
        assert "sourceError" not in catalog["profiles"] and all(item["ready"] for item in catalog["scenarios"])
        accounts = api(base, "GET", "/api/accounts")[1]["accounts"]
        assert all(item["eligible"] is True for item in accounts)
        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 2, "intensity": "light", "seed": 5})
        assert code == 202, started
        done = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + started["id"])[1]))
        assert done["status"] == "completed"
        raw = app.store.get_simulation(started["id"])
        assert all(row["layer"] in {"常规业务型", "低频间歇型", "高频深度型", "重度批量型", "极低频查询型"} for row in raw["users"])
    finally:
        stop_sim_server(server, app)


def test_simulation_audit_view_and_retired_console_routes(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        for page_path in ("/actions", "/audit"):
            with urlopen(base + page_path, timeout=8) as response:
                assert response.status == 200 and response.headers.get_content_type() == "text/html"
                html = response.read().decode("utf-8")
                assert "/brand-icon.svg" in html and "app.js" in html

        class NoRedirect(HTTPRedirectHandler):
            def redirect_request(self, req, fp, code, msg, headers, newurl):
                return None

        opener = build_opener(NoRedirect)
        for old_path in ("/console", "/console?mode=actions", "/console.html"):
            with pytest.raises(HTTPError) as caught:
                opener.open(base + old_path, timeout=8)
            assert caught.value.code in {301, 302, 307, 308}
            assert caught.value.headers.get("Location") == "/"
        code, missing = api(base, "GET", "/api/sim/runs/sim-not-found/audit")
        assert code == 404 and missing["error"]["code"] == "SIM_RUN_NOT_FOUND"

        code, started = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 3, "intensity": "standard", "seed": 12})
        assert code == 202, started
        sim_id = started["id"]
        snapshot = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]))
        assert snapshot["status"] == "completed"
        raw_before = app.store.get_simulation(sim_id)
        code, audit = api(base, "GET", "/api/sim/runs/" + sim_id + "/audit")
        assert code == 200
        assert audit["task"]["id"] == sim_id and audit["task"]["title"] == "日常只读活跃" and audit["task"]["status"] == "completed"
        assert audit["metrics"]["completedSteps"] == snapshot["metrics"]["completedSteps"]
        assert audit["metrics"]["plannedSteps"] == snapshot["metrics"]["plannedSteps"]
        assert set(audit["metrics"]) == {"selectedUsers", "succeededUsers", "failedUsers", "skippedUsers", "completedSteps", "failedSteps", "plannedSteps", "successRatePct"}
        accounts = audit["accounts"]
        assert len(accounts) == 3
        names = {"甲", "乙", "丙", "丁", "戊", "己"}
        for account in accounts:
            assert set(account) == {"userId", "displayName", "role", "layer", "status", "stepsPlanned", "stepsCompleted", "stepsFailed", "durationMs", "startedAt", "finishedAt", "error", "steps"}
            assert account["displayName"] in names and account["role"] == "操作员"
            assert account["status"] == "completed" and len(account["steps"]) == 5
            assert "password" not in json.dumps(account, ensure_ascii=False)
            for step in account["steps"]:
                assert set(step) == {"index", "macroId", "title", "status", "startedAt", "finishedAt", "durationMs", "error"}
                assert step["status"] == "completed" and step["error"] is None and step["title"]
        assert raw_before == app.store.get_simulation(sim_id)
    finally:
        stop_sim_server(server, app)

class HealingStub:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    def is_configured(self) -> bool:
        return True

    def propose(self, *, macro, error, page_context=None):
        self.calls.append({'macro': macro['id'], 'error': error, 'page': page_context})
        return {
            'status': 'proposed', 'diagnosis': '补充等待并保留原只读目标', 'confidence': 'high', 'model': 'stub-model',
            'code': 'await browser.goto("https://app.example.invalid/api/sample/items", 30000);\nreturn "REPAIRED_MARKER";',
            'error': None,
        }


def test_simulation_llm_self_heal_repairs_failed_readonly_macro_and_caches(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    worker = app.worker
    healer = HealingStub()
    app.simulations.macro_healer = healer
    try:
        worker.heal_mode = True
        code, started = api(base, 'POST', '/api/sim/runs', {'scenarioId': 'daily-readonly', 'userCount': 2, 'intensity': 'standard', 'seed': 11})
        assert code == 202, started
        sim_id = started['id']
        final = wait_for(lambda: (lambda item: item if item['status'] in {'completed', 'failed', 'stopped'} else None)(api(base, 'GET', '/api/sim/runs/' + sim_id)[1]))
        assert final['status'] == 'completed'
        assert final['metrics']['completedSteps'] == 10 and final['metrics']['failedSteps'] == 0
        assert final['metrics']['succeededUsers'] == 2
        assert len(healer.calls) >= 1, healer.calls
        assert '只读页面未加载' in healer.calls[0]['error']
        assert any('REPAIRED_MARKER' in str(params.get('code')) for method, params in worker.calls if method == 'repl.eval')
        raw = app.store.get_simulation(sim_id)
        assert raw is not None
        details = [json.loads(row.get('detail_json') or '{}') for row in raw['steps']]
        repaired = [detail for detail in details if detail.get('selfHeal', {}).get('status') == 'repaired']
        applied = [detail for detail in details if detail.get('selfHealApplied') is True]
        assert len(repaired) == len(healer.calls) and all(item['selfHeal']['model'] == 'stub-model' and len(item['selfHeal']['codeSha256']) == 16 for item in repaired)
        assert len(repaired) + len(applied) == 10
    finally:
        worker.heal_mode = False
        stop_sim_server(server, app)


def test_simulation_self_heal_can_be_disabled_by_policy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    worker = app.worker
    healer = HealingStub()
    app.simulations.macro_healer = healer
    try:
        code, updated = api(base, 'PUT', '/api/sim/settings', {'policy': {'selfHeal': False}})
        assert code == 200 and updated['policy']['selfHeal'] is False
        worker.heal_mode = True
        code, started = api(base, 'POST', '/api/sim/runs', {'scenarioId': 'daily-readonly', 'userCount': 1, 'intensity': 'light', 'seed': 12})
        assert code == 202, started
        sim_id = started['id']
        final = wait_for(lambda: (lambda item: item if item['status'] in {'completed', 'failed', 'stopped'} else None)(api(base, 'GET', '/api/sim/runs/' + sim_id)[1]))
        assert final['metrics']['completedSteps'] == 0 and final['metrics']['failedSteps'] == 3
        assert healer.calls == []
    finally:
        worker.heal_mode = False
        stop_sim_server(server, app)

def test_simulation_isolated_write_requires_confirmation_and_uses_local_lab(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    worker = app.worker
    try:
        with urlopen(base + '/write-lab', timeout=8) as response:
            lab_html = response.read().decode('utf-8')
            assert response.status == 200 and '隔离写入实验室' in lab_html and 'lab-create' in lab_html
        code, refused = api(base, 'POST', '/api/sim/runs', {'scenarioId': 'write-isolated', 'userCount': 1, 'intensity': 'light', 'seed': 3})
        assert code == 400 and 'confirmWrites' in refused['error']['message']
        assert not worker.calls
        code, started = api(base, 'POST', '/api/sim/runs', {'scenarioId': 'write-isolated', 'userCount': 1, 'intensity': 'light', 'seed': 3, 'confirmWrites': True})
        assert code == 202, started
        sim_id = started['id']
        final = wait_for(lambda: (lambda item: item if item['status'] in {'completed', 'failed', 'stopped'} else None)(api(base, 'GET', '/api/sim/runs/' + sim_id)[1]))
        assert final['status'] == 'completed' and final['metrics']['completedSteps'] == 3 and final['metrics']['succeededUsers'] == 1
        raw = app.store.get_simulation(sim_id)
        assert raw is not None and raw['run']['config_json'] is not None
        import json as _json
        config = _json.loads(raw['run']['config_json'])
        assert config['macroMode'] == 'isolated_synthetic_write_lab' and config['confirmWrites'] is True
        eval_codes = [str(params.get('code') or '') for method, params in worker.calls if method == 'repl.eval']
        assert any('/write-lab' in code and 'http://127.0.0.1:' in code and '#lab-create' in code for code in eval_codes), eval_codes[:1]
        assert all('__WRITE_LAB_URL__' not in code for code in eval_codes)
        assert not any('app.example.invalid' in code for code in eval_codes)
    finally:
        stop_sim_server(server, app)



def test_simulation_macro_subset_and_specified_accounts(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    try:
        code, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "daily-readonly", "userIds": ["alice", "bob"], "intensity": "standard", "seed": 5,
            "macroIds": ["ACT-0001", "ACT-0004"],
        })
        assert code == 202, started
        sim_id = started["id"]
        snapshot = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + sim_id)[1]))
        assert snapshot["status"] == "completed"
        assert [m["id"] for m in snapshot["config"]["macros"]] == ["ACT-0001", "ACT-0004"]
        assert snapshot["config"]["accountSource"] == "specified"
        metrics = snapshot["metrics"]
        assert metrics["plannedSteps"] == 4 and metrics["completedSteps"] == 4 and metrics["enabledMacros"] == 2
        raw = app.store.get_simulation(sim_id)
        assert {row["user_id"] for row in raw["users"]} == {"alice", "bob"}
        for row in raw["users"]:
            detail = app.store.get_run_detail(row["run_id"])
            assert detail is not None and len(detail["steps"]) == 2

        for bad_ids, keyword in [(["ACT-NOPE"], "未备案"), (["ACT-0001", "ACT-0001"], "重复"), ([], "非空")]:
            code, error = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userIds": ["alice"], "macroIds": bad_ids})
            assert code == 400 and keyword in error["error"]["message"], (bad_ids, code, error)
        code, error = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userIds": ["ghost"], "macroIds": ["ACT-0001"]})
        assert code == 400 and "未授权" in error["error"]["message"]
        code, error = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userIds": ["alice", "alice"], "macroIds": ["ACT-0001"]})
        assert code == 400 and "重复" in error["error"]["message"]

        catalog = api(base, "GET", "/api/sim/catalog")[1]
        write_batch = next(b for b in catalog["macros"]["batches"] if b["id"] == "write")
        write_ids = [m["id"] for m in write_batch["macros"]]
        code, write_started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "write-isolated", "userIds": ["alice"], "intensity": "light",
            "macroIds": [write_ids[0], write_ids[-1]], "confirmWrites": True,
        })
        assert code == 202, write_started
        write_done = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + write_started["id"])[1]))
        assert write_done["status"] == "completed" and write_done["config"]["macroMode"] == "isolated_synthetic_write_lab"
        assert [m["id"] for m in write_done["config"]["macros"]] == [write_ids[0], write_ids[-1]]
        assert write_done["config"]["accountSource"] == "specified"
    finally:
        stop_sim_server(server, app)


def test_resident_scheduler_lifecycle_audit_and_daily_sample_reuse(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch, max_browsers=2)
    base = app.base_url
    assert app.residents.interval_range_ms == (29 * 60 * 1000, 31 * 60 * 1000)
    assert app.residents.initial_offset_max_ms == 60 * 1000
    app.residents.interval_range_ms = (70, 110)
    app.residents.initial_offset_max_ms = 10
    app.residents.poll_seconds = 0.02
    try:
        catalog = api(base, "GET", "/api/sim/catalog")[1]
        p2_id = next(m["id"] for m in catalog["macros"]["enabled"] if m["batch"] == "P2")
        code, error = api(base, "POST", "/api/resident/runs", {"accountSource": "random", "count": 2, "macroIds": [p2_id]})
        assert code == 400 and "未备案" in error["error"]["message"]
        code, error = api(base, "POST", "/api/resident/runs", {"accountSource": "random", "count": 2, "macroIds": ["ACT-0001"]})
        assert code == 400 and "至少选择 2" in error["error"]["message"]
        code, error = api(base, "POST", "/api/resident/runs", {"accountSource": "random", "count": 65})
        assert code == 400 and "1–64" in error["error"]["message"]
        code, error = api(base, "POST", "/api/resident/runs", {"accountSource": "random", "count": 7})
        assert code == 400 and "不能超过" in error["error"]["message"]

        app.worker.challenge_on_ax = True
        code, started = api(base, "POST", "/api/resident/runs", {"accountSource": "random", "count": 3, "seed": 7, "macroIds": ["ACT-0001", "ACT-0004"]})
        assert code == 202, started
        rid = started["run"]["id"]
        assert started["run"]["status"] == "running" and len(started["accounts"]) == 3
        assert {a["userId"] for a in started["accounts"]}.issubset({"alice", "bob", "carol", "dave", "erin"})
        assert app.runner.max_browsers == 3 and app.worker.max_sessions == 3
        assert api(base, "GET", "/api/resident/active")[1]["run"]["id"] == rid

        # one account receives the single injected manual challenge and becomes needs_attention; the other two keep going
        challenged = wait_for(lambda: next((a for a in api(base, "GET", "/api/resident/runs/" + rid)[1]["accounts"] if a["status"] == "needs_attention"), None), timeout=6)
        assert "验证码" in (challenged["error"] or "")
        snap = wait_for(lambda: (lambda s: s if sum(a["activitiesCompleted"] for a in s["accounts"]) >= 2 else None)(api(base, "GET", "/api/resident/runs/" + rid)[1]), timeout=6)
        assert sum(a["activitiesCompleted"] for a in snap["accounts"]) >= 2
        assert sum(1 for a in snap["accounts"] if a["status"] == "active") >= 1
        assert len(app.runner.list_sessions()) >= 1

        # exclusive with one-off simulations
        code, error = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userCount": 1, "macroIds": ["ACT-0001"]})
        assert code == 400 and "常驻活跃正在运行" in error["error"]["message"]

        # pause freezes activity counts and keeps sessions
        code, paused = api(base, "POST", "/api/resident/runs/" + rid + "/pause", {})
        assert code == 200 and paused["run"]["status"] == "paused"
        sessions_at_pause = len(app.runner.list_sessions())
        # Allow any in-flight activity that started before pause to finish before sampling stability.
        time.sleep(0.4)
        settled = api(base, "GET", "/api/resident/runs/" + rid)[1]
        settled_counts = sum(a["activitiesCompleted"] + a["activitiesFailed"] for a in settled["accounts"])
        time.sleep(0.3)
        after_pause = api(base, "GET", "/api/resident/runs/" + rid)[1]
        assert sum(a["activitiesCompleted"] + a["activitiesFailed"] for a in after_pause["accounts"]) == settled_counts
        assert sessions_at_pause > 0
        code, resumed = api(base, "POST", "/api/resident/runs/" + rid + "/resume", {})
        assert code == 200 and resumed["run"]["status"] == "running"

        # recover the challenged account and wait for a new successful activity
        code, recovered = api(base, "POST", "/api/resident/runs/" + rid + "/accounts/" + challenged["userId"] + "/resume", {})
        assert code == 200 and next(a for a in recovered["accounts"] if a["userId"] == challenged["userId"])["status"] == "active"
        before_recover = next(a for a in recovered["accounts"] if a["userId"] == challenged["userId"])["activitiesCompleted"]
        wait_for(lambda: next(a for a in api(base, "GET", "/api/resident/runs/" + rid)[1]["accounts"] if a["userId"] == challenged["userId"])["activitiesCompleted"] > before_recover, timeout=6)

        code, audit = api(base, "GET", "/api/resident/runs/" + rid + "/audit")
        assert code == 200 and audit["task"]["taskType"] == "resident" and audit["task"]["title"] == "常驻活跃"
        assert audit["metrics"]["selectedUsers"] == 3 and len(audit["accounts"]) == 3
        assert any(step["macroId"] in {"ACT-0001", "ACT-0004"} for account in audit["accounts"] for step in account["steps"])
        for account in audit["accounts"]:
            macro_ids = [step["macroId"] for step in account["steps"]]
            assert all(left != right for left, right in zip(macro_ids, macro_ids[1:])), macro_ids
        runs = api(base, "GET", "/api/resident/runs?limit=10")[1]["runs"]
        assert runs and runs[0]["id"] == rid and runs[0]["taskType"] == "resident" and runs[0]["userCount"] == 3
        assert all(m["macroId"] in {"ACT-0001", "ACT-0004"} for m in api(base, "GET", "/api/resident/runs/" + rid)[1]["recentActivities"])

        code, stopped = api(base, "POST", "/api/resident/runs/" + rid + "/stop", {})
        assert code == 200 and stopped["run"]["status"] == "stopped" and stopped["run"]["finishedAt"]
        assert app.runner.max_browsers == 2 and app.worker.max_sessions == 2
        assert app.runner.list_sessions() == []
        assert api(base, "GET", "/api/resident/active")[1]["run"] is None

        # create a daily sample and reuse exactly the same accounts in a new resident run
        code, sample = api(base, "POST", "/api/sim/runs", {"scenarioId": "daily-readonly", "userIds": ["alice", "dave"], "intensity": "light", "macroIds": ["ACT-0001"]})
        assert code == 202, sample
        wait_for(lambda: api(base, "GET", "/api/sim/runs/" + sample["id"])[1].get("status") == "completed", timeout=6)
        app.worker.challenge_on_ax = False
        code, reused = api(base, "POST", "/api/resident/runs", {"accountSource": "daily-sample", "dailyRunId": sample["id"], "macroIds": ["ACT-0001", "ACT-0004"]})
        assert code == 202, reused
        assert {a["userId"] for a in reused["accounts"]} == {"alice", "dave"} and reused["run"]["accountSource"] == "daily-sample"
        wait_for(lambda: all(a["activitiesCompleted"] >= 1 for a in api(base, "GET", "/api/resident/runs/" + reused["run"]["id"])[1]["accounts"]), timeout=6)
        api(base, "POST", "/api/resident/runs/" + reused["run"]["id"] + "/stop", {})
        assert app.runner.max_browsers == 2
    finally:
        stop_sim_server(server, app)


def test_runtime_concurrency_setting_limits_simulation_workers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch, max_browsers=3)
    base = app.base_url
    try:
        code, updated = api(base, "PUT", "/api/settings/runtime", {"maxBrowsers": 4})
        assert code == 200 and updated["maxBrowsers"] == 4
        assert app.runner.max_browsers == 4 and app.worker.max_sessions == 4
        assert json.loads((app.settings.data_dir / "runtime.local.json").read_text(encoding="utf-8"))["maxBrowsers"] == 4
        code, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "daily-readonly", "userIds": ["alice", "bob", "carol", "dave"],
            "intensity": "standard", "macroIds": ["ACT-0001", "ACT-0004"],
        })
        assert code == 202, started
        snap = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + started["id"])[1]))
        assert snap["status"] == "completed" and snap["config"]["concurrencyLimit"] == 4

        code, updated = api(base, "PUT", "/api/settings/runtime", {"maxBrowsers": 1})
        assert code == 200 and updated["maxBrowsers"] == 1
        assert app.runner.max_browsers == 1 and app.worker.max_sessions == 1
        assert api(base, "GET", "/api/sim/catalog")[1]["limits"]["maxBrowsers"] == 1
        code, started = api(base, "POST", "/api/sim/runs", {
            "scenarioId": "daily-readonly", "userCount": 3, "intensity": "peak",
            "macroIds": ["ACT-0001", "ACT-0004"],
        })
        assert code == 202, started
        snap = wait_for(lambda: (lambda item: item if item["status"] in {"completed", "failed", "stopped"} else None)(api(base, "GET", "/api/sim/runs/" + started["id"])[1]))
        assert snap["status"] == "completed" and snap["config"]["concurrencyLimit"] == 1
        assert json.loads((app.settings.data_dir / "runtime.local.json").read_text(encoding="utf-8"))["maxBrowsers"] == 1
        for bad in (0, 65, 1.5, True, "4"):
            code, error = api(base, "PUT", "/api/settings/runtime", {"maxBrowsers": bad})
            assert code == 400 and error["error"]["code"] == "INVALID_RUNTIME"
        assert app.runner.max_browsers == 1 and app.worker.max_sessions == 1
    finally:
        stop_sim_server(server, app)


def test_resident_macro_choice_never_repeats_previous() -> None:
    from test_assistant.resident import ResidentService
    macros = [{"id": "ACT-0001"}, {"id": "ACT-0004"}]
    for _ in range(100):
        assert ResidentService._choose_macro(macros, "ACT-0001")["id"] == "ACT-0004"
        assert ResidentService._choose_macro(macros, "ACT-0004")["id"] == "ACT-0001"
    single = [{"id": "ACT-0001"}]
    assert ResidentService._choose_macro(single, "ACT-0001")["id"] == "ACT-0001"


def test_diagnostics_endpoint_reports_browser_worker_and_logs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    server, app = start_sim_server(tmp_path, monkeypatch)
    base = app.base_url
    home = tmp_path / "desktop-home"
    home.mkdir()
    backend_log = home / "backend.log"
    backend_log.write_text("old log line\n[test] worker stderr: No Chrome/Chromium executable found\n", encoding="utf-8")
    launcher_log = home / "launcher.log"
    launcher_log.write_text("[test] launcher start\n", encoding="utf-8")
    monkeypatch.setenv("TEST_ASSISTANT_HOME", str(home))
    monkeypatch.setenv("TEST_ASSISTANT_LAUNCHER_LOG", str(launcher_log))
    try:
        code, payload = api(base, "GET", "/api/diagnostics")
        assert code == 200, payload
        assert payload["worker"]["ok"] is True and payload["worker"]["pool"]["maxSessions"] == 3
        assert payload["browser"]["found"] is True and payload["browser"]["executable"] == "C:/fake/chrome.exe"
        assert payload["logDirectory"] == str(home)
        logs = {item["label"]: item for item in payload["logs"]}
        assert "No Chrome/Chromium executable found" in logs["桌面 / 后端日志"]["tail"]
        assert logs["启动器日志"]["exists"] is True and "launcher start" in logs["启动器日志"]["tail"]
        assert payload["accountsCount"] == 6 and payload["maxBrowsers"] == 3

        calls = []
        if hasattr(os, "startfile"):
            monkeypatch.setattr(os, "startfile", lambda path: calls.append(path))
            code, opened = api(base, "POST", "/api/diagnostics/open-logs", {})
            assert code == 200 and opened["ok"] is True and opened["path"] == str(home)
            assert calls == [str(home)]
    finally:
        stop_sim_server(server, app)


def test_worker_client_logs_missing_node_and_entry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    import logging
    from test_assistant.worker_client import WorkerCallError, WorkerClient
    caplog.set_level(logging.INFO)
    monkeypatch.setattr("test_assistant.worker_client.shutil.which", lambda _name: None)
    client = WorkerClient(tmp_path / "missing-entry.ts", cwd=tmp_path, node=None)
    with pytest.raises(WorkerCallError) as missing_node:
        client.start()
    assert missing_node.value.code == "NODE_NOT_FOUND"
    assert "Node.js executable was not found" in caplog.text

    caplog.clear()
    client = WorkerClient(tmp_path / "missing-entry.ts", cwd=tmp_path, node=sys.executable)
    with pytest.raises(WorkerCallError) as missing_entry:
        client.start()
    assert missing_entry.value.code == "WORKER_ENTRY_MISSING"
    assert "Worker entry not found" in caplog.text

    caplog.clear()
    from types import SimpleNamespace
    client = WorkerClient(tmp_path / "entry.ts", cwd=tmp_path, node=sys.executable)
    client._proc = SimpleNamespace(stderr=iter(["browser preflight: NOT FOUND\n", "No Chrome/Chromium executable found\n", "[worker] request failed\n"]))
    client._read_stderr()
    assert "worker stderr: browser preflight: NOT FOUND" in caplog.text
    assert "No Chrome/Chromium executable found" in caplog.text
