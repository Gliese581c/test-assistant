"""Runtime configuration for the local multi-user browser operation MVP."""

from __future__ import annotations

import codecs
import ipaddress
import json
import logging
import os
import sys
import tempfile
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit


LOGGER = logging.getLogger("test_assistant.config")
MAX_TARGET_URL_LENGTH = 2048
MAX_ALLOWED_DOMAIN_LENGTH = 512
MAX_ALLOWED_DOMAIN_COUNT = 64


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
    if not isinstance(raw, str):
        raise ValueError("target-url 必须是字符串")
    if any(unicodedata.category(ch) in {"Cc", "Cf"} for ch in raw):
        raise ValueError("target-url 不能包含控制字符")
    value = raw.strip()
    if value == "":
        raise ValueError("target-url 不能为空")
    if len(value) > MAX_TARGET_URL_LENGTH:
        raise ValueError(f"target-url 长度不能超过 {MAX_TARGET_URL_LENGTH} 个字符")
    if any(ch.isspace() for ch in value):
        raise ValueError("target-url 不能包含空白字符")
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
        parsed.port
    except ValueError as error:
        raise ValueError("target-url 必须是 http:// 或 https:// 开头的有效地址") from error
    if parsed.scheme.lower() not in {"http", "https"} or not hostname:
        raise ValueError("target-url 必须是 http:// 或 https:// 开头的有效地址")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("target-url 不能包含账号或密码")
    normalized_host = hostname.rstrip(".").lower()
    if normalized_host == "invalid" or normalized_host.endswith(".invalid"):
        raise ValueError("target-url 不能使用占位地址（example.invalid 或其他 .invalid 域名）")
    _hostname_to_ascii(hostname)
    return value


def _hostname_to_ascii(hostname: str) -> str:
    host = hostname.lower()
    if ":" in host:
        try:
            return "[" + ipaddress.IPv6Address(host).compressed + "]"
        except ValueError as error:
            raise ValueError("invalid IPv6 host") from error
    try:
        return host.encode("idna").decode("ascii")
    except UnicodeError as error:
        raise ValueError("invalid IDN host") from error


def target_domain_pattern(target_url: str) -> str:
    parsed = urlsplit(target_url)
    hostname = parsed.hostname or ""
    return f"{parsed.scheme.lower()}://{_hostname_to_ascii(hostname)}"


class AllowedDomainsError(ValueError):
    """Raised when a manually configured allowed-domain entry is invalid."""


def normalize_allowed_domain_pattern(raw: Any) -> str:
    """Normalize one manual allowlist pattern to scheme://host (optionally *.host)."""
    if not isinstance(raw, str):
        raise AllowedDomainsError("允许域名必须是字符串")
    if any(unicodedata.category(ch) in {"Cc", "Cf"} for ch in raw):
        raise AllowedDomainsError("允许域名不能包含控制字符")
    item = raw.strip()
    if item == "":
        raise AllowedDomainsError("允许域名不能为空")
    if len(item) > MAX_ALLOWED_DOMAIN_LENGTH:
        raise AllowedDomainsError(f"单个允许域名不能超过 {MAX_ALLOWED_DOMAIN_LENGTH} 个字符")
    if any(ch.isspace() for ch in item):
        raise AllowedDomainsError("允许域名不能包含空白字符")
    value = item if "://" in item else "https://" + item
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
        parsed.port
    except ValueError as error:
        raise AllowedDomainsError(f"允许域名格式无效：{item[:80]}") from error
    scheme = parsed.scheme.lower()
    if scheme not in {"http", "https"} or not hostname:
        raise AllowedDomainsError(f"允许域名仅支持 http:// 或 https://：{item[:80]}")
    if parsed.username is not None or parsed.password is not None:
        raise AllowedDomainsError("允许域名不能包含账号或密码")
    if parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        raise AllowedDomainsError("允许域名只填写协议与域名（可含端口或 *. 通配），不要包含路径、查询或片段")
    host = hostname.rstrip(".").lower()
    wildcard = host.startswith("*.")
    if wildcard:
        host = host[2:]
        if not host or ":" in host or "." not in host:
            raise AllowedDomainsError("允许域名仅支持在开头使用 *. 通配一个子域，例如 https://*.example.com")
    if not host or any(ch in host for ch in "*?"):
        raise AllowedDomainsError("允许域名仅支持在开头使用 *. 通配一个子域，例如 https://*.example.com")
    try:
        ascii_host = _hostname_to_ascii(host)
    except ValueError as error:
        raise AllowedDomainsError(f"允许域名格式无效：{item[:80]}") from error
    return f"{scheme}://{'*.' if wildcard else ''}{ascii_host}"


