"""Long-lived resident-active scheduler: account browsers stay open and perform random calibrated read-only macros."""
from __future__ import annotations

import json
import logging
import random
import secrets
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from .runner import is_transient_login_error
from .simulation import MANUAL_CHALLENGE_RE, SimulationService, random_profile_layers
from .simulation_modules import (
    LOGIN_GATE_LIMIT, LOGIN_MAX_ATTEMPTS, LOGIN_RETRY_BACKOFF_RANGE_MS, MODULE_LIMITS,
    RESIDENT_LOGIN_JITTER_MAX_MS,
)
from .store import Store, now_iso

LOGGER = logging.getLogger("test_assistant.resident")
RESIDENT_INTERVAL_RANGE_MS = (29 * 60 * 1000, 31 * 60 * 1000)
DEFAULT_INTERVAL_RANGE_MS = RESIDENT_INTERVAL_RANGE_MS
RESIDENT_BATCH_INTERVAL_RANGE_MS = (24 * 60 * 1000, 36 * 60 * 1000)
DEFAULT_BATCH_INTERVAL_RANGE_MS = RESIDENT_BATCH_INTERVAL_RANGE_MS
DEFAULT_INITIAL_OFFSET_MAX_MS = 60 * 1000
RESIDENT_REENTRY_OFFSET_MAX_MS = 60 * 1000
TERMINAL_STATUSES = {"stopped", "failed", "completed"}
ACTIVE_STATUSES = {"running", "paused", "stopping"}


class ResidentError(Exception):
    pass


