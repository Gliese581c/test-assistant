"""Runtime configuration for the local multi-user browser operation MVP."""

from __future__ import annotations

import json
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit


DEFAULT_ALLOWED_DOMAINS: tuple[str, ...] = (
    "http://127.0.0.1:*",
    "http://localhost:*",
    "https://gateway.example.invalid",
    "https://plugin.example.invalid",
    "https://files.example.invalid",
    "https://at.alicdn.com",
)
DEFAULT_DWELL: dict[str, Any] = {"type": "uniform", "minMs": 800, "maxMs": 2500}
DEFAULT_TARGET_URL = "https://app.example.invalid/index"
DEFAULT_LOGIN: dict[str, Any] = {
    "usernameSelector": 'input[placeholder="请输入账号"]',
    "passwordSelector": 'input[placeholder="请输入密码"]',
    "submitSelector": 'button[type="submit"]',
    "successPathExcludes": "/login",
    "timeoutMs": 30000,
}


def _is_frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def _bundle_root() -> Path:
    if _is_frozen():
        extracted = getattr(sys, "_MEIPASS", None)
        if extracted:
            return Path(extracted).resolve()
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parents[4]


def _default_repo_root() -> Path:
    if _is_frozen():
        home = (os.environ.get("TEST_ASSISTANT_HOME") or "").strip()
        if home:
            return Path(home).expanduser().resolve()
        return Path(sys.executable).resolve().parent
    return _bundle_root()


def _parse_allowed_domains(raw: str | None) -> tuple[str, ...]:
    if raw is None or raw.strip() == "":
        return DEFAULT_ALLOWED_DOMAINS
    custom = tuple(item.strip() for item in raw.split(",") if item.strip())
    return tuple(dict.fromkeys((*DEFAULT_ALLOWED_DOMAINS, *custom)))


def parse_dwell(raw: str | None) -> dict[str, Any] | None:
    """Parse a JSON dwell policy; empty/off disables dwell, otherwise worker validates it."""
    if raw is None or raw.strip() == "":
        return dict(DEFAULT_DWELL)
    if raw.strip().lower() in {"off", "none", "disabled", "null"}:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as error:
        raise ValueError("dwell policy must be valid JSON") from error
    if not isinstance(parsed, dict):
        raise ValueError("dwell policy must be a JSON object")
    return parsed


def validate_target_url(raw: str) -> str:
    value = raw.strip()
    parsed = urlsplit(value)
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
        raise ValueError("target-url 必须是 http:// 或 https:// 开头的有效地址")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("target-url 不能包含账号或密码")
    return value


def target_domain_pattern(target_url: str) -> str:
    parsed = urlsplit(target_url)
    return f"{parsed.scheme.lower()}://{parsed.hostname.lower()}"


def parse_login(raw: str | None) -> dict[str, Any] | None:
    """Parse optional JSON login selectors; empty uses defaults, off disables auto-login."""
    if raw is None or raw.strip() == "":
        return dict(DEFAULT_LOGIN)
    if raw.strip().lower() in {"off", "none", "disabled", "null"}:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as error:
        raise ValueError("login config must be valid JSON") from error
    if not isinstance(parsed, dict):
        raise ValueError("login config must be a JSON object")
    login = dict(DEFAULT_LOGIN)
    for key in ("usernameSelector", "passwordSelector", "submitSelector"):
        value = parsed.get(key, login[key])
        if not isinstance(value, str) or value.strip() == "":
            raise ValueError(f"login.{key} must be a non-empty string")
        login[key] = value.strip()
    marker = parsed.get("successPathExcludes", login["successPathExcludes"])
    if not isinstance(marker, str) or marker == "":
        raise ValueError("login.successPathExcludes must be a non-empty string")
    login["successPathExcludes"] = marker
    timeout = parsed.get("timeoutMs", login["timeoutMs"])
    if not isinstance(timeout, int) or isinstance(timeout, bool) or timeout < 1000 or timeout > 120000:
        raise ValueError("login.timeoutMs must be an integer between 1000 and 120000")
    login["timeoutMs"] = timeout
    return login