def normalize_allowed_domains(raw: Any) -> tuple[str, ...]:
    """Validate and deduplicate the user-managed allowed-domain list."""
    if not isinstance(raw, (list, tuple)):
        raise AllowedDomainsError("allowedDomains 必须是字符串数组")
    if len(raw) > MAX_ALLOWED_DOMAIN_COUNT:
        raise AllowedDomainsError(f"允许域名最多配置 {MAX_ALLOWED_DOMAIN_COUNT} 个")
    normalized: list[str] = []
    for entry in raw:
        pattern = normalize_allowed_domain_pattern(entry)
        if pattern not in normalized:
            normalized.append(pattern)
    return tuple(normalized)


class TargetConfigError(RuntimeError):
    """Raised when config.local.json cannot be read or safely updated."""


def _read_saved_target_url(config_path: Path) -> str | None:
    """Read top-level targetUrl; invalid or unreadable config never blocks startup."""
    path = Path(config_path)
    if not path.exists():
        return None
    try:
        raw = path.read_bytes()
    except OSError as error:
        LOGGER.warning("无法读取本地配置文件 %s，已忽略 targetUrl：%s", path, error)
        return None
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        LOGGER.warning("本地配置文件不是有效 UTF-8，已忽略 targetUrl：%s（%s）", path, error)
        return None
    try:
        document = json.loads(text)
    except json.JSONDecodeError as error:
        LOGGER.warning("本地配置文件不是有效 JSON，已忽略 targetUrl：%s（%s）", path, error)
        return None
    if not isinstance(document, dict):
        LOGGER.warning("本地配置文件顶层不是 JSON 对象，已忽略 targetUrl：%s", path)
        return None
    if "targetUrl" not in document:
        return None
    raw_value = document.get("targetUrl")
    if not isinstance(raw_value, str):
        LOGGER.warning("本地配置 targetUrl 必须是字符串，已忽略：%s", path)
        return None
    try:
        return validate_target_url(raw_value)
    except ValueError as error:
        LOGGER.warning("本地配置 targetUrl 无效，已忽略：%s（%s）", path, error)
    return None


def _read_saved_allowed_domains(config_path: Path) -> tuple[str, ...]:
    """Read top-level allowedDomains; invalid entries or files never block startup."""
    path = Path(config_path)
    if not path.exists():
        return ()
    try:
        raw = path.read_bytes()
    except OSError as error:
        LOGGER.warning("无法读取本地配置文件 %s，已忽略 allowedDomains：%s", path, error)
        return ()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError as error:
        LOGGER.warning("本地配置文件不是有效 UTF-8，已忽略 allowedDomains：%s（%s）", path, error)
        return ()
    try:
        document = json.loads(text)
    except json.JSONDecodeError as error:
        LOGGER.warning("本地配置文件不是有效 JSON，已忽略 allowedDomains：%s（%s）", path, error)
        return ()
    if not isinstance(document, dict):
        LOGGER.warning("本地配置文件顶层不是 JSON 对象，已忽略 allowedDomains：%s", path)
        return ()
    if "allowedDomains" not in document:
        return ()
    raw_value = document.get("allowedDomains")
    if not isinstance(raw_value, list):
        LOGGER.warning("本地配置 allowedDomains 必须是字符串数组，已忽略：%s", path)
        return ()
    normalized: list[str] = []
    for index, entry in enumerate(raw_value):
        try:
            pattern = normalize_allowed_domain_pattern(entry)
        except ValueError as error:
            LOGGER.warning("本地配置 allowedDomains[%d] 无效，已忽略：%s（%s）", index, path, error)
            continue
        if pattern not in normalized:
            normalized.append(pattern)
    if len(normalized) > MAX_ALLOWED_DOMAIN_COUNT:
        LOGGER.warning("本地配置 allowedDomains 超过 %d 个，已截断：%s", MAX_ALLOWED_DOMAIN_COUNT, path)
        normalized = normalized[:MAX_ALLOWED_DOMAIN_COUNT]
    return tuple(normalized)


