"""SQLite persistence for user runs and the two log layers: business steps and browser actions."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);
CREATE TABLE IF NOT EXISTS step_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id),
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    step_index INTEGER NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_steps_run ON step_logs(run_id, step_index);
CREATE TABLE IF NOT EXISTS browser_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    step_log_id INTEGER,
    step_index INTEGER,
    session_id TEXT NOT NULL,
    user_id TEXT,
    role TEXT,
    ts TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    ok INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_actions_run ON browser_actions(run_id, id);
CREATE INDEX IF NOT EXISTS idx_actions_user ON browser_actions(user_id, id);
CREATE TABLE IF NOT EXISTS atomic_actions (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    action TEXT NOT NULL,
    target TEXT NOT NULL,
    title TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    source_run_id TEXT,
    source_user_id TEXT,
    source_step_index INTEGER,
    success_count INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_atoms_last_seen ON atomic_actions(last_seen_at DESC);
CREATE TABLE IF NOT EXISTS standard_action_sets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    schema_version TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    source_json TEXT NOT NULL,
    totals_json TEXT NOT NULL,
    taxonomy_json TEXT NOT NULL,
    source_file TEXT,
    source_sha256 TEXT NOT NULL UNIQUE,
    imported_at TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS standard_actions (
    set_id INTEGER NOT NULL REFERENCES standard_action_sets(id),
    action_id TEXT NOT NULL,
    action_name TEXT NOT NULL,
    method TEXT NOT NULL,
    action_key TEXT NOT NULL,
    nature TEXT NOT NULL,
    action_type TEXT NOT NULL,
    action_type_code TEXT NOT NULL,
    data_impact TEXT NOT NULL,
    business_module TEXT NOT NULL,
    business_modules_json TEXT NOT NULL,
    controller TEXT NOT NULL,
    primary_license_category TEXT NOT NULL,
    license_packages_json TEXT NOT NULL,
    primary_license_function TEXT NOT NULL,
    license_functions_json TEXT NOT NULL,
    usage_count INTEGER NOT NULL,
    usage_share_pct REAL NOT NULL,
    success_count INTEGER NOT NULL,
    failure_count INTEGER NOT NULL,
    success_rate_pct REAL NOT NULL,
    user_count INTEGER NOT NULL,
    first_seen TEXT NOT NULL,
    last_seen TEXT NOT NULL,
    duration_ms_avg REAL NOT NULL,
    duration_ms_p95 REAL NOT NULL,
    duration_ms_max REAL NOT NULL,
    top_users TEXT NOT NULL,
    common_failures TEXT NOT NULL,
    tags_json TEXT NOT NULL,
    raw_json TEXT NOT NULL,
    PRIMARY KEY (set_id, action_id)
);
CREATE INDEX IF NOT EXISTS idx_std_usage ON standard_actions(set_id, usage_count DESC);
CREATE INDEX IF NOT EXISTS idx_std_nature ON standard_actions(set_id, nature);
CREATE INDEX IF NOT EXISTS idx_std_type ON standard_actions(set_id, action_type_code);
CREATE INDEX IF NOT EXISTS idx_std_module ON standard_actions(set_id, business_module);
CREATE INDEX IF NOT EXISTS idx_std_method ON standard_actions(set_id, method);
CREATE TABLE IF NOT EXISTS sim_runs (
    id TEXT PRIMARY KEY,
    scenario_id TEXT NOT NULL,
    scenario_version TEXT NOT NULL,
    title TEXT NOT NULL,
    intensity TEXT NOT NULL,
    user_count INTEGER NOT NULL,
    eligible_count INTEGER NOT NULL,
    seed INTEGER NOT NULL,
    status TEXT NOT NULL,
    pause_kind TEXT,
    pause_message TEXT,
    blocked_user_id TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    error TEXT,
    config_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_sim_runs_created ON sim_runs(created_at DESC);
CREATE TABLE IF NOT EXISTS sim_run_users (
    sim_run_id TEXT NOT NULL REFERENCES sim_runs(id),
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    layer TEXT NOT NULL,
    run_id TEXT,
    quota_layer TEXT NOT NULL,
    module_id TEXT,
    module_name TEXT,
    steps_planned INTEGER NOT NULL,
    status TEXT NOT NULL,
    steps_completed INTEGER NOT NULL DEFAULT 0,
    steps_failed INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    started_at TEXT,
    finished_at TEXT,
    PRIMARY KEY (sim_run_id, user_id)
);
CREATE TABLE IF NOT EXISTS sim_run_steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sim_run_id TEXT NOT NULL REFERENCES sim_runs(id),
    user_id TEXT NOT NULL,
    run_id TEXT,
    step_log_id INTEGER,
    macro_id TEXT NOT NULL,
    title TEXT NOT NULL,
    step_index INTEGER NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    detail_json TEXT NOT NULL DEFAULT '{}',
    UNIQUE (sim_run_id, user_id, step_index)
);
CREATE INDEX IF NOT EXISTS idx_sim_steps_run ON sim_run_steps(sim_run_id, started_at);
CREATE TABLE IF NOT EXISTS sim_settings (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sim_presets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    scenario_id TEXT NOT NULL,
    intensity TEXT NOT NULL,
    user_count INTEGER NOT NULL,
    seed INTEGER NOT NULL,
    quotas_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS resident_runs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    error TEXT,
    config_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_resident_runs_created ON resident_runs(created_at DESC);
CREATE TABLE IF NOT EXISTS resident_accounts (
    resident_run_id TEXT NOT NULL REFERENCES resident_runs(id),
    user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    layer TEXT NOT NULL,
    run_id TEXT,
    status TEXT NOT NULL,
    module_id TEXT,
    module_name TEXT,
    error TEXT,
    next_due_at TEXT,
    last_activity_at TEXT,
    last_macro_id TEXT,
    last_macro_title TEXT,
    last_result TEXT,
    activities_completed INTEGER NOT NULL DEFAULT 0,
    activities_failed INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    finished_at TEXT,
    PRIMARY KEY (resident_run_id, user_id)
);
CREATE TABLE IF NOT EXISTS resident_activities (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    resident_run_id TEXT NOT NULL REFERENCES resident_runs(id),
    user_id TEXT NOT NULL,
    run_id TEXT,
    macro_id TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    scheduled_at TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    duration_ms INTEGER,
    error TEXT,
    detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_resident_activities_run ON resident_activities(resident_run_id, started_at DESC);
DROP TABLE IF EXISTS action_scripts;
CREATE TABLE IF NOT EXISTS action_asset_versions (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL,
    pack_id TEXT,
    pack_name TEXT,
    pack_version TEXT,
    mode TEXT,
    description TEXT,
    undo_target_version_id TEXT,
    snapshot_json TEXT NOT NULL,
    counts_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_action_asset_versions_created ON action_asset_versions(created_at DESC);
CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""


class Store:
    def __init__(self, db_path: Path) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            # additive migrations for existing local databases (module-mode metadata)
            for table, column, ddl in (
                ("sim_run_users", "module_id", "TEXT"), ("sim_run_users", "module_name", "TEXT"),
                ("resident_accounts", "module_id", "TEXT"), ("resident_accounts", "module_name", "TEXT"),
            ):
                columns = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
                if column not in columns:
                    conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=30)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            yield conn
        finally:
            conn.close()

    # -- runs ------------------------------------------------------------------
    def create_run(self, run_id: str, user_id: str, role: str, title: str) -> dict[str, Any]:
        ts = now_iso()
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO runs(id, user_id, role, title, status, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (run_id, user_id, role, title, "queued", ts),
            )
            conn.commit()
        return self.get_run(run_id) or {}

    def mark_run_running(self, run_id: str) -> None:
        with self._connect() as conn:
            conn.execute("UPDATE runs SET status = ?, started_at = ? WHERE id = ?", ("running", now_iso(), run_id))
            conn.commit()

    def finish_run(self, run_id: str, status: str, error: str | None = None) -> None:
        with self._connect() as conn:
            conn.execute("UPDATE runs SET status = ?, finished_at = ?, error = ? WHERE id = ?", (status, now_iso(), error, run_id))
            conn.commit()

    @staticmethod
    def _run_row(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "runId": row["id"],
            "userId": row["user_id"],
            "role": row["role"],
            "title": row["title"],
            "status": row["status"],
            "createdAt": row["created_at"],
            "startedAt": row["started_at"],
            "finishedAt": row["finished_at"],
            "error": row["error"],
        }

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        return None if row is None else self._run_row(row)

    def list_runs(self, limit: int = 50, user_id: str | None = None) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 200))
        with self._connect() as conn:
            if user_id is None:
                rows = conn.execute("SELECT * FROM runs ORDER BY created_at DESC, id DESC LIMIT ?", (limit,)).fetchall()
            else:
                rows = conn.execute("SELECT * FROM runs WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?", (user_id, limit)).fetchall()
        return [self._run_row(row) for row in rows]

    # -- business step layer ----------------------------------------------------
    def begin_step(self, run_id: str, user_id: str, role: str, step_index: int, title: str) -> int:
        with self._connect() as conn:
            cursor = conn.execute(
                "INSERT INTO step_logs(run_id, user_id, role, step_index, title, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (run_id, user_id, role, step_index, title, "running", now_iso()),
            )
            conn.commit()
            return int(cursor.lastrowid)

    def finish_step(self, step_id: int, status: str, duration_ms: int, detail: dict[str, Any] | None = None) -> None:
        with self._connect() as conn:
            conn.execute(
                "UPDATE step_logs SET status = ?, finished_at = ?, duration_ms = ?, detail_json = ? WHERE id = ?",
                (status, now_iso(), max(0, int(duration_ms)), json.dumps(detail or {}, ensure_ascii=False), step_id),
            )
            conn.commit()

    @staticmethod
    def _step_row(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": int(row["id"]),
            "runId": row["run_id"],
            "userId": row["user_id"],
            "role": row["role"],
            "stepIndex": int(row["step_index"]),
            "title": row["title"],
            "status": row["status"],
            "startedAt": row["started_at"],
            "finishedAt": row["finished_at"],
            "durationMs": row["duration_ms"],
            "detail": json.loads(row["detail_json"]),
        }

    def list_steps(self, run_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM step_logs WHERE run_id = ? ORDER BY step_index ASC, id ASC", (run_id,)).fetchall()
        return [self._step_row(row) for row in rows]

    # -- browser action layer ---------------------------------------------------
    def add_action(
        self,
        *,
        run_id: str | None,
        step_log_id: int | None,
        step_index: int | None,
        session_id: str,
        user_id: str | None,
        role: str | None,
        record: dict[str, Any],
    ) -> int:
        ts = record.get("ts")
        action = record.get("action")
        target = record.get("target")
        if not isinstance(ts, str) or not isinstance(action, str) or not isinstance(target, str):
            raise ValueError("browser action record is malformed")
        duration = record.get("durationMs")
        duration_ms = int(duration) if isinstance(duration, (int, float)) and not isinstance(duration, bool) else 0
        detail = record.get("detail") if isinstance(record.get("detail"), dict) else {}
        with self._connect() as conn:
            cursor = conn.execute(
                "INSERT INTO browser_actions(run_id, step_log_id, step_index, session_id, user_id, role, ts, action, target, ok, duration_ms, detail_json) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (run_id, step_log_id, step_index, session_id, user_id, role, ts, action, target[:500], 1 if record.get("ok") is True else 0, max(0, duration_ms), json.dumps(detail, ensure_ascii=False)),
            )
            conn.commit()
            return int(cursor.lastrowid)

    @staticmethod
    def _action_row(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": int(row["id"]),
            "runId": row["run_id"],
            "stepLogId": row["step_log_id"],
            "stepIndex": row["step_index"],
            "sessionId": row["session_id"],
            "userId": row["user_id"],
            "role": row["role"],
            "ts": row["ts"],
            "action": row["action"],
            "target": row["target"],
            "ok": bool(row["ok"]),
            "durationMs": int(row["duration_ms"]),
            "detail": json.loads(row["detail_json"]),
        }

    def list_actions(self, run_id: str, limit: int = 5000) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 20000))
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM browser_actions WHERE run_id = ? ORDER BY id ASC LIMIT ?", (run_id, limit)).fetchall()
        return [self._action_row(row) for row in rows]

    def list_user_actions(self, user_id: str, limit: int = 200) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 2000))
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM browser_actions WHERE user_id = ? ORDER BY id DESC LIMIT ?", (user_id, limit)).fetchall()
        return [self._action_row(row) for row in rows]

    # -- atomic browser actions -------------------------------------------------
    @staticmethod
    def _atom_row(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "action": row["action"],
            "target": row["target"],
            "title": row["title"],
            "payload": json.loads(row["payload_json"]),
            "sourceRunId": row["source_run_id"],
            "sourceUserId": row["source_user_id"],
            "sourceStepIndex": row["source_step_index"],
            "successCount": int(row["success_count"]),
            "createdAt": row["created_at"],
            "lastSeenAt": row["last_seen_at"],
        }

    def upsert_atomic_action(self, *, action: str, target: str, title: str, payload: dict[str, Any], run_id: str | None, user_id: str | None, step_index: int | None) -> dict[str, Any]:
        canonical = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        fingerprint = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
        atom_id = "atom-" + fingerprint[:16]
        ts = now_iso()
        with self._connect() as conn:
            existing = conn.execute("SELECT id FROM atomic_actions WHERE fingerprint = ?", (fingerprint,)).fetchone()
            if existing is None:
                conn.execute(
                    "INSERT INTO atomic_actions(id, fingerprint, action, target, title, payload_json, source_run_id, source_user_id, source_step_index, success_count, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
                    (atom_id, fingerprint, action, target[:500], title[:200], canonical, run_id, user_id, step_index, ts, ts),
                )
            else:
                atom_id = str(existing["id"])
                conn.execute(
                    "UPDATE atomic_actions SET success_count = success_count + 1, last_seen_at = ?, title = ?, source_run_id = ?, source_user_id = ?, source_step_index = ? WHERE id = ?",
                    (ts, title[:200], run_id, user_id, step_index, atom_id),
                )
            conn.commit()
        atom = self.get_atomic_action(atom_id)
        if atom is None:  # pragma: no cover - upsert above guarantees it
            raise RuntimeError("atomic action was not persisted")
        return atom

    def get_atomic_action(self, atom_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM atomic_actions WHERE id = ?", (atom_id,)).fetchone()
        return None if row is None else self._atom_row(row)

    def list_atomic_actions(self, limit: int = 200) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 500))
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM atomic_actions ORDER BY last_seen_at DESC, id DESC LIMIT ?", (limit,)).fetchall()
        return [self._atom_row(row) for row in rows]

    def delete_atomic_action(self, atom_id: str) -> bool:
        with self._connect() as conn:
            cursor = conn.execute("DELETE FROM atomic_actions WHERE id = ?", (atom_id,))
            conn.commit()
            return cursor.rowcount > 0

    # -- trajectory simulation -------------------------------------------------
    def create_simulation(
        self, sim_id: str, *, scenario_id: str, scenario_version: str, title: str, intensity: str,
        user_count: int, eligible_count: int, seed: int, config: dict[str, Any], users: list[dict[str, Any]],
    ) -> None:
        ts = now_iso()
        with self._connect() as conn:
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    "INSERT INTO sim_runs(id, scenario_id, scenario_version, title, intensity, user_count, eligible_count, seed, status, created_at, config_json) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (sim_id, scenario_id, scenario_version, title, intensity, user_count, eligible_count, seed, "queued", ts,
                     json.dumps(config, ensure_ascii=False)),
                )
                for item in users:
                    conn.execute(
                        "INSERT INTO sim_run_users(sim_run_id, user_id, role, layer, run_id, quota_layer, steps_planned, status, module_id, module_name) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (sim_id, item["userId"], item["role"], item["layer"], item.get("runId"), item["quotaLayer"], int(item["stepsPlanned"]), "queued", item.get("moduleId"), item.get("moduleName")),
                    )
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def update_simulation(self, sim_id: str, **fields: Any) -> None:
        allowed = {"status", "started_at", "finished_at", "pause_kind", "pause_message", "blocked_user_id", "error"}
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError("unsupported simulation fields: " + ", ".join(sorted(unknown)))
        if not fields:
            return
        assignments = ", ".join(f"{key} = ?" for key in fields)
        with self._connect() as conn:
            conn.execute(f"UPDATE sim_runs SET {assignments} WHERE id = ?", (*fields.values(), sim_id))
            conn.commit()

    def update_sim_user(self, sim_run_id: str, user_id: str, **fields: Any) -> None:
        allowed = {"status", "steps_completed", "steps_failed", "error", "started_at", "finished_at"}
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError("unsupported simulation user fields: " + ", ".join(sorted(unknown)))
        if not fields:
            return
        assignments = ", ".join(f"{key} = ?" for key in fields)
        with self._connect() as conn:
            conn.execute(f"UPDATE sim_run_users SET {assignments} WHERE sim_run_id = ? AND user_id = ?", (*fields.values(), sim_run_id, user_id))
            conn.commit()

    def record_sim_step(
        self, sim_run_id: str, *, user_id: str, run_id: str | None, step_log_id: int | None, macro_id: str,
        title: str, step_index: int, status: str, started_at: str, finished_at: str | None = None,
        duration_ms: int | None = None, detail: dict[str, Any] | None = None,
    ) -> None:
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO sim_run_steps(sim_run_id, user_id, run_id, step_log_id, macro_id, title, step_index, status, started_at, finished_at, duration_ms, detail_json) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) "
                "ON CONFLICT(sim_run_id, user_id, step_index) DO UPDATE SET run_id=excluded.run_id, step_log_id=excluded.step_log_id, "
                "macro_id=excluded.macro_id, title=excluded.title, status=excluded.status, started_at=excluded.started_at, "
                "finished_at=excluded.finished_at, duration_ms=excluded.duration_ms, detail_json=excluded.detail_json",
                (sim_run_id, user_id, run_id, step_log_id, macro_id, title, step_index, status, started_at, finished_at, duration_ms,
                 json.dumps(detail or {}, ensure_ascii=False)),
            )
            conn.commit()

    def get_simulation(self, sim_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            run = conn.execute("SELECT * FROM sim_runs WHERE id = ?", (sim_id,)).fetchone()
            if run is None:
                return None
            users = conn.execute("SELECT * FROM sim_run_users WHERE sim_run_id = ? ORDER BY rowid", (sim_id,)).fetchall()
            steps = conn.execute("SELECT * FROM sim_run_steps WHERE sim_run_id = ? ORDER BY started_at, id", (sim_id,)).fetchall()
        return {"run": dict(run), "users": [dict(row) for row in users], "steps": [dict(row) for row in steps]}

    def list_simulations(self, limit: int = 20) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM sim_runs ORDER BY created_at DESC LIMIT ?", (limit,)).fetchall()
        return [dict(row) for row in rows]

    # -- resident-active long-lived runs ----------------------------------------
    def create_resident_run(self, resident_id: str, *, title: str, config: dict[str, Any], accounts: list[dict[str, Any]]) -> None:
        ts = now_iso()
        with self._connect() as conn:
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.execute(
                    "INSERT INTO resident_runs(id, title, status, created_at, started_at, config_json) VALUES (?, ?, ?, ?, ?, ?)",
                    (resident_id, title, "running", ts, ts, json.dumps(config, ensure_ascii=False)),
                )
                for item in accounts:
                    conn.execute(
                        "INSERT INTO resident_accounts(resident_run_id, user_id, role, layer, run_id, status, started_at, module_id, module_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (resident_id, item["userId"], item["role"], item["layer"], item.get("runId"), "starting", ts, item.get("moduleId"), item.get("moduleName")),
                    )
                conn.commit()
            except Exception:
                conn.rollback()
                raise

    def update_resident_run(self, resident_run_id: str, **fields: Any) -> None:
        allowed = {"status", "started_at", "finished_at", "error", "config_json"}
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError("unsupported resident run fields: " + ", ".join(sorted(unknown)))
        if not fields:
            return
        assignments = ", ".join(f"{key} = ?" for key in fields)
        with self._connect() as conn:
            conn.execute(f"UPDATE resident_runs SET {assignments} WHERE id = ?", (*fields.values(), resident_run_id))
            conn.commit()

    def update_resident_account(self, resident_run_id: str, user_id: str, **fields: Any) -> None:
        allowed = {"status", "error", "next_due_at", "last_activity_at", "last_macro_id", "last_macro_title",
                   "last_result", "activities_completed", "activities_failed", "started_at", "finished_at"}
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError("unsupported resident account fields: " + ", ".join(sorted(unknown)))
        if not fields:
            return
        assignments = ", ".join(f"{key} = ?" for key in fields)
        with self._connect() as conn:
            conn.execute(f"UPDATE resident_accounts SET {assignments} WHERE resident_run_id = ? AND user_id = ?",
                         (*fields.values(), resident_run_id, user_id))
            conn.commit()

    def start_resident_activity(self, resident_run_id: str, *, user_id: str, run_id: str | None, macro_id: str,
                                title: str, scheduled_at: str | None, started_at: str,
                                detail: dict[str, Any] | None = None) -> int:
        with self._connect() as conn:
            cursor = conn.execute(
                "INSERT INTO resident_activities(resident_run_id, user_id, run_id, macro_id, title, status, scheduled_at, started_at, detail_json) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (resident_run_id, user_id, run_id, macro_id, title, "running", scheduled_at, started_at,
                 json.dumps(detail or {}, ensure_ascii=False)),
            )
            conn.commit()
            return int(cursor.lastrowid)

    def finish_resident_activity(self, activity_id: int, *, status: str, finished_at: str, duration_ms: int,
                                 error: str | None = None, detail: dict[str, Any] | None = None) -> None:
        with self._connect() as conn:
            conn.execute(
                "UPDATE resident_activities SET status = ?, finished_at = ?, duration_ms = ?, error = ?, detail_json = ? WHERE id = ?",
                (status, finished_at, max(0, int(duration_ms)), error, json.dumps(detail or {}, ensure_ascii=False), activity_id),
            )
            conn.commit()

    def get_resident_run(self, resident_run_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            run = conn.execute("SELECT * FROM resident_runs WHERE id = ?", (resident_run_id,)).fetchone()
            if run is None:
                return None
            accounts = conn.execute("SELECT * FROM resident_accounts WHERE resident_run_id = ? ORDER BY rowid", (resident_run_id,)).fetchall()
            activities = conn.execute("SELECT * FROM resident_activities WHERE resident_run_id = ? ORDER BY started_at DESC, id DESC", (resident_run_id,)).fetchall()
        return {"run": dict(run), "accounts": [dict(row) for row in accounts], "activities": [dict(row) for row in activities]}

    def list_resident_runs(self, limit: int = 50) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 200))
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT r.*, "
                "(SELECT COUNT(*) FROM resident_activities a WHERE a.resident_run_id = r.id) AS total_activities, "
                "(SELECT COUNT(*) FROM resident_activities a WHERE a.resident_run_id = r.id AND a.status = 'failed') AS failed_activities, "
                "(SELECT COUNT(*) FROM resident_accounts u WHERE u.resident_run_id = r.id AND u.status = 'needs_attention') AS needs_attention, "
                "(SELECT COUNT(*) FROM resident_accounts u WHERE u.resident_run_id = r.id AND u.status IN ('active', 'running')) AS active_accounts, "
                "(SELECT MAX(a.started_at) FROM resident_activities a WHERE a.resident_run_id = r.id) AS last_activity_at "
                "FROM resident_runs r ORDER BY r.created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
        return [dict(row) for row in rows]

    def active_resident_run(self) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM resident_runs WHERE status IN ('running', 'paused', 'stopping') ORDER BY created_at DESC LIMIT 1").fetchone()
        return None if row is None else dict(row)

    def has_active_resident_run(self) -> bool:
        return self.active_resident_run() is not None

    def has_active_simulation(self) -> bool:
        with self._connect() as conn:
            row = conn.execute("SELECT 1 FROM sim_runs WHERE status IN ('queued', 'running', 'paused', 'stopping') LIMIT 1").fetchone()
        return row is not None

    def active_runtime_tasks(self) -> list[dict[str, Any]]:
        """Active simulation/write-lab and resident tasks in the same status set that blocks import/restore."""
        with self._connect() as conn:
            sims = conn.execute("SELECT id, title, scenario_id FROM sim_runs WHERE status IN ('queued', 'running', 'paused', 'stopping') ORDER BY created_at ASC, id ASC").fetchall()
            residents = conn.execute("SELECT id, title FROM resident_runs WHERE status IN ('running', 'paused', 'stopping') ORDER BY created_at ASC, id ASC").fetchall()
        tasks: list[dict[str, Any]] = [
            {"id": str(row["id"]), "kind": "simulation", "title": str(row["title"] or row["scenario_id"] or row["id"])} for row in sims
        ]
        tasks.extend({"id": str(row["id"]), "kind": "resident", "title": str(row["title"] or row["id"])} for row in residents)
        return tasks

    def latest_finished_simulation(self, scenario_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM sim_runs WHERE scenario_id = ? AND status IN ('completed', 'stopped', 'failed') ORDER BY created_at DESC LIMIT 1",
                (scenario_id,),
            ).fetchone()
        return None if row is None else dict(row)

    def interrupt_resident_runs(self) -> list[dict[str, Any]]:
        ts = now_iso()
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM resident_runs WHERE status IN ('running', 'paused', 'stopping')").fetchall()
            interrupted = [dict(row) for row in rows]
            if interrupted:
                conn.execute("BEGIN IMMEDIATE")
                try:
                    for row in interrupted:
                        rid = row["id"]
                        conn.execute(
                            "UPDATE resident_runs SET status = 'stopped', finished_at = ?, error = ? WHERE id = ?",
                            (ts, "应用重启，常驻活跃已自动停止", rid),
                        )
                        conn.execute(
                            "UPDATE resident_accounts SET status = CASE WHEN status = 'needs_attention' THEN 'needs_attention' ELSE 'stopped' END, "
                            "error = COALESCE(error, '应用重启，常驻活跃已自动停止'), finished_at = ?, next_due_at = NULL WHERE resident_run_id = ?",
                            (ts, rid),
                        )
                        conn.execute(
                            "UPDATE runs SET status = 'stopped', finished_at = ?, error = COALESCE(error, '应用重启，常驻活跃已自动停止') "
                            "WHERE id IN (SELECT run_id FROM resident_accounts WHERE resident_run_id = ?) AND status IN ('queued', 'running')",
                            (ts, rid),
                        )
                    conn.commit()
                except Exception:
                    conn.rollback()
                    raise
        return interrupted

    # -- trajectory simulation settings / presets ------------------------------
    def get_sim_setting(self, key: str) -> Any:
        with self._connect() as conn:
            row = conn.execute("SELECT value_json FROM sim_settings WHERE key = ?", (key,)).fetchone()
        if row is None:
            return None
        try:
            return json.loads(row["value_json"])
        except (TypeError, json.JSONDecodeError):
            return None

    def set_sim_setting(self, key: str, value: Any) -> None:
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO sim_settings(key, value_json, updated_at) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=excluded.updated_at",
                (key, json.dumps(value, ensure_ascii=False), now_iso()),
            )
            conn.commit()

    def list_sim_presets(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM sim_presets ORDER BY updated_at DESC, id").fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            try:
                quotas = json.loads(row["quotas_json"] or "{}")
            except (TypeError, json.JSONDecodeError):
                quotas = {}
            result.append({
                "id": row["id"], "name": row["name"], "scenarioId": row["scenario_id"], "intensity": row["intensity"],
                "userCount": row["user_count"], "seed": row["seed"], "quotas": quotas,
                "createdAt": row["created_at"], "updatedAt": row["updated_at"],
            })
        return result

    def create_sim_preset(self, preset_id: str, *, name: str, scenario_id: str, intensity: str, user_count: int, seed: int, quotas: dict[str, int]) -> None:
        ts = now_iso()
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO sim_presets(id, name, scenario_id, intensity, user_count, seed, quotas_json, created_at, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (preset_id, name, scenario_id, intensity, user_count, seed, json.dumps(quotas, ensure_ascii=False), ts, ts),
            )
            conn.commit()

    def delete_sim_preset(self, preset_id: str) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM sim_presets WHERE id = ?", (preset_id,))
            conn.commit()
            return cur.rowcount > 0

    # -- canonical standard business action library -----------------------------
    @staticmethod
    def _standard_set_row(row: sqlite3.Row, action_count: int) -> dict[str, Any]:
        return {
            "setId": int(row["id"]),
            "schemaVersion": row["schema_version"],
            "name": row["name"],
            "description": row["description"],
            "source": json.loads(row["source_json"]),
            "totals": json.loads(row["totals_json"]),
            "taxonomy": json.loads(row["taxonomy_json"]),
            "sourceFile": row["source_file"],
            "sourceSha256": row["source_sha256"],
            "importedAt": row["imported_at"],
            "actionCount": int(action_count),
        }

    def standard_library_meta(self) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM standard_action_sets WHERE active = 1 ORDER BY id DESC LIMIT 1").fetchone()
            if row is None:
                return None
            count = conn.execute("SELECT COUNT(*) FROM standard_actions WHERE set_id = ?", (row["id"],)).fetchone()[0]
        return self._standard_set_row(row, int(count))

    def active_standard_library(self) -> dict[str, Any] | None:
        """Return the active canonical action library (raw actions) for builtin asset snapshots."""
        with self._connect() as conn:
            active = conn.execute("SELECT * FROM standard_action_sets WHERE active = 1 ORDER BY id DESC LIMIT 1").fetchone()
            if active is None:
                return None
            rows = conn.execute("SELECT raw_json FROM standard_actions WHERE set_id = ? ORDER BY rowid", (active["id"],)).fetchall()
        meta = self._standard_set_row(active, len(rows))
        actions: list[dict[str, Any]] = []
        for row in rows:
            try:
                parsed = json.loads(row["raw_json"]) if row["raw_json"] else {}
            except (TypeError, json.JSONDecodeError):
                continue
            if isinstance(parsed, dict):
                actions.append(parsed)
        return {
            "schema_version": meta["schemaVersion"], "name": meta["name"], "description": meta["description"],
            "source": meta["source"], "totals": meta["totals"], "taxonomy": meta["taxonomy"],
            "license_types": [], "actions": actions, "source_sha256": meta["sourceSha256"],
        }

    def import_standard_library(self, library: dict[str, Any], source_file: str | None = None) -> dict[str, Any]:
        """Stage the new set and verify its row count before switching active and deleting superseded sets."""
        actions = library.get("actions")
        if not isinstance(actions, list) or not actions:
            raise ValueError("标准动作库 actions 必须是非空数组")
        sha = str(library.get("source_sha256") or "")
        if len(sha) != 64:
            raise ValueError("标准动作库缺少有效的 source_sha256")
        now = now_iso()
        with self._connect() as conn:
            try:
                conn.execute("BEGIN IMMEDIATE")
                existing = conn.execute("SELECT * FROM standard_action_sets WHERE source_sha256 = ?", (sha,)).fetchone()
                ready = existing is not None and int(existing["active"]) == 1
                if not ready:
                    if existing is not None:
                        set_id = int(existing["id"])
                    else:
                        cursor = conn.execute(
                            "INSERT INTO standard_action_sets(schema_version, name, description, source_json, totals_json, taxonomy_json, source_file, source_sha256, imported_at, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
                            (library["schema_version"], library["name"], library.get("description", ""), json.dumps(library.get("source") or {}, ensure_ascii=False), json.dumps(library.get("totals") or {}, ensure_ascii=False), json.dumps(library.get("taxonomy") or [], ensure_ascii=False), source_file or library.get("source_file") or None, sha, now),
                        )
                        set_id = int(cursor.lastrowid)
                        rows = []
                        for a in actions:
                            rows.append((
                                set_id, a["action_id"], a["action_name"], a["method"], a["action_key"], a["nature"], a["action_type"], a["action_type_code"],
                                a["data_impact"], a["business_module"], json.dumps(a.get("business_modules") or [], ensure_ascii=False), a["controller"],
                                a["primary_license_category"], json.dumps(a.get("license_packages") or [], ensure_ascii=False), a["primary_license_function"],
                                json.dumps(a.get("license_functions") or [], ensure_ascii=False), int(a["usage_count"]), float(a["usage_share_pct"]),
                                int(a["success_count"]), int(a["failure_count"]), float(a["success_rate_pct"]), int(a["user_count"]),
                                a["first_seen"], a["last_seen"], float(a["duration_ms_avg"]), float(a["duration_ms_p95"]), float(a["duration_ms_max"]),
                                a["top_users"], a["common_failures"], json.dumps(a.get("tags") or [], ensure_ascii=False), json.dumps(a, ensure_ascii=False, separators=(",", ":")),
                            ))
                        placeholders = ",".join(["?"] * 31)
                        conn.executemany(
                            "INSERT INTO standard_actions(set_id, action_id, action_name, method, action_key, nature, action_type, action_type_code, data_impact, business_module, business_modules_json, controller, primary_license_category, license_packages_json, primary_license_function, license_functions_json, usage_count, usage_share_pct, success_count, failure_count, success_rate_pct, user_count, first_seen, last_seen, duration_ms_avg, duration_ms_p95, duration_ms_max, top_users, common_failures, tags_json, raw_json) VALUES (" + placeholders + ")",
                            rows,
                        )
                    staged_count = int(conn.execute("SELECT COUNT(*) FROM standard_actions WHERE set_id = ?", (set_id,)).fetchone()[0])
                    if staged_count != len(actions):
                        raise RuntimeError(f"标准动作库校验失败：期望 {len(actions)} 条，实际写入 {staged_count} 条")
                    # New set is complete and active: deactivate (retain) prior versions for rollback/audit; never delete runtime executable actions.
                    conn.execute("UPDATE standard_action_sets SET active = CASE WHEN id = ? THEN 1 ELSE 0 END", (set_id,))
                    conn.commit()
            except Exception:
                conn.rollback()
                raise
        meta = self.standard_library_meta()
        if meta is None:  # pragma: no cover
            raise RuntimeError("标准动作库激活失败")
        return meta

    @staticmethod
    def _standard_action_row(row: sqlite3.Row) -> dict[str, Any]:
        raw = json.loads(row["raw_json"]) if row["raw_json"] else {}
        return {
            "actionId": row["action_id"], "actionName": row["action_name"], "method": row["method"], "actionKey": row["action_key"],
            "nature": row["nature"], "actionType": row["action_type"], "actionTypeCode": row["action_type_code"], "dataImpact": row["data_impact"],
            "businessModule": row["business_module"], "businessModules": json.loads(row["business_modules_json"]), "controller": row["controller"],
            "primaryLicenseCategory": row["primary_license_category"], "licensePackages": json.loads(row["license_packages_json"]),
            "primaryLicenseFunction": row["primary_license_function"], "licenseFunctions": json.loads(row["license_functions_json"]),
            "primaryLicenseTag": raw.get("primary_license_tag", ""), "licenseTags": raw.get("license_tags", []),
            "licenseTagStatus": raw.get("license_tag_status", ""),
            "usageCount": int(row["usage_count"]), "usageSharePct": float(row["usage_share_pct"]), "successCount": int(row["success_count"]),
            "failureCount": int(row["failure_count"]), "successRatePct": float(row["success_rate_pct"]), "userCount": int(row["user_count"]),
            "firstSeen": row["first_seen"], "lastSeen": row["last_seen"], "durationMsAvg": float(row["duration_ms_avg"]),
            "durationMsP95": float(row["duration_ms_p95"]), "durationMsMax": float(row["duration_ms_max"]), "topUsers": row["top_users"],
            "commonFailures": row["common_failures"], "tags": json.loads(row["tags_json"]),
        }

    def list_standard_actions(self, *, q: str = "", nature: str = "", action_type: str = "", module: str = "", limit: int = 50, offset: int = 0) -> dict[str, Any]:
        with self._connect() as conn:
            active = conn.execute("SELECT * FROM standard_action_sets WHERE active = 1 ORDER BY id DESC LIMIT 1").fetchone()
            if active is None:
                return {"library": None, "actions": [], "total": 0, "limit": limit, "offset": offset, "facets": {"natures": [], "types": [], "modules": []}}
            set_id = int(active["id"])
            where = ["a.set_id = ?"]
            params: list[Any] = [set_id]
            query = str(q or "").strip()
            if query:
                escaped = query.replace("!", "!!").replace("%", "!%").replace("_", "!_")
                pattern = f"%{escaped}%"
                where.append("(a.action_name LIKE ? ESCAPE '!' OR a.method LIKE ? ESCAPE '!' OR a.action_id LIKE ? ESCAPE '!' OR a.business_module LIKE ? ESCAPE '!' OR a.controller LIKE ? ESCAPE '!')")
                params.extend([pattern] * 5)
            if nature:
                where.append("a.nature = ?")
                params.append(nature)
            if action_type:
                where.append("a.action_type_code = ?")
                params.append(action_type)
            if module:
                where.append("a.business_module = ?")
                params.append(module)
            clause = " AND ".join(where)
            total = int(conn.execute("SELECT COUNT(*) FROM standard_actions a WHERE " + clause, params).fetchone()[0])
            limit = max(1, min(int(limit), 200))
            offset = max(0, int(offset))
            rows = conn.execute("SELECT a.* FROM standard_actions a WHERE " + clause + " ORDER BY a.usage_count DESC, a.action_id ASC LIMIT ? OFFSET ?", [*params, limit, offset]).fetchall()
            action_count = int(conn.execute("SELECT COUNT(*) FROM standard_actions WHERE set_id = ?", (set_id,)).fetchone()[0])
            natures = [{"value": r["value"], "count": int(r["count"])} for r in conn.execute("SELECT nature AS value, COUNT(*) AS count FROM standard_actions WHERE set_id = ? GROUP BY nature ORDER BY count DESC", (set_id,))]
            types = [{"value": r["value"], "label": r["label"], "count": int(r["count"])} for r in conn.execute("SELECT action_type_code AS value, MIN(action_type) AS label, COUNT(*) AS count FROM standard_actions WHERE set_id = ? GROUP BY action_type_code ORDER BY count DESC", (set_id,))]
            modules = [{"value": r["value"], "count": int(r["count"])} for r in conn.execute("SELECT business_module AS value, COUNT(*) AS count FROM standard_actions WHERE set_id = ? GROUP BY business_module ORDER BY count DESC, value ASC", (set_id,))]
        return {"library": self._standard_set_row(active, action_count), "actions": [self._standard_action_row(row) for row in rows], "total": total, "limit": limit, "offset": offset, "facets": {"natures": natures, "types": types, "modules": modules}}

    def get_run_detail(self, run_id: str) -> dict[str, Any] | None:
        run = self.get_run(run_id)
        if run is None:
            return None
        return {**run, "steps": self.list_steps(run_id), "actions": self.list_actions(run_id)}