def _iso_at(timestamp: float) -> str:
    return datetime.fromtimestamp(timestamp, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _parse_iso(value: Any) -> float | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _looks_like_login_error(message: str) -> bool:
    lower = message.lower()
    return any(token in message for token in ("登录", "未登录", "会话失效", "会话过期")) or any(
        token in lower for token in ("login", "signin", "unauthorized", "401")
    )


def _account_module_list(assignment: Any) -> list[dict[str, str]]:
    """Normalize a stored account->module assignment (legacy single or multi-module list)."""
    if not isinstance(assignment, dict):
        return []
    entries: list[dict[str, str]] = []
    raw_modules = assignment.get("modules")
    if isinstance(raw_modules, list):
        for item in raw_modules:
            if isinstance(item, dict) and item.get("moduleId"):
                entries.append({"moduleId": str(item.get("moduleId")), "moduleName": str(item.get("moduleName") or "")})
    if not entries and assignment.get("moduleId"):
        entries.append({"moduleId": str(assignment.get("moduleId")), "moduleName": str(assignment.get("moduleName") or "")})
    return entries


def _module_assignments_by_user(config_modules: Any, account_modules: Any) -> dict[str, list[dict[str, str]]]:
    """Build userId -> ordered module memberships from run config, honoring explicit accountModules."""
    mapping: dict[str, list[dict[str, str]]] = {}
    if isinstance(config_modules, list):
        for module in config_modules:
            if not isinstance(module, dict) or not module.get("moduleId"):
                continue
            entry = {"moduleId": str(module.get("moduleId")), "moduleName": str(module.get("moduleName") or "")}
            for raw_uid in module.get("userIds", []) if isinstance(module.get("userIds"), list) else []:
                memberships = mapping.setdefault(str(raw_uid), [])
                if entry not in memberships:
                    memberships.append(entry)
    if isinstance(account_modules, dict):
        for raw_uid, assignment in account_modules.items():
            entries = _account_module_list(assignment)
            if entries:
                mapping[str(raw_uid)] = entries
    return mapping


class _ResidentControl:
    def __init__(self, run_id: str, *, original_max_browsers: int, pool_size: int, raised_max_browsers: bool, macros: list[dict[str, Any]],
                 module_mode: bool = False, modules: list[dict[str, Any]] | None = None, module_by_user: dict[str, dict[str, Any]] | None = None,
                 module_semaphores: dict[str, threading.BoundedSemaphore] | None = None, login_gate: threading.BoundedSemaphore | None = None):
        self.run_id = run_id
        self.original_max_browsers = original_max_browsers
        self.pool_size = pool_size
        self.raised_max_browsers = raised_max_browsers
        self.macros = macros
        self.module_mode = module_mode
        self.modules = modules or []
        self.module_by_user = module_by_user or {}
        self.module_semaphores = module_semaphores or {}
        self.login_gate = login_gate or threading.BoundedSemaphore(LOGIN_GATE_LIMIT)
        self.executing: set[str] = set()
        self.executing_modules: dict[str, str] = {}
        self.state_lock = threading.Lock()
        self.condition = threading.Condition()
        self.ready_users: set[str] = set()
        self.unavailable_users: set[str] = set()
        self.assignments: dict[str, tuple[int, list[dict[str, Any]]]] = {}
        self.finished_marks: dict[str, int] = {}
        self.covered_users: set[str] = set()
        self.module_cursor: dict[str, int] = {}
        self.last_macros: dict[str, str | None] = {}
        self.next_batch_start: float | None = None
        self.batch_seq = 0
        self.login_attempts: dict[str, int] = {}
        self.login_stage: dict[str, str] = {}
        self.stop_event = threading.Event()
        self.run_event = threading.Event()
        self.run_event.set()
        self.done_event = threading.Event()
        self.workers: dict[str, threading.Thread] = {}
        self.workers_lock = threading.Lock()
        self.coordinator: threading.Thread | None = None


class ResidentService:
    def __init__(
        self,
        simulations: SimulationService,
        store: Store,
        runner: Any,
        set_max_browsers: Callable[[int], Any] | None = None,
        *,
        interval_range_ms: tuple[int, int] = DEFAULT_INTERVAL_RANGE_MS,
        batch_interval_range_ms: tuple[int, int] = DEFAULT_BATCH_INTERVAL_RANGE_MS,
        initial_offset_max_ms: int = DEFAULT_INITIAL_OFFSET_MAX_MS,
    ) -> None:
        self.simulations = simulations
        self.store = store
        self.runner = runner
        self.set_max_browsers = set_max_browsers
        low, high = int(interval_range_ms[0]), int(interval_range_ms[1])
        if low <= 0 or high < low:
            raise ValueError("interval_range_ms must be positive and ordered")
        self.interval_range_ms = (low, high)
        batch_low, batch_high = int(batch_interval_range_ms[0]), int(batch_interval_range_ms[1])
        if batch_low <= 0 or batch_high < batch_low:
            raise ValueError("batch_interval_range_ms must be positive and ordered")
        self.batch_interval_range_ms = (batch_low, batch_high)
        self.initial_offset_max_ms = max(0, int(initial_offset_max_ms))
        self.reentry_offset_max_ms = RESIDENT_REENTRY_OFFSET_MAX_MS
        self.resume_join_timeout_s = 1.0
        self.login_gate = threading.BoundedSemaphore(LOGIN_GATE_LIMIT)
        self.cold_login_gate = self.login_gate
        self.login_backoff_range_ms = LOGIN_RETRY_BACKOFF_RANGE_MS
        self.login_jitter_max_ms = RESIDENT_LOGIN_JITTER_MAX_MS
        self.poll_seconds = 0.2
        self._lock = threading.RLock()
        self._controls: dict[str, _ResidentControl] = {}
        self._recover_interrupted_runs()

    @staticmethod
    def _choose_macro(macros: list[dict[str, Any]], last_macro_id: Any) -> dict[str, Any]:
        if not macros:
            raise ResidentError("没有可用于常驻的只读宏")
        candidates = [item for item in macros if item["id"] != last_macro_id] if len(macros) > 1 else macros
        return random.choice(candidates or macros)

    # -- lifecycle helpers ----------------------------------------------------
    def _recover_interrupted_runs(self) -> None:
        try:
            stale = self.store.interrupt_resident_runs()
        except Exception:
            LOGGER.exception("failed to interrupt stale resident runs")
            return
        for row in stale:
            try:
                config = json.loads(row.get("config_json") or "{}")
            except Exception:
                config = {}
            if config.get("raisedMaxBrowsers") and isinstance(config.get("originalMaxBrowsers"), int):
                try:
                    self._set_max_browsers_value(int(config["originalMaxBrowsers"]))
                except Exception:
                    LOGGER.exception("failed to restore max browsers after interrupted resident run %s", row.get("id"))

    def _set_max_browsers_value(self, value: int) -> None:
        if self.set_max_browsers is not None:
            self.set_max_browsers(value)
        else:
            self.runner.set_max_browsers(value)

    def _account_display(self, user_id: str) -> dict[str, Any]:
        try:
            account = self.runner._require_account(user_id)
        except KeyError:
            return {"displayName": user_id, "role": "", "userId": user_id}
        return {"displayName": account.display_name or user_id, "role": account.role, "userId": user_id}

    # -- validation / start ---------------------------------------------------
    def _validated_macros(self, payload: dict[str, Any]) -> list[dict[str, Any]]:
        runtime = self.simulations.runtime
        business_macros = runtime.business_macros
        by_id = {macro["id"]: macro for macro in business_macros}
        raw = payload.get("macroIds")
        if raw is None:
            return list(business_macros)
        if not isinstance(raw, list) or not raw or any(not isinstance(item, str) or not item.strip() for item in raw):
            raise ResidentError("macroIds 必须是非空字符串数组")
        ids = [item.strip() for item in raw]
        if len(set(ids)) != len(ids):
            raise ResidentError("macroIds 不能包含重复宏")
        bad = [mid for mid in ids if mid not in by_id]
        if bad:
            raise ResidentError("常驻只允许使用已校准的 G0/P0/P1 只读宏，包含未备案宏：" + ", ".join(bad[:3]))
        if len(set(ids)) < 2:
            raise ResidentError("常驻至少选择 2 个已校准只读宏，确保同一账号连续两次不重复同一宏")
        selected = set(ids)
        return [macro for macro in business_macros if macro["id"] in selected]

    def _select_accounts(self, payload: dict[str, Any], state: dict[str, Any], rng: random.Random) -> tuple[list[dict[str, Any]], str, str | None]:
        source = payload.get("accountSource") or "random"
        if source not in {"random", "specified", "daily-sample"}:
            raise ResidentError("accountSource 必须是 random / specified / daily-sample")
        accounts_by_id = {account.user_id: account for account in self.runner.accounts_private()}
        eligible_count = int(state["eligibleCount"])
        if eligible_count <= 0:
            raise ResidentError("没有已授权的可模拟账号，请先导入账号")
        selected: list[dict[str, Any]] = []
        daily_run_id: str | None = None
        if source == "random":
            raw_count = payload.get("count", 15)
            if isinstance(raw_count, bool) or not isinstance(raw_count, int) or raw_count < 1 or raw_count > 64:
                raise ResidentError("常驻账号池数量必须是 1–64 的整数")
            if raw_count > eligible_count:
                raise ResidentError(f"常驻账号池不能超过可模拟账号数 {eligible_count}")
            ids = rng.sample(sorted(accounts_by_id), raw_count)
        elif source == "specified":
            raw_ids = payload.get("userIds")
            if not isinstance(raw_ids, list) or not raw_ids or len(raw_ids) > 64:
                raise ResidentError("指定账号 userIds 必须是 1–64 个账号的数组")
            ids: list[str] = []
            for raw in raw_ids:
                if not isinstance(raw, str) or not raw.strip():
                    raise ResidentError("指定账号必须是非空字符串")
                uid = raw.strip()
                if uid in ids:
                    raise ResidentError("指定账号不能重复：" + uid[:80])
                ids.append(uid)
            unavailable = [uid for uid in ids if uid not in accounts_by_id]
            if unavailable:
                raise ResidentError("指定账号中有未授权账号：" + ", ".join(unavailable[:3]))
        else:
            raw_daily = payload.get("dailyRunId")
            if raw_daily is not None:
                if not isinstance(raw_daily, str) or not raw_daily.strip():
                    raise ResidentError("dailyRunId 必须是非空字符串")
                raw = self.store.get_simulation(raw_daily.strip())
                if raw is None:
                    raise ResidentError("日常样本任务不存在：" + raw_daily[:80])
                run_row = raw["run"]
                if run_row.get("scenario_id") != "daily-readonly":
                    raise ResidentError("只能沿用日常只读活跃任务的样本")
                if run_row.get("status") not in {"completed", "stopped", "failed"}:
                    raise ResidentError("日常任务尚未结束，不能沿用其样本")
                daily_run_id = str(run_row["id"])
            else:
                row = self.store.latest_finished_simulation("daily-readonly")
                if row is None:
                    raise ResidentError("还没有已完成的日常只读活跃任务，无法沿用日常样本")
                raw = self.store.get_simulation(str(row["id"]))
                daily_run_id = str(row["id"])
            users = raw.get("users", []) if raw else []
            if not users:
                raise ResidentError("最近日常样本为空，无法沿用")
            if len(users) > 64:
                raise ResidentError(f"最近日常样本有 {len(users)} 人，超过常驻上限 64；请改用自定义账号或先将日常样本调小")
            ids = []
            for user in users:
                uid = str(user.get("user_id") or "")
                if not uid or uid in ids:
                    continue
                ids.append(uid)
            unavailable = [uid for uid in ids if uid not in accounts_by_id]
            if unavailable:
                raise ResidentError("日常样本中有账号已不可用，请重新抽样或改用自定义账号")
        selected = [{"account": accounts_by_id[uid], "userId": uid} for uid in ids]
        if source == "random":
            rng.shuffle(selected)
        layers = random_profile_layers([item["userId"] for item in selected], rng)
        for item in selected:
            item["layer"] = layers[item["userId"]]
        if not selected or len(selected) > 64:
            raise ResidentError("常驻账号池必须是 1–64 个账号")
        return selected, source, daily_run_id

    def _resolve_modules_config(self, payload: dict[str, Any], state: dict[str, Any], runtime: Any | None = None) -> tuple[list[dict[str, Any]], str, str | None]:
        runtime = runtime or self.simulations.runtime
        max_modules = max(1, len(runtime.modules))
        raw_modules = payload.get("modules")
        if not isinstance(raw_modules, list) or not (1 <= len(raw_modules) <= max_modules):
            raise ResidentError(f"常驻 modules 必须是 1–{max_modules} 个功能模块配置项组成的非空数组")
        modules_by_id = runtime.module_by_id
        accounts_by_id = {account.user_id: account for account in self.runner.accounts_private()}
        raw_source = payload.get("accountSource")
        if raw_source in (None, "", "custom", "specified"):
            source, sample_mode = "custom", False
        elif raw_source == "daily-sample":
            source, sample_mode = "daily-sample", True
        else:
            raise ResidentError("常驻模块模式的 accountSource 必须是 custom 或 daily-sample")
        sample_groups: dict[str, list[str]] = {}
        daily_run_id: str | None = None
        if sample_mode:
            raw_daily = payload.get("dailyRunId")
            if raw_daily is not None:
                if not isinstance(raw_daily, str) or not raw_daily.strip():
                    raise ResidentError("dailyRunId 必须是非空字符串")
                raw = self.store.get_simulation(raw_daily.strip())
                if raw is None:
                    raise ResidentError("日常样本任务不存在：" + raw_daily[:80])
                run_row = raw["run"]
                if run_row.get("scenario_id") != "daily-readonly":
                    raise ResidentError("只能沿用日常只读活跃任务的样本")
                if run_row.get("status") not in {"completed", "stopped", "failed"}:
                    raise ResidentError("日常任务尚未结束，不能沿用其样本")
                daily_run_id = str(run_row["id"])
            else:
                row = self.store.latest_finished_simulation("daily-readonly")
                if row is None:
                    raise ResidentError("还没有已完成的日常只读活跃任务，无法沿用日常样本")
                raw = self.store.get_simulation(str(row["id"]))
                daily_run_id = str(row["id"])
            users = raw.get("users", []) if raw else []
            if not users:
                raise ResidentError("最近日常样本为空，无法沿用")
            if len(users) > MODULE_LIMITS["maxAccounts"]:
                raise ResidentError(f"最近日常样本有 {len(users)} 人，超过常驻上限 64；请改用自定义账号或先将日常样本调小")
            try:
                sample_config = json.loads((raw or {}).get("run", {}).get("config_json") or "{}") if raw else {}
            except Exception:
                sample_config = {}
            sample_user_ids: list[str] = []
            for user in users:
                uid = str(user.get("user_id") or "")
                if uid and uid not in sample_user_ids:
                    sample_user_ids.append(uid)
            # The daily run's module config is authoritative for memberships and supports overlapping userIds.
            configured_modules = sample_config.get("modules") if isinstance(sample_config.get("modules"), list) else []
            if configured_modules:
                for module_cfg in configured_modules:
                    if not isinstance(module_cfg, dict):
                        continue
                    mid = str(module_cfg.get("moduleId") or "")
                    if mid not in modules_by_id:
                        raise ResidentError("日常样本包含未知功能模块，不能按模块沿用：" + mid[:80])
                    members = sample_groups.setdefault(mid, [])
                    for raw_uid in module_cfg.get("userIds", []) if isinstance(module_cfg.get("userIds"), list) else []:
                        uid = str(raw_uid or "")
                        if uid in sample_user_ids and uid not in members:
                            members.append(uid)
            # Backward compatibility: older module-mode rows may only carry each user's primary module_id.
            for user in users:
                uid = str(user.get("user_id") or "")
                if not uid or any(uid in members for members in sample_groups.values()):
                    continue
                mid = str(user.get("module_id") or "")
                if mid not in modules_by_id:
                    raise ResidentError("日常样本缺少有效的许可模块归属，不能按模块沿用；请先运行模块模式日常任务")
                members = sample_groups.setdefault(mid, [])
                if uid not in members:
                    members.append(uid)
            sample_groups = {mid: uids for mid, uids in sample_groups.items() if uids}
            unavailable = [uid for uid in sample_user_ids if uid not in accounts_by_id]
            if unavailable:
                raise ResidentError("日常样本中有账号已不可模拟，请重新抽样或改用自定义账号")
        normalized: list[dict[str, Any]] = []
        seen_modules: set[str] = set()
        seen_users: set[str] = set()
        total_users = 0
        total_concurrency = 0
        for index, item in enumerate(raw_modules, start=1):
            if not isinstance(item, dict):
                raise ResidentError(f"常驻 modules 第 {index} 项必须是对象")
            raw_mid = item.get("moduleId")
            if not isinstance(raw_mid, str) or raw_mid.strip() not in modules_by_id:
                raise ResidentError(f"常驻 modules 第 {index} 项的 moduleId 无效：" + str(raw_mid)[:80])
            mid = raw_mid.strip()
            module = modules_by_id[mid]
            name = str(module["name"])
            if mid in seen_modules:
                raise ResidentError("常驻 modules 不能重复配置同一模块：" + name)
            seen_modules.add(mid)
            raw_macro_ids = item.get("macroIds")
            if not isinstance(raw_macro_ids, list) or not raw_macro_ids or any(not isinstance(value, str) or not value.strip() for value in raw_macro_ids):
                raise ResidentError(f"常驻模块「{name}」的 macroIds 必须是非空字符串数组")
            macro_ids = [value.strip() for value in raw_macro_ids]
            if len(set(macro_ids)) != len(macro_ids):
                raise ResidentError(f"常驻模块「{name}」的 macroIds 不能包含重复宏")
            bad = [macro_id for macro_id in macro_ids if macro_id not in runtime.calibrated_macro_ids]
            if bad:
                raise ResidentError("常驻只允许已校准的 G0/P0/P1 只读宏（P2 仅日常可用）；模块「" + name + "」包含未备案宏：" + ", ".join(bad[:3]))
            info_by_id = runtime.macro_module
            wrong_module = [macro_id for macro_id in macro_ids if (info_by_id.get(macro_id) or {}).get("moduleId") != mid]
            if wrong_module:
                raise ResidentError(f"常驻模块「{name}」的 macroIds 包含不属于该模块的已校准宏：" + ", ".join(wrong_module[:3]))
            if len(macro_ids) < 2:
                raise ResidentError(f"常驻每个模块至少选择 2 个已校准只读宏，确保同一账号连续两次不重复；模块「{name}」当前仅 {len(macro_ids)} 个")
            concurrency = item.get("concurrency")
            if isinstance(concurrency, bool) or not isinstance(concurrency, int):
                raise ResidentError(f"常驻模块「{name}」的 concurrency 必须是整数")
            if sample_mode:
                if mid not in sample_groups:
                    raise ResidentError(f"沿用日常样本时账号/模块归属已锁定，模块「{name}」不在样本中")
                user_ids = list(sample_groups[mid])
            else:
                raw_user_ids = item.get("userIds")
                if not isinstance(raw_user_ids, list) or not raw_user_ids or any(not isinstance(uid, str) or not uid.strip() for uid in raw_user_ids):
                    raise ResidentError(f"常驻模块「{name}」的 userIds 必须是非空字符串数组")
                user_ids = [uid.strip() for uid in raw_user_ids]
                if len(set(user_ids)) != len(user_ids):
                    raise ResidentError(f"常驻模块「{name}」的 userIds 不能重复")
                unavailable_custom = [uid for uid in user_ids if uid not in accounts_by_id]
                if unavailable_custom:
                    raise ResidentError("常驻指定账号中有未授权账号：" + ", ".join(unavailable_custom[:3]))
            if concurrency < 1 or concurrency > len(user_ids):
                raise ResidentError(f"常驻模块「{name}」的并发数必须在 1–{len(user_ids)} 之间（不超过该模块账号数）")
            seen_users.update(user_ids)
            total_concurrency += concurrency
            normalized.append({
                "moduleId": mid, "moduleName": name, "macroIds": macro_ids, "macroCount": len(macro_ids),
                "userIds": user_ids, "userCount": len(user_ids), "concurrency": concurrency,
            })
        total_users = len(seen_users)
        if sample_mode:
            missing = [mid for mid in sample_groups if mid not in seen_modules]
            if missing:
                raise ResidentError("沿用日常样本时账号/模块归属已锁定，不能遗漏样本模块：" + ", ".join(str(modules_by_id[mid]["name"]) for mid in missing))
        if total_users < 1 or total_users > MODULE_LIMITS["maxAccounts"]:
            raise ResidentError(f"常驻账号池必须是 1–{MODULE_LIMITS['maxAccounts']} 个账号（当前 {total_users}）")
        if total_concurrency > MODULE_LIMITS["maxConcurrencyTotal"]:
            raise ResidentError(f"各模块并发数合计不能超过 {MODULE_LIMITS['maxConcurrencyTotal']}（当前 {total_concurrency}）")
        return normalized, source, daily_run_id

    def _start_modules(self, payload: dict[str, Any], state: dict[str, Any]) -> dict[str, Any]:
        runtime = self.simulations.runtime
        modules_cfg, source, daily_run_id = self._resolve_modules_config(payload, state, runtime)
        raw_seed = payload.get("seed")
        if raw_seed is None or raw_seed == "":
            seed = secrets.randbelow(2_147_483_647)
        elif isinstance(raw_seed, bool) or not isinstance(raw_seed, int) or raw_seed < 0 or raw_seed > 2_147_483_647:
            raise ResidentError("seed 必须是 0–2147483647 的整数")
        else:
            seed = raw_seed
        rng = random.Random(seed)
        unique_user_ids: list[str] = []
        memberships: dict[str, list[dict[str, str]]] = {}
        for module in modules_cfg:
            entry = {"moduleId": module["moduleId"], "moduleName": module["moduleName"]}
            for uid in module["userIds"]:
                if uid not in memberships:
                    unique_user_ids.append(uid)
                    memberships[uid] = []
                if entry not in memberships[uid]:
                    memberships[uid].append(entry)
        layer_by_uid = random_profile_layers(unique_user_ids, rng)
        macro_by_id = runtime.macro_by_id
        pool_size = len(unique_user_ids)
        total_concurrency = sum(int(module["concurrency"]) for module in modules_cfg)
        original_max = int(self.runner.max_browsers)
        target_max = max(original_max, pool_size)
        raised = target_max > original_max
        resident_id = "res-" + uuid.uuid4().hex[:12]
        title_raw = payload.get("title")
        title = title_raw.strip()[:60] if isinstance(title_raw, str) and title_raw.strip() else "常驻活跃"
        selected: list[dict[str, Any]] = []
        accounts_payload: list[dict[str, Any]] = []
        created_runs: list[str] = []
        module_by_user: dict[str, dict[str, Any]] = {}
        union_ids: list[str] = []
        for module in modules_cfg:
            for macro_id in module["macroIds"]:
                if macro_id not in union_ids:
                    union_ids.append(macro_id)
        for uid in unique_user_ids:
            modules_for_user = memberships[uid]
            primary = modules_for_user[0]
            account = self.runner._require_account(uid)
            run_id = "run-" + uuid.uuid4().hex[:16]
            self.store.create_run(run_id, uid, account.role, "[常驻活跃] " + title)
            created_runs.append(run_id)
            selected.append({
                "account": account, "userId": uid, "layer": layer_by_uid[uid],
                "moduleId": primary["moduleId"], "moduleName": primary["moduleName"], "modules": modules_for_user,
            })
            module_by_user[uid] = {
                "moduleId": primary["moduleId"], "moduleName": primary["moduleName"], "modules": modules_for_user,
            }
            accounts_payload.append({
                "userId": uid, "role": account.role, "layer": layer_by_uid[uid], "runId": run_id,
                "moduleId": primary["moduleId"], "moduleName": primary["moduleName"],
            })
        config = {
            "moduleMode": True, "modules": modules_cfg, "accountModules": module_by_user,
            "macroIds": union_ids, "macroCount": len(union_ids),
            "accountSource": source, "dailyRunId": daily_run_id,
            "poolSize": pool_size, "onlineAccounts": pool_size, "concurrencyTotal": total_concurrency,
            "seed": seed, "profileSource": "random-at-start", "schedulingMode": "batch", "batchSize": total_concurrency,
            "intervalRangeMs": [self.batch_interval_range_ms[0], self.batch_interval_range_ms[1]],
            "initialOffsetMaxMs": self.initial_offset_max_ms, "reentryOffsetMaxMs": self.reentry_offset_max_ms,
            "originalMaxBrowsers": original_max, "raisedMaxBrowsers": raised,
        }
        applied = False
        try:
            if raised:
                self._set_max_browsers_value(target_max)
                applied = True
            self.store.create_resident_run(resident_id, title=title, config=config, accounts=accounts_payload)
        except Exception:
            if applied:
                try:
                    self._set_max_browsers_value(original_max)
                except Exception:
                    LOGGER.exception("failed to restore max browsers after resident module start failure")
            for run_id in created_runs:
                try:
                    self.store.finish_run(run_id, "failed", error="常驻启动失败")
                except Exception:
                    LOGGER.exception("failed to close backing run %s after resident start failure", run_id)
            raise
        flat_macros = [macro_by_id[mid] for mid in union_ids if mid in macro_by_id]
        control = _ResidentControl(
            resident_id, original_max_browsers=original_max, pool_size=pool_size, raised_max_browsers=raised,
            macros=flat_macros, module_mode=True, modules=modules_cfg, module_by_user=module_by_user,
            module_semaphores={module["moduleId"]: threading.BoundedSemaphore(int(module["concurrency"])) for module in modules_cfg},
            login_gate=self.login_gate,
        )
        control.module_macros = {module["moduleId"]: [macro_by_id[mid] for mid in module["macroIds"]] for module in modules_cfg}
        control.last_macros = {uid: None for uid in unique_user_ids}
        self._controls[resident_id] = control
        coordinator = threading.Thread(target=self._coordinate, args=(resident_id, control, selected), name="resident-" + resident_id, daemon=True)
        control.coordinator = coordinator
        with self.runner._state_lock:
            self.runner._threads.add(coordinator)
        coordinator.start()
        return self.snapshot(resident_id)


    def start(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ResidentError("请求体必须是 JSON 对象")
        with self._lock:
            if self.store.active_resident_run() is not None:
                raise ResidentError("已有常驻活跃在运行，请先停止后再启动")
            if self.store.has_active_simulation():
                raise ResidentError("有运行中的一次性模拟或隔离写入实验，请先停止后再启动常驻活跃")
            state = self.simulations._profile_state()
            if "modules" in payload:
                return self._start_modules(payload, state)
            macros = self._validated_macros(payload)
            raw_seed = payload.get("seed")
            if raw_seed is None or raw_seed == "":
                seed = secrets.randbelow(2_147_483_647)
            elif isinstance(raw_seed, bool) or not isinstance(raw_seed, int) or raw_seed < 0 or raw_seed > 2_147_483_647:
                raise ResidentError("seed 必须是 0–2147483647 的整数")
            else:
                seed = raw_seed
            rng = random.Random(seed)
            selected, source, daily_run_id = self._select_accounts(payload, state, rng)
            pool_size = len(selected)
            original_max = int(self.runner.max_browsers)
            raised = pool_size > original_max
            resident_id = "res-" + uuid.uuid4().hex[:12]
            title_raw = payload.get("title")
            title = title_raw.strip()[:60] if isinstance(title_raw, str) and title_raw.strip() else "常驻活跃"
            created_runs: list[str] = []
            accounts_payload: list[dict[str, Any]] = []
            for item in selected:
                run_id = "run-" + uuid.uuid4().hex[:16]
                self.store.create_run(run_id, item["userId"], item["account"].role, "[常驻活跃] " + title)
                created_runs.append(run_id)
                accounts_payload.append({"userId": item["userId"], "role": item["account"].role, "layer": item["layer"], "runId": run_id})
            config = {
                "macroIds": [macro["id"] for macro in macros], "macroCount": len(macros),
                "accountSource": source, "dailyRunId": daily_run_id, "poolSize": pool_size, "seed": seed,
                "intervalRangeMs": [self.interval_range_ms[0], self.interval_range_ms[1]],
                "initialOffsetMaxMs": self.initial_offset_max_ms,
                "originalMaxBrowsers": original_max, "raisedMaxBrowsers": raised,
            }
            applied = False
            try:
                if raised:
                    self._set_max_browsers_value(pool_size)
                    applied = True
                self.store.create_resident_run(resident_id, title=title, config=config, accounts=accounts_payload)
            except Exception:
                if applied:
                    try:
                        self._set_max_browsers_value(original_max)
                    except Exception:
                        LOGGER.exception("failed to restore max browsers after resident start failure")
                for run_id in created_runs:
                    try:
                        self.store.finish_run(run_id, "failed", error="常驻启动失败")
                    except Exception:
                        LOGGER.exception("failed to close backing run %s after resident start failure", run_id)
                raise
            control = _ResidentControl(resident_id, original_max_browsers=original_max, pool_size=pool_size, raised_max_browsers=raised, macros=macros)
            self._controls[resident_id] = control
            coordinator = threading.Thread(target=self._coordinate, args=(resident_id, control, selected), name="resident-" + resident_id, daemon=True)
            control.coordinator = coordinator
            with self.runner._state_lock:
                self.runner._threads.add(coordinator)
            coordinator.start()
            return self.snapshot(resident_id)

    # -- control --------------------------------------------------------------
    def _require_control(self, resident_id: str) -> tuple[dict[str, Any], _ResidentControl | None]:
        raw = self.store.get_resident_run(resident_id)
        if raw is None:
            raise LookupError("常驻活跃任务不存在：" + resident_id)
        with self._lock:
            return raw, self._controls.get(resident_id)

    def pause(self, resident_id: str) -> dict[str, Any]:
        raw, control = self._require_control(resident_id)
        status = raw["run"]["status"]
        if status == "paused":
            return self.snapshot(resident_id)
        if status != "running" or control is None:
            raise ResidentError("该常驻任务当前不可暂停")
        control.run_event.clear()
        self.store.update_resident_run(resident_id, status="paused")
        return self.snapshot(resident_id)

    def resume(self, resident_id: str) -> dict[str, Any]:
        raw, control = self._require_control(resident_id)
        status = raw["run"]["status"]
        if status == "running":
            return self.snapshot(resident_id)
        if status != "paused" or control is None:
            raise ResidentError("该常驻任务当前不可继续")
        self.store.update_resident_run(resident_id, status="running")
        control.run_event.set()
        return self.snapshot(resident_id)

    def resume_account(self, resident_id: str, user_id: str) -> dict[str, Any]:
        raw, control = self._require_control(resident_id)
        run_status = raw["run"]["status"]
        if run_status not in ACTIVE_STATUSES or control is None:
            raise ResidentError("常驻已停止，不能恢复账号")
        row = next((item for item in raw["accounts"] if item["user_id"] == user_id), None)
        if row is None:
            raise ResidentError("账号不在当前常驻账号池中")
        if control.module_mode:
            if run_status == "paused":
                raise ResidentError("常驻已暂停，请先继续任务后再恢复账号")
            if run_status != "running":
                raise ResidentError("该常驻任务当前不可恢复账号")
            if row["status"] in {"active", "starting"}:
                return self.snapshot(resident_id)
            assignment = control.module_by_user.get(user_id) or {}
            module_id = assignment.get("moduleId") or row.get("module_id")
            module_name = assignment.get("moduleName") or row.get("module_name")
            if not module_id or module_id not in control.module_semaphores:
                raise ResidentError("恢复账号失败：未找到其许可模块归属")
            with control.workers_lock:
                previous_worker = control.workers.get(user_id)
            if previous_worker is not None and previous_worker.is_alive() and previous_worker is not threading.current_thread():
                previous_worker.join(timeout=max(0.0, float(self.resume_join_timeout_s)))
            if previous_worker is not None and previous_worker.is_alive():
                # The old worker may still be closing its failed session; do not mutate state or lie with "starting".
                raise ResidentError("账号旧任务仍在收尾退出，请稍后重试恢复")
            with control.state_lock:
                control.login_attempts.pop(user_id, None)
                control.login_stage.pop(user_id, None)
            with control.condition:
                # A recovered account must log in again before the next batch can select it.
                control.unavailable_users.discard(user_id)
                control.ready_users.discard(user_id)
                control.condition.notify_all()
            self.store.update_resident_account(
                resident_id, user_id, status="starting", error=None, next_due_at=None, finished_at=None,
            )
            item = {
                "userId": user_id, "account": self.runner._require_account(user_id), "layer": row["layer"],
                "runId": row.get("run_id") or self._backing_run_for(resident_id, user_id),
                "moduleId": module_id, "moduleName": module_name,
            }
            if not self._spawn_worker(resident_id, control, item, control.macros):
                with control.condition:
                    control.ready_users.discard(user_id)
                    control.unavailable_users.add(user_id)
                    control.condition.notify_all()
                self._mark_needs_attention(resident_id, user_id, "账号旧任务仍在收尾退出，请稍后重试恢复", close_session=False)
                raise ResidentError("账号旧任务仍在收尾退出，请稍后重试恢复")
            return self.snapshot(resident_id)
        if row["status"] == "active":
            return self.snapshot(resident_id)
        interval_ms = random.uniform(self.interval_range_ms[0], self.interval_range_ms[1])
        due = time.time() + interval_ms / 1000.0
        self.store.update_resident_account(resident_id, user_id, status="active", error=None, next_due_at=_iso_at(due), finished_at=None)
        item = {"userId": user_id, "account": self.runner._require_account(user_id), "layer": row["layer"], "runId": row.get("run_id") or "", "runStatus": run_status}
        self._spawn_worker(resident_id, control, item, control.macros)
        return self.snapshot(resident_id)

    def stop(self, resident_id: str) -> dict[str, Any]:
        raw, control = self._require_control(resident_id)
        if raw["run"]["status"] in TERMINAL_STATUSES and control is None:
            return self.snapshot(resident_id)
        if control is not None:
            control.stop_event.set()
            control.run_event.set()
            # Closing idle/active sessions wakes in-flight worker calls and releases browser slots promptly.
            for account in raw["accounts"]:
                try:
                    self.runner.close_session(account["user_id"])
                except Exception:
                    LOGGER.exception("failed to close resident session for %s during stop", account.get("user_id"))
            control.done_event.wait(timeout=20)
        else:
            # no live coordinator (e.g. recovery edge): finalize directly
            ts = now_iso()
            self.store.update_resident_run(resident_id, status="stopped", finished_at=ts)
        return self.snapshot(resident_id)

    def close(self) -> None:
        for resident_id in list(self._controls.keys()):
            try:
                self.stop(resident_id)
            except Exception:
                LOGGER.exception("failed to stop resident run %s during shutdown", resident_id)

    # -- coordinator / account workers ---------------------------------------
    def _spawn_worker(self, resident_id: str, control: _ResidentControl, item: dict[str, Any], macros: list[dict[str, Any]]) -> bool:
        user_id = item["userId"]
        with control.workers_lock:
            existing = control.workers.get(user_id)
            if existing is not None and existing.is_alive():
                return False
            thread = threading.Thread(
                target=self._module_account_worker if control.module_mode else self._account_worker,
                args=(resident_id, control, item, macros), name=f"resident-{resident_id}-{user_id}", daemon=True,
            )
            control.workers[user_id] = thread
        with self.runner._state_lock:
            self.runner._threads.add(thread)
        thread.start()
        return True

    def _coordinate(self, resident_id: str, control: _ResidentControl, selected: list[dict[str, Any]]) -> None:
        if not control.module_mode:
            self._coordinate_legacy(resident_id, control, selected)
            return
        current_thread = threading.current_thread()
        final_status = "stopped"
        error_text: str | None = None
        try:
            for item in selected:
                item_with_run = {**item, "runId": self._backing_run_for(resident_id, item["userId"])}
                if not self._spawn_worker(resident_id, control, item_with_run, control.macros):
                    with control.condition:
                        control.unavailable_users.add(item["userId"])
                        control.ready_users.discard(item["userId"])
                        control.condition.notify_all()
            # A batch may only start after every account worker has finished its initial login attempt.
            with control.condition:
                while not control.stop_event.is_set():
                    if len(control.ready_users) + len(control.unavailable_users) >= len(selected):
                        break
                    control.condition.wait(0.2)
            if not control.stop_event.is_set():
                next_start = time.time() + random.uniform(0.0, float(max(0, self.initial_offset_max_ms))) / 1000.0
                self._set_next_due_for_accounts(resident_id, control, selected, next_start)
                while not control.stop_event.is_set():
                    while not control.stop_event.is_set():
                        if not control.run_event.is_set():
                            control.run_event.wait(0.2)
                            continue
                        remaining = next_start - time.time()
                        if remaining <= 0:
                            break
                        if control.stop_event.wait(min(remaining, 0.2)):
                            break
                    if control.stop_event.is_set():
                        break
                    remaining_uncovered = self._uncovered_users(control, selected)
                    if not remaining_uncovered:
                        final_status = "completed"
                        break
                    with control.condition:
                        ready_uncovered = [uid for uid in remaining_uncovered if uid in control.ready_users and uid not in control.unavailable_users]
                    if not ready_uncovered:
                        with control.condition:
                            control.condition.wait(0.2)
                        continue
                    plan = self._plan_batch_tasks(control)
                    if not plan:
                        with control.condition:
                            control.condition.wait(0.2)
                        continue
                    control.batch_seq += 1
                    seq = control.batch_seq
                    batch_started = time.time()
                    interval_ms = random.uniform(float(self.batch_interval_range_ms[0]), float(self.batch_interval_range_ms[1]))
                    next_start = batch_started + interval_ms / 1000.0
                    self._set_next_due_for_accounts(resident_id, control, selected, next_start)
                    with control.condition:
                        for uid, tasks in plan.items():
                            control.assignments[uid] = (seq, tasks)
                        control.condition.notify_all()
                    with control.condition:
                        while not control.stop_event.is_set():
                            pending = [uid for uid in plan if control.finished_marks.get(uid) != seq and uid not in control.unavailable_users]
                            if not pending:
                                break
                            control.condition.wait(0.2)
                    if control.stop_event.is_set():
                        break
                    with control.condition:
                        control.covered_users.update(plan.keys())
                    if not self._uncovered_users(control, selected):
                        final_status = "completed"
                        break
        except Exception:
            LOGGER.exception("resident coordinator failed for %s", resident_id)
            final_status = "failed"
            error_text = "常驻调度器异常停止"
        finally:
            control.stop_event.set()
            control.run_event.set()
            with control.condition:
                control.condition.notify_all()
            deadline = time.time() + 15.0
            while time.time() < deadline:
                with control.workers_lock:
                    alive = [thread for thread in control.workers.values() if thread.is_alive()]
                if not alive:
                    break
                for thread in alive:
                    thread.join(timeout=0.2)
            for item in selected:
                try:
                    self.runner.close_session(item["userId"])
                except Exception:
                    LOGGER.exception("failed to close resident session %s", item["userId"])
            ts = now_iso()
            try:
                raw = self.store.get_resident_run(resident_id)
                if raw is not None:
                    for account in raw["accounts"]:
                        uid = account["user_id"]
                        try:
                            if final_status == "completed" and account.get("status") == "needs_attention":
                                self.store.update_resident_account(resident_id, uid, next_due_at=None, finished_at=ts)
                            else:
                                self.store.update_resident_account(resident_id, uid, status="stopped", next_due_at=None, finished_at=ts)
                        except Exception:
                            LOGGER.exception("failed to finalize resident account %s", uid)
                        backing = account.get("run_id")
                        if backing:
                            try:
                                self.store.finish_run(backing, "stopped")
                            except Exception:
                                LOGGER.exception("failed to finish resident backing run %s", backing)
                if final_status == "failed":
                    self.store.update_resident_run(resident_id, status="failed", finished_at=ts, error=error_text or "常驻调度器异常停止")
                elif final_status == "completed":
                    self.store.update_resident_run(resident_id, status="completed", finished_at=ts)
                else:
                    self.store.update_resident_run(resident_id, status="stopped", finished_at=ts)
            except Exception:
                LOGGER.exception("failed to finalize resident run %s", resident_id)
            if control.raised_max_browsers:
                try:
                    self._set_max_browsers_value(control.original_max_browsers)
                except Exception:
                    LOGGER.exception("failed to restore max browsers after resident stop")
            with self._lock:
                self._controls.pop(resident_id, None)
            control.done_event.set()
            with self.runner._state_lock:
                self.runner._threads.discard(current_thread)

    @staticmethod
    def _uncovered_users(control: _ResidentControl, selected: list[dict[str, Any]]) -> list[str]:
        """Only accounts that actually took part in a finished batch count as covered."""
        with control.condition:
            done = set(control.covered_users)
        return [item["userId"] for item in selected if item["userId"] not in done]

    def _set_next_due_for_accounts(self, resident_id: str, control: _ResidentControl, selected: list[dict[str, Any]], next_start: float) -> None:
        with control.condition:
            control.next_batch_start = next_start
            unavailable = set(control.unavailable_users)
        due = _iso_at(next_start)
        for item in selected:
            uid = item["userId"]
            if uid in unavailable:
                continue
            try:
                self.store.update_resident_account(resident_id, uid, next_due_at=due)
            except Exception:
                LOGGER.exception("failed to update next batch due time for %s", uid)

    def _plan_batch_tasks(self, control: _ResidentControl) -> dict[str, list[dict[str, Any]]]:
        """Pick up to each module's concurrency N accounts by per-module rotation for one batch."""
        with control.condition:
            unavailable = set(control.unavailable_users)
            ready = set(control.ready_users)
            last_macros = dict(control.last_macros)
        plan: dict[str, list[dict[str, Any]]] = {}
        module_macros = getattr(control, "module_macros", {})
        for module in control.modules:
            mid = str(module.get("moduleId") or "")
            members = [str(uid) for uid in (module.get("userIds") or [])]
            macros = module_macros.get(mid) or []
            concurrency = int(module.get("concurrency") or 0)
            if not mid or not members or not macros or concurrency < 1:
                continue
            cursor = int(control.module_cursor.get(mid, 0)) % len(members)
            scanned = 0
            picked: list[str] = []
            while len(picked) < concurrency and scanned < len(members):
                uid = members[(cursor + scanned) % len(members)]
                scanned += 1
                if uid in picked or uid in unavailable or uid not in ready:
                    continue
                picked.append(uid)
            control.module_cursor[mid] = (cursor + scanned) % len(members)
            for uid in picked:
                macro = self._choose_macro(macros, last_macros.get(uid))
                last_macros[uid] = macro["id"]
                plan.setdefault(uid, []).append({"moduleId": mid, "moduleName": str(module.get("moduleName") or ""), "macro": dict(macro)})
        return plan

    def _coordinate_legacy(self, resident_id: str, control: _ResidentControl, selected: list[dict[str, Any]]) -> None:
        """Compatibility coordinator for legacy resident payloads without modules."""
        current_thread = threading.current_thread()
        try:
            for item in selected:
                item_with_run = {**item, "runId": self._backing_run_for(resident_id, item["userId"])}
                self._spawn_worker(resident_id, control, item_with_run, control.macros)
            while not control.stop_event.wait(0.5):
                pass
        except Exception:
            LOGGER.exception("resident coordinator failed for %s", resident_id)
            try:
                self.store.update_resident_run(resident_id, status="failed", finished_at=now_iso(), error="常驻调度器异常停止")
            except Exception:
                LOGGER.exception("failed to mark resident failed")
        finally:
            control.stop_event.set()
            control.run_event.set()
            deadline = time.time() + 15.0
            while time.time() < deadline:
                with control.workers_lock:
                    alive = [thread for thread in control.workers.values() if thread.is_alive()]
                if not alive:
                    break
                for thread in alive:
                    thread.join(timeout=0.2)
            for item in selected:
                try:
                    self.runner.close_session(item["userId"])
                except Exception:
                    LOGGER.exception("failed to close resident session %s", item["userId"])
            ts = now_iso()
            try:
                raw = self.store.get_resident_run(resident_id)
                if raw is not None:
                    for account in raw["accounts"]:
                        uid = account["user_id"]
                        try:
                            self.store.update_resident_account(resident_id, uid, status="stopped", next_due_at=None, finished_at=ts)
                        except Exception:
                            LOGGER.exception("failed to finalize resident account %s", uid)
                        backing = account.get("run_id")
                        if backing:
                            try:
                                self.store.finish_run(backing, "stopped")
                            except Exception:
                                LOGGER.exception("failed to finish resident backing run %s", backing)
                self.store.update_resident_run(resident_id, status="stopped", finished_at=ts)
            except Exception:
                LOGGER.exception("failed to finalize resident run %s", resident_id)
            if control.raised_max_browsers:
                try:
                    self._set_max_browsers_value(control.original_max_browsers)
                except Exception:
                    LOGGER.exception("failed to restore max browsers after resident stop")
            with self._lock:
                self._controls.pop(resident_id, None)
            control.done_event.set()
            with self.runner._state_lock:
                self.runner._threads.discard(current_thread)

    def _backing_run_for(self, resident_id: str, user_id: str) -> str:
        raw = self.store.get_resident_run(resident_id)
        if raw:
            for account in raw["accounts"]:
                if account["user_id"] == user_id and account.get("run_id"):
                    return str(account["run_id"])
        return ""

    def _next_step_index(self, run_id: str) -> int:
        try:
            steps = self.store.list_steps(run_id)
            return max((int(step.get("stepIndex") or 0) for step in steps), default=-1) + 1
        except Exception:
            return 0

    def _login(self, run_id: str, account: Any, session_id: str, step_index: int, resident_id: str) -> dict[str, Any]:
        result = self.runner._run_logged_step(
            run_id, account, session_id, step_index, "登录目标系统", self.runner._login_code(account),
            is_login=True, meta={"source": "resident_login", "residentRunId": resident_id},
        )
        if result.get("ok") is True:
            with self.runner._state_lock:
                self.runner._authenticated.add(session_id)
        return result

    def _mark_needs_attention(self, resident_id: str, user_id: str, error: str, *, close_session: bool = True) -> None:
        message = str(error or "需要人工处理")[:500]
        try:
            self.store.update_resident_account(resident_id, user_id, status="needs_attention", error=message, next_due_at=None)
        except Exception:
            LOGGER.exception("failed to mark resident account %s needs_attention", user_id)
        if close_session:
            try:
                self.runner.close_session(user_id)
            except Exception:
                LOGGER.exception("failed to close session for resident account %s", user_id)

    def _execute_activity(self, resident_id: str, control: _ResidentControl, account: Any, user_id: str, layer: str,
                          run_id: str, session_id: str, macro: dict[str, Any], step_cursor: int) -> dict[str, Any]:
        steps_used = 0
        auto_login_attempted = False
        info: dict[str, Any] = {}

        def run_step(title: str, code: str, *, is_login: bool = False) -> dict[str, Any]:
            nonlocal steps_used
            meta = {"source": "resident", "residentRunId": resident_id, "macroId": macro["id"], "macroTitle": macro["title"], "userLayer": layer}
            if is_login:
                meta = {"source": "resident_login", "residentRunId": resident_id}
            result = self.runner._run_logged_step(run_id, account, session_id, step_cursor + steps_used, title, code, is_login=is_login, meta=meta)
            steps_used += 1
            if is_login and result.get("ok") is True:
                with self.runner._state_lock:
                    self.runner._authenticated.add(session_id)
            return result

        while True:
            if not control.run_event.is_set() and not control.stop_event.is_set():
                # pause can be called while a step is in-flight; finish current step and let the worker wait next round.
                pass
            current_session = session_id
            if self.runner._needs_login(account, current_session) and not auto_login_attempted:
                auto_login_attempted = True
                login_result = run_step("登录目标系统", self.runner._login_code(account), is_login=True)
                if login_result.get("ok") is not True:
                    return {"ok": False, "error": str(login_result.get("error") or "登录失败")[:500], "durationMs": int(login_result.get("durationMs") or 0), "stepsUsed": steps_used, "needsAttention": True}
            result = run_step(macro["title"], str(macro.get("code") or ""))
            duration = int(result.get("durationMs") or 0)
            if result.get("ok") is True:
                return {"ok": True, "error": None, "durationMs": duration, "stepsUsed": steps_used, "needsAttention": False}
            error = str(result.get("error") or "常驻活动执行失败")[:500]
            if MANUAL_CHALLENGE_RE.search(error):
                return {"ok": False, "error": error, "durationMs": duration, "stepsUsed": steps_used, "needsAttention": True}
            if _looks_like_login_error(error):
                if not auto_login_attempted:
                    auto_login_attempted = True
                    login_result = run_step("登录目标系统", self.runner._login_code(account), is_login=True)
                    if login_result.get("ok") is not True:
                        return {"ok": False, "error": str(login_result.get("error") or "登录失败")[:500], "durationMs": int(login_result.get("durationMs") or 0), "stepsUsed": steps_used, "needsAttention": True}
                    continue
                return {"ok": False, "error": error, "durationMs": duration, "stepsUsed": steps_used, "needsAttention": True}
            return {"ok": False, "error": error, "durationMs": duration, "stepsUsed": steps_used, "needsAttention": False}

    def _account_worker(self, resident_id: str, control: _ResidentControl, item: dict[str, Any], macros: list[dict[str, Any]]) -> None:
        user_id = str(item["userId"])
        account = item["account"]
        layer = str(item.get("layer") or "")
        run_id = str(item.get("runId") or self._backing_run_for(resident_id, user_id))
        current_thread = threading.current_thread()
        try:
            with self.runner._user_lock(user_id):
                if control.stop_event.is_set():
                    return
                raw = self.store.get_resident_run(resident_id)
                if raw is None:
                    return
                row = next((a for a in raw["accounts"] if a["user_id"] == user_id), None)
                if row is None:
                    return
                try:
                    self.store.mark_run_running(run_id)
                except Exception:
                    LOGGER.exception("failed to mark resident backing run running %s", run_id)
                try:
                    session = self.runner.open_session(user_id)
                except Exception as error:
                    self._mark_needs_attention(resident_id, user_id, str(error), close_session=False)
                    return
                session_id = str(session["sessionId"])
                if self.runner._needs_login(account, session_id):
                    login_result = self._login(run_id, account, session_id, self._next_step_index(run_id), resident_id)
                    if login_result.get("ok") is not True:
                        self._mark_needs_attention(resident_id, user_id, str(login_result.get("error") or "登录失败"), close_session=True)
                        return
                due_ts = _parse_iso(row.get("next_due_at"))
                if due_ts is None:
                    due_ts = time.time() + random.uniform(0, self.initial_offset_max_ms / 1000.0)
                self.store.update_resident_account(resident_id, user_id, status="active", error=None, next_due_at=_iso_at(due_ts))
                last_macro_id = row.get("last_macro_id")
                while not control.stop_event.is_set():
                    # wait while global paused
                    while not control.stop_event.is_set() and not control.run_event.is_set():
                        control.run_event.wait(0.2)
                    if control.stop_event.is_set():
                        break
                    # wait until due, respecting pause and stop
                    while not control.stop_event.is_set():
                        if not control.run_event.is_set():
                            control.run_event.wait(0.2)
                            continue
                        remaining = due_ts - time.time()
                        if remaining <= 0:
                            break
                        control.run_event.wait(min(remaining, self.poll_seconds))
                    if control.stop_event.is_set():
                        break
                    if not control.run_event.is_set():
                        continue
                    raw_now = self.store.get_resident_run(resident_id)
                    if raw_now is None or raw_now["run"]["status"] in TERMINAL_STATUSES:
                        break
                    # if session was closed unexpectedly, reopen and login once
                    if self.runner.session_for(user_id) is None:
                        try:
                            session = self.runner.open_session(user_id)
                            session_id = str(session["sessionId"])
                        except Exception as error:
                            self._mark_needs_attention(resident_id, user_id, str(error), close_session=False)
                            return
                        if self.runner._needs_login(account, session_id):
                            login_result = self._login(run_id, account, session_id, self._next_step_index(run_id), resident_id)
                            if login_result.get("ok") is not True:
                                self._mark_needs_attention(resident_id, user_id, str(login_result.get("error") or "登录失败"), close_session=True)
                                return
                    if not macros:
                        break
                    macro = self._choose_macro(macros, last_macro_id)
                    scheduled_at = _iso_at(due_ts)
                    started_at = now_iso()
                    activity_id = self.store.start_resident_activity(
                        resident_id, user_id=user_id, run_id=run_id, macro_id=macro["id"], title=macro["title"],
                        scheduled_at=scheduled_at, started_at=started_at,
                    )
                    step_cursor = self._next_step_index(run_id)
                    outcome = self._execute_activity(resident_id, control, account, user_id, layer, run_id, session_id, macro, step_cursor)
                    finished_at = now_iso()
                    latest = self.store.get_resident_run(resident_id)
                    latest_row = next((a for a in (latest or {}).get("accounts", []) if a["user_id"] == user_id), row)
                    completed_count = int(latest_row.get("activities_completed") or 0)
                    failed_count = int(latest_row.get("activities_failed") or 0)
                    detail = {"residentRunId": resident_id, "macroId": macro["id"], "layer": layer}
                    if outcome["ok"]:
                        completed_count += 1
                        self.store.finish_resident_activity(activity_id, status="completed", finished_at=finished_at, duration_ms=int(outcome.get("durationMs") or 0), detail=detail)
                        last_macro_id = macro["id"]
                        due_ts = time.time() + random.uniform(self.interval_range_ms[0], self.interval_range_ms[1]) / 1000.0
                        self.store.update_resident_account(
                            resident_id, user_id, status="active", error=None, activities_completed=completed_count, activities_failed=failed_count,
                            last_activity_at=finished_at, last_macro_id=macro["id"], last_macro_title=macro["title"], last_result="completed",
                            next_due_at=_iso_at(due_ts),
                        )
                    else:
                        failed_count += 1
                        error = str(outcome.get("error") or "常驻活动执行失败")[:500]
                        detail["error"] = error
                        self.store.finish_resident_activity(activity_id, status="failed", finished_at=finished_at, duration_ms=int(outcome.get("durationMs") or 0), error=error, detail=detail)
                        self.store.update_resident_account(
                            resident_id, user_id, activities_completed=completed_count, activities_failed=failed_count,
                            last_activity_at=finished_at, last_macro_id=macro["id"], last_macro_title=macro["title"], last_result="failed",
                            error=error,
                        )
                        if outcome.get("needsAttention"):
                            self._mark_needs_attention(resident_id, user_id, error, close_session=True)
                            return
                        last_macro_id = macro["id"]
                        due_ts = time.time() + random.uniform(self.interval_range_ms[0], self.interval_range_ms[1]) / 1000.0
                        self.store.update_resident_account(resident_id, user_id, status="active", error=error, next_due_at=_iso_at(due_ts))
                    if control.stop_event.is_set():
                        break
        except Exception as error:
            LOGGER.exception("resident account worker crashed for %s", user_id)
            self._mark_needs_attention(resident_id, user_id, str(error), close_session=True)
        finally:
            with control.workers_lock:
                if control.workers.get(user_id) is current_thread:
                    control.workers.pop(user_id, None)
            with self.runner._state_lock:
                self.runner._threads.discard(current_thread)

    # -- snapshots / audit ----------------------------------------------------
    def _wait_module_backoff(self, control: _ResidentControl, seconds: float) -> str:
        deadline = time.monotonic() + max(0.0, seconds)
        while True:
            if control.stop_event.is_set():
                return "stop"
            if not control.run_event.is_set():
                control.run_event.wait(0.05)
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return "run"
            if control.stop_event.wait(min(0.05, remaining)):
                return "stop"

    def _module_login(self, resident_id: str, control: _ResidentControl, item: dict[str, Any]) -> dict[str, Any]:
        """Cold open+login under K=2 gate; one transient retry on a clean session after 2–5s outside the gate."""
        user_id = str(item["userId"])
        account = item["account"]
        run_id = str(item.get("runId") or self._backing_run_for(resident_id, user_id))
        attempts = 0
        while True:
            attempts += 1
            stage = "open_session"
            message = ""
            with control.login_gate:
                if control.stop_event.is_set():
                    return {"ok": False, "stopped": True, "sessionId": None, "attempts": attempts}
                try:
                    session = self.runner.open_session(user_id)
                    session_id = str(session["sessionId"])
                    if not self.runner._needs_login(account, session_id):
                        with control.state_lock:
                            control.login_attempts[user_id] = attempts
                            control.login_stage[user_id] = "ready"
                        return {"ok": True, "stopped": False, "sessionId": session_id, "attempts": attempts}
                    stage = "login"
                    with control.state_lock:
                        control.login_attempts[user_id] = attempts
                        control.login_stage[user_id] = stage
                    if control.stop_event.is_set():
                        return {"ok": False, "stopped": True, "sessionId": None, "attempts": attempts}
                    result = self.runner._run_logged_step(
                        run_id, account, session_id, self._next_step_index(run_id), "登录目标系统", self.runner._login_code(account),
                        is_login=True, meta={"source": "resident_login", "residentRunId": resident_id, "loginAttempt": attempts},
                    )
                    if result.get("ok") is True:
                        with self.runner._state_lock:
                            self.runner._authenticated.add(session_id)
                        with control.state_lock:
                            control.login_attempts[user_id] = attempts
                            control.login_stage[user_id] = "authenticated"
                        return {"ok": True, "stopped": False, "sessionId": session_id, "attempts": attempts}
                    message = str(result.get("error") or "登录失败")[:500]
                except Exception as error:
                    message = str(error)[:500]
            transient = is_transient_login_error(message)
            if not transient or attempts >= LOGIN_MAX_ATTEMPTS:
                full_error = f"登录失败（共尝试 {attempts} 次，最后阶段：{stage}）：{message}"[:500]
                with control.state_lock:
                    control.login_attempts[user_id] = attempts
                    control.login_stage[user_id] = stage
                self._mark_needs_attention(resident_id, user_id, full_error, close_session=True)
                return {"ok": False, "stopped": False, "sessionId": None, "attempts": attempts, "error": full_error}
            # Transient pre-submit failure: stay starting, close the dirty session, release gate, back off, then retry clean.
            with control.state_lock:
                control.login_attempts[user_id] = attempts
                control.login_stage[user_id] = "retry_backoff"
            try:
                self.runner.close_session(user_id)
            except Exception:
                LOGGER.exception("failed to close transient resident login session for %s", user_id)
            try:
                self.store.update_resident_account(resident_id, user_id, status="starting", error=None, next_due_at=None, finished_at=None)
            except Exception:
                LOGGER.exception("failed to mark resident account %s starting during retry", user_id)
            low_ms, high_ms = self.login_backoff_range_ms
            outcome = self._wait_module_backoff(control, random.uniform(float(low_ms), float(high_ms)) / 1000.0)
            if outcome == "stop":
                return {"ok": False, "stopped": True, "sessionId": None, "attempts": attempts}

    def _module_account_worker(self, resident_id: str, control: _ResidentControl, item: dict[str, Any], macros: list[dict[str, Any]]) -> None:
        """Keep one online session per account and execute tasks dispatched by the batch coordinator."""
        user_id = str(item["userId"])
        account = item["account"]
        layer = str(item.get("layer") or "")
        run_id = str(item.get("runId") or self._backing_run_for(resident_id, user_id))
        current_thread = threading.current_thread()
        try:
            with self.runner._user_lock(user_id):
                if control.stop_event.is_set():
                    return
                raw = self.store.get_resident_run(resident_id)
                if raw is None:
                    return
                row = next((a for a in raw["accounts"] if a["user_id"] == user_id), None)
                if row is None:
                    return
                try:
                    self.store.mark_run_running(run_id)
                except Exception:
                    LOGGER.exception("failed to mark resident backing run running %s", run_id)
                login_state = self._module_login(resident_id, control, item)
                if control.stop_event.is_set() or login_state.get("stopped"):
                    with control.condition:
                        control.condition.notify_all()
                    return
                if not login_state.get("ok"):
                    with control.condition:
                        control.ready_users.discard(user_id)
                        control.unavailable_users.add(user_id)
                        control.condition.notify_all()
                    return
                session_id = str(login_state["sessionId"])
                with control.condition:
                    next_batch = control.next_batch_start
                try:
                    self.store.update_resident_account(
                        resident_id, user_id, status="active", error=None,
                        next_due_at=_iso_at(next_batch) if next_batch is not None else None,
                        finished_at=None,
                    )
                except Exception:
                    LOGGER.exception("failed to mark resident account %s active after login", user_id)
                # Keep the logged-in BrowserContext session online but release its page renderer and REPL child while idle.
                try:
                    self.runner.park_session(user_id)
                except Exception:
                    LOGGER.exception("failed to park resident session %s after login", user_id)
                with control.condition:
                    control.unavailable_users.discard(user_id)
                    control.ready_users.add(user_id)
                    next_batch = control.next_batch_start
                    control.condition.notify_all()
                while not control.stop_event.is_set():
                    while not control.stop_event.is_set() and not control.run_event.is_set():
                        control.run_event.wait(0.2)
                    if control.stop_event.is_set():
                        break
                    with control.condition:
                        assignment = control.assignments.pop(user_id, None)
                        if assignment is None:
                            control.condition.wait(0.2)
                            continue
                    seq, tasks = assignment
                    aborted = False
                    failed_attention = False
                    checked_online = False
                    for task in tasks:
                        while not control.stop_event.is_set() and not control.run_event.is_set():
                            control.run_event.wait(0.2)
                        if control.stop_event.is_set():
                            aborted = True
                            break
                        existing = self.runner.session_for(user_id)
                        need_login = existing is None or self.runner._needs_login(account, str(existing.get("sessionId") or ""))
                        if need_login:
                            if existing is not None:
                                try:
                                    self.runner.close_session(user_id)
                                except Exception:
                                    LOGGER.exception("failed to close stale resident session for %s", user_id)
                            try:
                                self.store.update_resident_account(resident_id, user_id, status="starting", error=None, next_due_at=None)
                            except Exception:
                                LOGGER.exception("failed to mark resident account %s starting before relogin", user_id)
                            relogin = self._module_login(resident_id, control, item)
                            if control.stop_event.is_set() or relogin.get("stopped"):
                                aborted = True
                                break
                            if not relogin.get("ok"):
                                failed_attention = True
                                break
                            session_id = str(relogin["sessionId"])
                            with control.condition:
                                control.unavailable_users.discard(user_id)
                                control.ready_users.add(user_id)
                                next_batch = control.next_batch_start
                            try:
                                self.store.update_resident_account(
                                    resident_id, user_id, status="active", error=None,
                                    next_due_at=_iso_at(next_batch) if next_batch is not None else None,
                                )
                            except Exception:
                                LOGGER.exception("failed to mark resident account %s active after relogin", user_id)
                        elif not checked_online:
                            checked_online = True
                            if not self._ensure_resident_session_online(resident_id, control, account, user_id, run_id, session_id):
                                failed_attention = True
                                break
                        outcome = self._run_batch_task(resident_id, control, account, user_id, layer, run_id, session_id, task, seq)
                        if outcome.get("stopped") or control.stop_event.is_set():
                            aborted = True
                            break
                        if outcome.get("needsAttention"):
                            failed_attention = True
                            break
                    if not aborted and not failed_attention and not control.stop_event.is_set():
                        try:
                            self.runner.park_session(user_id)
                        except Exception:
                            LOGGER.exception("failed to park resident session %s after batch", user_id)
                    with control.condition:
                        control.finished_marks[user_id] = seq
                        if failed_attention:
                            control.ready_users.discard(user_id)
                            control.unavailable_users.add(user_id)
                        control.condition.notify_all()
                    if failed_attention:
                        return
                    if aborted:
                        break
        except Exception as error:
            LOGGER.exception("resident module account worker crashed for %s", user_id)
            if not control.stop_event.is_set():
                try:
                    self._mark_needs_attention(resident_id, user_id, str(error), close_session=True)
                except Exception:
                    LOGGER.exception("failed to mark crashed resident account %s needs_attention", user_id)
                with control.condition:
                    control.ready_users.discard(user_id)
                    control.unavailable_users.add(user_id)
                    control.condition.notify_all()
        finally:
            with control.workers_lock:
                if control.workers.get(user_id) is current_thread:
                    control.workers.pop(user_id, None)
            with self.runner._state_lock:
                self.runner._threads.discard(current_thread)

    def _ensure_resident_session_online(self, resident_id: str, control: _ResidentControl, account: Any, user_id: str, run_id: str, session_id: str) -> bool:
        """Resume an idle parked session on demand and log in again when the restored page lands on the login page."""
        login = self.runner.settings.login or {}
        marker = str(login.get("successPathExcludes") or "")
        try:
            probe = self.runner.worker.call("repl.eval", {"sessionId": session_id, "code": "await browser.url()"}, timeout=self.runner.settings.worker_timeout_seconds)
        except Exception as error:
            LOGGER.exception("failed to resume resident session %s", user_id)
            self._mark_needs_attention(resident_id, user_id, "会话恢复失败：" + str(error)[:300], close_session=True)
            return False
        if not isinstance(probe, dict) or probe.get("ok") is not True:
            detail = str((probe or {}).get("error") if isinstance(probe, dict) else "页面不可用")[:300]
            self._mark_needs_attention(resident_id, user_id, "会话恢复失败：" + detail, close_session=True)
            return False
        current_url = str(probe.get("value") or "")
        if not marker or marker not in current_url:
            return True
        # The parked page landed on the login page (server-side session expired): log in again on the same session.
        result = self._login(run_id, account, session_id, self._next_step_index(run_id), resident_id)
        if result.get("ok") is True:
            with self.runner._state_lock:
                self.runner._authenticated.add(session_id)
            return True
        self._mark_needs_attention(resident_id, user_id, str(result.get("error") or "登录失效后重新登录失败"), close_session=True)
        return False

    def _run_batch_task(self, resident_id: str, control: _ResidentControl, account: Any, user_id: str, layer: str,
                        run_id: str, session_id: str, task: dict[str, Any], batch_seq: int) -> dict[str, Any]:
        """Execute one module slot from a batch under pause/stop and per-module concurrency control."""
        module_id = str(task["moduleId"])
        module_name = str(task.get("moduleName") or "")
        macro = task["macro"]
        semaphore = control.module_semaphores[module_id]
        acquired = False
        while not control.stop_event.is_set():
            if not control.run_event.is_set():
                control.run_event.wait(0.2)
                continue
            if semaphore.acquire(timeout=0.05):
                if not control.run_event.is_set():
                    semaphore.release()
                    continue
                acquired = True
                break
        if control.stop_event.is_set() or not acquired:
            if acquired:
                semaphore.release()
            return {"stopped": True}
        activity_id: int | None = None
        started_at = now_iso()
        result: dict[str, Any]
        with control.state_lock:
            control.executing.add(user_id)
            control.executing_modules[user_id] = module_id
        try:
            try:
                activity_id = self.store.start_resident_activity(
                    resident_id, user_id=user_id, run_id=run_id, macro_id=macro["id"], title=macro["title"],
                    scheduled_at=_iso_at(time.time()), started_at=started_at,
                    detail={"residentRunId": resident_id, "macroId": macro["id"], "layer": layer,
                            "moduleId": module_id, "moduleName": module_name, "batchSeq": batch_seq},
                )
                step_cursor = self._next_step_index(run_id)
                meta = {
                    "source": "resident", "residentRunId": resident_id, "macroId": macro["id"],
                    "macroTitle": macro["title"], "userLayer": layer, "moduleId": module_id,
                    "moduleName": module_name, "batchSeq": batch_seq,
                }
                try:
                    result = self.runner._run_logged_step(
                        run_id, account, str(session_id), step_cursor, macro["title"], str(macro.get("code") or ""), meta=meta,
                    )
                except Exception as error:
                    result = {"ok": False, "error": str(error)[:500], "durationMs": 0, "stepLogId": None}
            except Exception as error:
                LOGGER.exception("failed to run resident batch activity for %s", user_id)
                result = {"ok": False, "error": str(error)[:500], "durationMs": 0}
        finally:
            with control.state_lock:
                control.executing.discard(user_id)
                control.executing_modules.pop(user_id, None)
            semaphore.release()
        finished_at = now_iso()
        duration = int(result.get("durationMs") or 0)
        latest = self.store.get_resident_run(resident_id)
        latest_row = next((a for a in (latest or {}).get("accounts", []) if a["user_id"] == user_id), {})
        completed_count = int(latest_row.get("activities_completed") or 0)
        failed_count = int(latest_row.get("activities_failed") or 0)
        detail = {"residentRunId": resident_id, "macroId": macro["id"], "layer": layer, "moduleId": module_id,
                  "moduleName": module_name, "batchSeq": batch_seq}
        with control.condition:
            control.last_macros[user_id] = macro["id"]
        if result.get("ok") is True:
            completed_count += 1
            if activity_id is not None:
                self.store.finish_resident_activity(activity_id, status="completed", finished_at=finished_at, duration_ms=duration, detail=detail)
            self.store.update_resident_account(
                resident_id, user_id, status="active", error=None,
                activities_completed=completed_count, activities_failed=failed_count,
                last_activity_at=finished_at, last_macro_id=macro["id"], last_macro_title=macro["title"],
                last_result="completed",
            )
            return {"ok": True, "needsAttention": False}
        failed_count += 1
        error = str(result.get("error") or "常驻活动执行失败")[:500]
        detail["error"] = error
        if activity_id is not None:
            self.store.finish_resident_activity(activity_id, status="failed", finished_at=finished_at, duration_ms=duration, error=error, detail=detail)
        self.store.update_resident_account(
            resident_id, user_id, activities_completed=completed_count, activities_failed=failed_count,
            last_activity_at=finished_at, last_macro_id=macro["id"], last_macro_title=macro["title"],
            last_result="failed", error=error,
        )
        if MANUAL_CHALLENGE_RE.search(error) or _looks_like_login_error(error):
            self._mark_needs_attention(resident_id, user_id, error, close_session=True)
            return {"ok": False, "needsAttention": True}
        self.store.update_resident_account(resident_id, user_id, status="active", error=error)
        return {"ok": False, "needsAttention": False}

    def snapshot(self, resident_id: str) -> dict[str, Any]:
        raw = self.store.get_resident_run(resident_id)
        if raw is None:
            raise LookupError("常驻活跃任务不存在：" + resident_id)
        run = raw["run"]
        try:
            config = json.loads(run.get("config_json") or "{}")
        except Exception:
            config = {}
        module_mode = bool(config.get("moduleMode", False))
        config_modules = config.get("modules") if isinstance(config.get("modules"), list) else []
        module_by_user = _module_assignments_by_user(config_modules, config.get("accountModules"))
        control = self._controls.get(resident_id)
        executing_now: set[str] = set()
        executing_modules: dict[str, str] = {}
        login_attempts: dict[str, int] = {}
        if control is not None:
            with control.state_lock:
                executing_now = set(control.executing)
                executing_modules = dict(control.executing_modules)
                login_attempts = dict(control.login_attempts)
        display_cache: dict[str, dict[str, Any]] = {}
        accounts: list[dict[str, Any]] = []
        for row in raw["accounts"]:
            uid = row["user_id"]
            info = display_cache.setdefault(uid, self._account_display(uid))
            assignments = module_by_user.get(uid, [])
            online = self.runner.session_for(uid) is not None
            item = {
                "userId": uid,
                "displayName": info["displayName"],
                "role": row.get("role") or info["role"],
                "layer": row.get("layer") or "",
                "status": row.get("status") or "starting",
                "error": row.get("error"),
                "nextDueAt": row.get("next_due_at"),
                "lastActivityAt": row.get("last_activity_at"),
                "lastMacroId": row.get("last_macro_id"),
                "lastMacroTitle": row.get("last_macro_title"),
                "lastResult": row.get("last_result"),
                "activitiesCompleted": int(row.get("activities_completed") or 0),
                "activitiesFailed": int(row.get("activities_failed") or 0),
                "startedAt": row.get("started_at"),
                "finishedAt": row.get("finished_at"),
                "sessionOnline": online,
            }
            if module_mode:
                primary = assignments[0] if assignments else {}
                item["moduleId"] = row.get("module_id") or primary.get("moduleId")
                item["moduleName"] = row.get("module_name") or primary.get("moduleName")
                item["modules"] = assignments
                item["moduleIds"] = [entry.get("moduleId") for entry in assignments]
                item["moduleNames"] = [entry.get("moduleName") for entry in assignments]
                item["executing"] = uid in executing_now
                if uid in login_attempts:
                    item["loginAttempts"] = int(login_attempts[uid])
            accounts.append(item)
        activities: list[dict[str, Any]] = []
        for act in raw["activities"][:40]:
            uid = act["user_id"]
            info = display_cache.setdefault(uid, self._account_display(uid))
            activity_item = {
                "id": act["id"], "userId": uid, "displayName": info["displayName"], "macroId": act["macro_id"],
                "title": act["title"], "status": act["status"], "scheduledAt": act.get("scheduled_at"),
                "startedAt": act.get("started_at"), "finishedAt": act.get("finished_at"),
                "durationMs": act.get("duration_ms"), "error": act.get("error"),
            }
            if module_mode:
                try:
                    activity_detail = json.loads(act.get("detail_json") or "{}")
                except Exception:
                    activity_detail = {}
                assignments = module_by_user.get(uid, [])
                primary = assignments[0] if assignments else {}
                activity_item["moduleId"] = activity_detail.get("moduleId") or primary.get("moduleId")
                activity_item["moduleName"] = (
                    activity_detail.get("moduleName") if activity_detail.get("moduleId") else primary.get("moduleName")
                )
            activities.append(activity_item)
        active_count = sum(1 for item in accounts if item["status"] in {"active", "running"})
        needs_count = sum(1 for item in accounts if item["status"] == "needs_attention")
        completed = sum(item["activitiesCompleted"] for item in accounts)
        failed = sum(item["activitiesFailed"] for item in accounts)
        started_at = run.get("started_at") or run.get("created_at")
        finished_at = run.get("finished_at")
        start_ts = _parse_iso(started_at)
        end_ts = _parse_iso(finished_at) if finished_at else time.time()
        elapsed_ms = max(0, int(((end_ts or 0) - start_ts) * 1000)) if start_ts and end_ts else 0
        pool_size = int(config.get("poolSize") or len(accounts))
        modules_summary: list[dict[str, Any]] = []
        online_accounts = sum(1 for item in accounts if item["sessionOnline"])
        if module_mode:
            for module in config_modules:
                if not isinstance(module, dict):
                    continue
                uids = [str(uid) for uid in module.get("userIds", [])]
                online = sum(1 for uid in uids if self.runner.session_for(uid) is not None)
                executing = sum(1 for uid in uids if executing_modules.get(uid) == module.get("moduleId"))
                modules_summary.append({
                    "moduleId": module.get("moduleId"), "moduleName": module.get("moduleName"),
                    "concurrency": int(module.get("concurrency") or 0), "online": online, "executing": executing,
                    "waiting": max(0, online - executing),
                })
        run_view: dict[str, Any] = {
            "id": run["id"], "title": run.get("title") or "常驻活跃", "status": run.get("status"),
            "createdAt": run.get("created_at"), "startedAt": run.get("started_at"), "finishedAt": finished_at,
            "error": run.get("error"), "taskType": "resident", "poolSize": pool_size,
            "accountSource": config.get("accountSource"), "dailyRunId": config.get("dailyRunId"),
            "macroCount": int(config.get("macroCount") or len(config.get("macroIds") or [])),
            "intervalRangeMs": config.get("intervalRangeMs") or list(self.interval_range_ms),
            "initialOffsetMaxMs": config.get("initialOffsetMaxMs", self.initial_offset_max_ms),
            "originalMaxBrowsers": config.get("originalMaxBrowsers", pool_size),
            "raisedMaxBrowsers": bool(config.get("raisedMaxBrowsers")),
            "currentMaxBrowsers": int(self.runner.max_browsers),
            "activeCount": active_count, "needsAttentionCount": needs_count,
            "totalActivities": completed + failed, "completedActivities": completed, "failedActivities": failed,
            "elapsedMs": elapsed_ms,
            "lastActivityAt": raw["activities"][0]["started_at"] if raw["activities"] else None,
        }
        if module_mode:
            run_view.update({
                "moduleMode": True, "modules": config_modules,
                "onlineAccounts": online_accounts, "concurrencyTotal": int(config.get("concurrencyTotal") or 0),
            })
        snapshot: dict[str, Any] = {"run": run_view, "accounts": accounts, "recentActivities": activities}
        if module_mode:
            snapshot["modules"] = modules_summary
            snapshot["config"] = config
        return snapshot

    def list(self, limit: int = 50) -> list[dict[str, Any]]:
        rows = self.store.list_resident_runs(limit)
        result: list[dict[str, Any]] = []
        for row in rows:
            try:
                config = json.loads(row.get("config_json") or "{}")
            except Exception:
                config = {}
            pool_size = int(config.get("poolSize") or 0)
            result.append({
                "taskType": "resident", "id": row["id"], "title": row.get("title") or "常驻活跃", "status": row.get("status"),
                "createdAt": row.get("created_at"), "startedAt": row.get("started_at"), "finishedAt": row.get("finished_at"),
                "userCount": pool_size, "poolSize": pool_size, "scenarioId": "resident-active",
                "totalActivities": int(row.get("total_activities") or 0), "failedActivities": int(row.get("failed_activities") or 0),
                "needsAttention": int(row.get("needs_attention") or 0), "activeAccounts": int(row.get("active_accounts") or 0),
                "lastActivityAt": row.get("last_activity_at"),
                "macroCount": int(config.get("macroCount") or 0), "accountSource": config.get("accountSource"),
                "moduleMode": bool(config.get("moduleMode", False)), "modules": config.get("modules", []),
                "concurrencyTotal": int(config.get("concurrencyTotal") or 0),
            })
        return result

    def audit(self, resident_id: str) -> dict[str, Any]:
        raw = self.store.get_resident_run(resident_id)
        if raw is None:
            raise LookupError("常驻活跃任务不存在：" + resident_id)
        snap = self.snapshot(resident_id)
        run = raw["run"]
        grouped: dict[str, list[dict[str, Any]]] = {}
        for act in sorted(raw["activities"], key=lambda item: (item.get("started_at") or "", int(item.get("id") or 0))):
            title = act.get("title") or act.get("macro_id") or "常驻活动"
            try:
                activity_detail = json.loads(act.get("detail_json") or "{}")
            except Exception:
                activity_detail = {}
            step_item = {
                "macroId": act.get("macro_id"), "title": title, "status": act.get("status"),
                "startedAt": act.get("started_at"), "finishedAt": act.get("finished_at"),
                "durationMs": act.get("duration_ms"), "error": act.get("error"),
            }
            if activity_detail.get("moduleId"):
                step_item["moduleId"] = activity_detail.get("moduleId")
                step_item["moduleName"] = activity_detail.get("moduleName") or ""
            if isinstance(activity_detail.get("batchSeq"), int):
                step_item["batchSeq"] = activity_detail["batchSeq"]
            grouped.setdefault(act["user_id"], []).append(step_item)
        accounts: list[dict[str, Any]] = []
        for row in raw["accounts"]:
            uid = row["user_id"]
            info = self._account_display(uid)
            steps = grouped.get(uid, [])
            for index, step in enumerate(steps, start=1):
                step["index"] = index
            account_item = {
                "userId": uid, "displayName": info["displayName"], "role": row.get("role") or info["role"],
                "layer": row.get("layer") or "", "status": row.get("status") or "stopped", "error": row.get("error"),
                "activitiesCompleted": int(row.get("activities_completed") or 0), "activitiesFailed": int(row.get("activities_failed") or 0),
                "lastActivityAt": row.get("last_activity_at"), "steps": steps,
            }
            module_mode = bool(snap.get("config", {}).get("moduleMode"))
            if module_mode or row.get("module_id"):
                snap_account = next((item for item in snap["accounts"] if item["userId"] == uid), {})
                account_item["moduleId"] = row.get("module_id") or snap_account.get("moduleId")
                account_item["moduleName"] = row.get("module_name") or snap_account.get("moduleName")
                if snap_account.get("modules"):
                    account_item["modules"] = snap_account["modules"]
                    account_item["moduleIds"] = snap_account.get("moduleIds", [])
                    account_item["moduleNames"] = snap_account.get("moduleNames", [])
            accounts.append(account_item)
        task = snap["run"]
        total = sum(item["activitiesCompleted"] + item["activitiesFailed"] for item in accounts)
        failed = sum(item["activitiesFailed"] for item in accounts)
        completed = sum(item["activitiesCompleted"] for item in accounts)
        module_mode = bool(snap.get("config", {}).get("moduleMode"))
        result: dict[str, Any] = {
            "task": {
                "id": run["id"], "title": run.get("title") or "常驻活跃", "taskType": "resident",
                "scenarioId": "resident-active", "scenarioTitle": "常驻活跃",
                "status": run.get("status"), "intensity": "standard",
                "intensityLabel": "约 30 分钟" if module_mode else "约 10 分钟",
                "userCount": task["poolSize"], "createdAt": run.get("created_at"), "startedAt": run.get("started_at"),
                "finishedAt": run.get("finished_at"), "elapsedMs": task["elapsedMs"], "intervalRangeMs": task["intervalRangeMs"],
                "moduleMode": module_mode,
            },
            "metrics": {
                "selectedUsers": task["poolSize"], "activeUsers": task["activeCount"], "needsAttentionUsers": task["needsAttentionCount"],
                "totalActivities": total, "completedActivities": completed, "failedActivities": failed,
                "successRatePct": round(completed / total * 100, 1) if total else 0.0,
            },
            "accounts": accounts,
        }
        if module_mode:
            result["modules"] = snap.get("modules", [])
            result["config"] = snap.get("config", {})
        return result