def _atomic_write_text(path: Path, text: str, *, encoding: str) -> None:
    fd, temp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    temp_path = Path(temp_name)
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="\n") as handle:
            handle.write(text)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp_path, path)
    except Exception:
        try:
            temp_path.unlink()
        except OSError:
            pass
        raise


def update_target_config(
    repo_root: Path,
    target_url: str,
    *,
    allowed_domains: tuple[str, ...] | None = None,
) -> Path:
    """Persist top-level targetUrl/allowedDomains, preserving other keys and any UTF-8 BOM."""
    value = validate_target_url(target_url)
    allowed = normalize_allowed_domains(allowed_domains) if allowed_domains is not None else None
    path = Path(repo_root) / "config.local.json"
    document: dict[str, Any] = {}
    use_bom = False
    if path.exists():
        try:
            raw = path.read_bytes()
        except OSError as error:
            raise TargetConfigError(f"无法读取现有配置文件 {path}：{error}") from error
        use_bom = raw.startswith(codecs.BOM_UTF8)
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError as error:
            raise TargetConfigError(f"现有配置文件不是有效 UTF-8：{path}") from error
        try:
            existing = json.loads(text)
        except json.JSONDecodeError as error:
            raise TargetConfigError(f"现有配置文件不是有效 JSON：{path}（{error}）") from error
        if not isinstance(existing, dict):
            raise TargetConfigError(f"现有配置文件顶层不是 JSON 对象：{path}")
        document = existing
    document["targetUrl"] = value
    if allowed is not None:
        if allowed:
            document["allowedDomains"] = list(allowed)
        else:
            document.pop("allowedDomains", None)
    payload = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
    encoding = "utf-8-sig" if use_bom else "utf-8"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        _atomic_write_text(path, payload, encoding=encoding)
    except OSError as error:
        raise TargetConfigError(f"无法写入配置文件 {path}：{error}") from error
    return path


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
    custom_allowed_domains: tuple[str, ...] = ()
    worker_timeout_seconds: float = 180.0
    standard_actions_file: Path | None = None
    target_url_source: str = "default"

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
        base_patterns = allowed_domains if allowed_domains is not None else _parse_allowed_domains(os.environ.get("TEST_ASSISTANT_ALLOWED_DOMAINS"))
        if target_url is not None and not isinstance(target_url, str):
            raise ValueError("target-url 必须是字符串")
        env_target = os.environ.get("TEST_ASSISTANT_TARGET_URL")
        if target_url is not None and target_url.strip() != "":
            chosen_target = validate_target_url(target_url)
            target_source = "argument"
        elif env_target is not None and env_target.strip() != "":
            chosen_target = validate_target_url(env_target)
            target_source = "environment"
        else:
            saved_target = _read_saved_target_url(repo / "config.local.json")
            if saved_target is not None:
                chosen_target = saved_target
                target_source = "file"
            else:
                chosen_target = DEFAULT_TARGET_URL
                target_source = "default"
        extra_patterns = tuple(item for item in base_patterns if item not in DEFAULT_ALLOWED_DOMAINS)
        saved_allowed = _read_saved_allowed_domains(repo / "config.local.json")
        custom_allowed = tuple(dict.fromkeys((*extra_patterns, *saved_allowed)))
        patterns = tuple(dict.fromkeys((*DEFAULT_ALLOWED_DOMAINS, *custom_allowed, target_domain_pattern(chosen_target))))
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
            custom_allowed_domains=custom_allowed,
            standard_actions_file=standard_path,
            target_url_source=target_source,
        )