@dataclass(frozen=True, slots=True)
class Settings:
    repo_root: Path
    bundle_root: Path
    data_dir: Path
    artifact_dir: Path
    db_path: Path
    worker_entry: Path
    accounts_file: Path
    target_url: str = DEFAULT_TARGET_URL
    dwell: dict[str, Any] | None = field(default_factory=lambda: dict(DEFAULT_DWELL))
    login: dict[str, Any] | None = field(default_factory=lambda: dict(DEFAULT_LOGIN))
    host: str = "127.0.0.1"
    port: int = 8765
    max_browsers: int = 2
    max_browsers_explicit: bool = False
    headless: bool = True
    allowed_domains: tuple[str, ...] = DEFAULT_ALLOWED_DOMAINS
    worker_timeout_seconds: float = 180.0
    standard_actions_file: Path | None = None
    simulation_profiles_file: Path | None = None

    @classmethod
    def create(
        cls,
        *,
        repo_root: Path | None = None,
        data_dir: Path | None = None,
        host: str = "127.0.0.1",
        port: int = 8765,
        max_browsers: int | None = None,
        worker_entry: Path | None = None,
        allowed_domains: tuple[str, ...] | None = None,
        accounts_file: Path | None = None,
        target_url: str | None = None,
        headless: bool = True,
        dwell: str | None = None,
        login: str | None = None,
        standard_actions_file: Path | None = None,
        simulation_profiles_file: Path | None = None,
    ) -> "Settings":
        frozen = _is_frozen()
        repo = (repo_root or _default_repo_root()).resolve()
        bundle = _bundle_root() if frozen else repo
        env_data = os.environ.get("TEST_ASSISTANT_DATA_DIR")
        default_data = repo / "data" if frozen else repo / ".test-assistant"
        chosen_data = data_dir if data_dir is not None else (Path(env_data) if env_data else default_data)
        data_path = Path(chosen_data).expanduser().resolve()
        artifact_path = data_path / "artifacts"
        data_path.mkdir(parents=True, exist_ok=True)
        artifact_path.mkdir(parents=True, exist_ok=True)
        entry = (worker_entry or bundle / "packages" / "execution" / "worker" / "src" / "main.ts").resolve()
        env_accounts = os.environ.get("TEST_ASSISTANT_ACCOUNTS_FILE")
        if accounts_file is not None:
            roster = Path(accounts_file).expanduser().resolve()
        elif env_accounts:
            roster = Path(env_accounts).expanduser().resolve()
        else:
            roster = data_path / "accounts.local.tsv"
        if host not in {"127.0.0.1", "localhost", "::1"}:
            raise ValueError("the MVP web console is local-only; host must be 127.0.0.1, localhost or ::1")
        env_max = os.environ.get("TEST_ASSISTANT_MAX_BROWSERS")
        raw_max = max_browsers if max_browsers is not None else int(env_max or "2")
        if raw_max < 1 or raw_max > 64:
            raise ValueError("max_browsers must be between 1 and 64")
        explicit_max = max_browsers is not None or (env_max is not None and env_max.strip() != "")
        if port < 0 or port > 65535:
            raise ValueError("port must be between 0 and 65535")
        patterns = allowed_domains if allowed_domains is not None else _parse_allowed_domains(os.environ.get("TEST_ASSISTANT_ALLOWED_DOMAINS"))
        raw_target = target_url if target_url is not None else os.environ.get("TEST_ASSISTANT_TARGET_URL")
        chosen_target = validate_target_url(raw_target if raw_target is not None and raw_target.strip() != "" else DEFAULT_TARGET_URL)
        patterns = tuple(dict.fromkeys((*patterns, target_domain_pattern(chosen_target))))
        raw_dwell = dwell if dwell is not None else os.environ.get("TEST_ASSISTANT_DWELL")
        raw_login = login if login is not None else os.environ.get("TEST_ASSISTANT_LOGIN")
        env_standard = (os.environ.get("TEST_ASSISTANT_STANDARD_ACTIONS_FILE") or "").strip()
        if standard_actions_file is not None:
            standard_path = Path(standard_actions_file).expanduser().resolve()
        elif env_standard:
            standard_path = Path(env_standard).expanduser().resolve()
        else:
            candidates = ([repo / "local-data" / "action-library.json", bundle / "resources" / "action-library.json"] if frozen else [repo.parent / "local-data" / "action-library.json"])
            standard_path = next((item.resolve() for item in candidates if item.is_file()), candidates[0].resolve())
        env_sim_profiles = (os.environ.get("TEST_ASSISTANT_SIM_PROFILE_FILE") or "").strip()
        if simulation_profiles_file is not None:
            sim_profiles_path = Path(simulation_profiles_file).expanduser().resolve()
        elif env_sim_profiles:
            sim_profiles_path = Path(env_sim_profiles).expanduser().resolve()
        else:
            candidates = ([repo / "local-data" / "profile-sample.xlsx", bundle / "resources" / "profile-sample.xlsx"] if frozen else [repo.parent / "local-data" / "profile-sample.xlsx"])
            sim_profiles_path = next((item.resolve() for item in candidates if item.is_file()), candidates[0].resolve())
        return cls(
            repo_root=repo,
            bundle_root=bundle,
            data_dir=data_path,
            artifact_dir=artifact_path,
            db_path=data_path / "operations.sqlite",
            worker_entry=entry,
            accounts_file=roster,
            target_url=chosen_target,
            dwell=parse_dwell(raw_dwell),
            login=parse_login(raw_login),
            host=host,
            port=port,
            max_browsers=raw_max,
            max_browsers_explicit=explicit_max,
            headless=headless,
            allowed_domains=tuple(patterns),
            standard_actions_file=standard_path,
            simulation_profiles_file=sim_profiles_path,
        )
