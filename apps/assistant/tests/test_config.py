from __future__ import annotations

import json
import logging
from pathlib import Path

import pytest

import test_assistant.config as config_module
from test_assistant.config import (
    DEFAULT_TARGET_URL,
    MAX_TARGET_URL_LENGTH,
    AllowedDomainsError,
    Settings,
    TargetConfigError,
    normalize_allowed_domain_pattern,
    normalize_allowed_domains,
    target_domain_pattern,
    update_target_config,
    validate_target_url,
)


def test_target_url_is_configurable_and_adds_its_origin_to_allowed_domains(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    default = Settings.create(repo_root=tmp_path / "repo-default", data_dir=tmp_path / "default")
    assert default.target_url == DEFAULT_TARGET_URL
    assert default.target_url_source == "default"
    assert target_domain_pattern(default.target_url) == "https://app.example.invalid"
    assert "https://app.example.invalid" in default.allowed_domains

    custom = Settings.create(repo_root=tmp_path / "repo-custom", data_dir=tmp_path / "custom", target_url="https://target.example.test/index?from=test#top")
    assert custom.target_url == "https://target.example.test/index?from=test#top"
    assert custom.target_url_source == "argument"
    assert target_domain_pattern(custom.target_url) == "https://target.example.test"
    assert "https://target.example.test" in custom.allowed_domains
    assert "http://127.0.0.1:*" in custom.allowed_domains

    monkeypatch.setenv("TEST_ASSISTANT_TARGET_URL", "http://127.0.0.1:9000/app")
    from_env = Settings.create(repo_root=tmp_path / "repo-env", data_dir=tmp_path / "env")
    assert from_env.target_url == "http://127.0.0.1:9000/app"
    assert from_env.target_url_source == "environment"
    assert "http://127.0.0.1" in from_env.allowed_domains

    override = Settings.create(repo_root=tmp_path / "repo-override", data_dir=tmp_path / "override", target_url="https://other.example.test/form")
    assert override.target_url == "https://other.example.test/form"
    assert override.target_url_source == "argument"
    assert "https://other.example.test" in override.allowed_domains
    assert "http://127.0.0.1:9000" not in override.allowed_domains


def test_saved_target_url_priority_and_source(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    repo = tmp_path / "repo"
    repo.mkdir()
    config = {"llm": {"model": "fake-model"}, "targetUrl": "https://file.example.test/app", "other": {"keep": True}}
    (repo / "config.local.json").write_text(json.dumps(config), encoding="utf-8")

    from_file = Settings.create(repo_root=repo, data_dir=tmp_path / "file-data")
    assert from_file.target_url == "https://file.example.test/app"
    assert from_file.target_url_source == "file"
    assert "https://file.example.test" in from_file.allowed_domains
    assert "https://env.example.test" not in from_file.allowed_domains

    monkeypatch.setenv("TEST_ASSISTANT_TARGET_URL", "https://env.example.test/e")
    from_env = Settings.create(repo_root=repo, data_dir=tmp_path / "env-data")
    assert from_env.target_url == "https://env.example.test/e"
    assert from_env.target_url_source == "environment"
    assert "https://env.example.test" in from_env.allowed_domains
    assert "https://file.example.test" not in from_env.allowed_domains

    explicit = Settings.create(repo_root=repo, data_dir=tmp_path / "arg-data", target_url="https://arg.example.test/a")
    assert explicit.target_url == "https://arg.example.test/a"
    assert explicit.target_url_source == "argument"
    assert "https://arg.example.test" in explicit.allowed_domains
    assert "https://env.example.test" not in explicit.allowed_domains
    assert "https://file.example.test" not in explicit.allowed_domains

    # Invalid explicit settings still fail instead of silently falling back to env/file.
    with pytest.raises(ValueError):
        Settings.create(repo_root=repo, data_dir=tmp_path / "bad-arg", target_url="https://example.invalid/x")
    monkeypatch.setenv("TEST_ASSISTANT_TARGET_URL", "not-a-url")
    with pytest.raises(ValueError):
        Settings.create(repo_root=repo, data_dir=tmp_path / "bad-env")


def test_invalid_saved_target_url_warns_and_falls_back(tmp_path, monkeypatch, caplog) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    invalid_documents = [
        {"targetUrl": "https://example.invalid/placeholder"},
        {"targetUrl": "https://app.example.invalid/index"},
        {"targetUrl": "javascript:alert(1)"},
        {"targetUrl": "   "},
        {"targetUrl": 123},
    ]
    for index, document in enumerate(invalid_documents):
        repo = tmp_path / f"repo-{index}"
        repo.mkdir()
        (repo / "config.local.json").write_text(json.dumps(document), encoding="utf-8")
        with caplog.at_level(logging.WARNING, logger="test_assistant.config"):
            settings = Settings.create(repo_root=repo, data_dir=tmp_path / f"bad-data-{index}")
        assert settings.target_url == DEFAULT_TARGET_URL
        assert settings.target_url_source == "default"
        assert any("targetUrl" in record.getMessage() for record in caplog.records)
        caplog.clear()

    malformed = [
        ("not-json", b"{not-json"),
        ("not-utf8", b"\xff\xfe\x00"),
        ("not-object", b"[1, 2, 3]"),
    ]
    for name, payload in malformed:
        repo = tmp_path / f"repo-{name}"
        repo.mkdir()
        (repo / "config.local.json").write_bytes(payload)
        with caplog.at_level(logging.WARNING, logger="test_assistant.config"):
            settings = Settings.create(repo_root=repo, data_dir=tmp_path / f"data-{name}")
        assert settings.target_url == DEFAULT_TARGET_URL
        assert any("targetUrl" in record.getMessage() for record in caplog.records)
        caplog.clear()


def test_saved_target_url_reads_utf8_bom(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    repo = tmp_path / "repo-bom"
    repo.mkdir()
    payload = json.dumps({"llm": {"model": "fake-model"}, "targetUrl": "https://bom.example.test/app"}).encode("utf-8")
    (repo / "config.local.json").write_bytes(b"\xef\xbb\xbf" + payload)
    settings = Settings.create(repo_root=repo, data_dir=tmp_path / "bom-data")
    assert settings.target_url == "https://bom.example.test/app"
    assert settings.target_url_source == "file"


def test_update_target_config_preserves_other_keys_and_bom(tmp_path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    config_path = repo / "config.local.json"
    original = {
        "llm": {"baseUrl": "http://127.0.0.1:9999/v1", "apiKey": "fake-file-key", "model": "fake-model"},
        "targetUrl": "https://old.example.test/a",
        "custom": {"flag": True, "名字": "保留"},
        "list": [1, 2],
    }
    config_path.write_bytes(b"\xef\xbb\xbf" + json.dumps(original, ensure_ascii=False, indent=2).encode("utf-8"))
    update_target_config(repo, "https://new.example.test/b")
    raw = config_path.read_bytes()
    assert raw.startswith(b"\xef\xbb\xbf")
    saved = json.loads(raw.decode("utf-8-sig"))
    assert saved["targetUrl"] == "https://new.example.test/b"
    assert saved["llm"] == original["llm"]
    assert saved["custom"] == original["custom"]
    assert saved["list"] == original["list"]
    assert [item.name for item in repo.iterdir()] == ["config.local.json"]

    plain = tmp_path / "plain"
    plain.mkdir()
    update_target_config(plain, "https://plain.example.test/a")
    plain_raw = (plain / "config.local.json").read_bytes()
    assert not plain_raw.startswith(b"\xef\xbb\xbf")
    assert json.loads(plain_raw.decode("utf-8")) == {"targetUrl": "https://plain.example.test/a"}


def test_update_target_config_failures_leave_existing_file_intact(tmp_path, monkeypatch) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    config_path = repo / "config.local.json"
    original_bytes = b'{"llm": {"model": "fake-model"}, "targetUrl": "https://old.example.test/a"}'
    config_path.write_bytes(original_bytes)

    def fail_replace(source, target):
        raise OSError("disk full")

    monkeypatch.setattr(config_module.os, "replace", fail_replace)
    with pytest.raises(TargetConfigError):
        update_target_config(repo, "https://new.example.test/b")
    assert config_path.read_bytes() == original_bytes
    assert [item.name for item in repo.iterdir()] == ["config.local.json"]

    monkeypatch.undo()
    broken = tmp_path / "broken"
    broken.mkdir()
    broken_path = broken / "config.local.json"
    broken_path.write_text("{not-json", encoding="utf-8")
    with pytest.raises(TargetConfigError):
        update_target_config(broken, "https://new.example.test/b")
    assert broken_path.read_text(encoding="utf-8") == "{not-json"
    with pytest.raises(ValueError):
        update_target_config(repo, "https://example.invalid/x")


def test_update_target_config_round_trips_through_settings(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    repo = tmp_path / "repo-roundtrip"
    repo.mkdir()
    (repo / "config.local.json").write_text(
        json.dumps({"llm": {"model": "fake-model"}, "targetUrl": "https://old.example.test/a"}),
        encoding="utf-8",
    )
    old = Settings.create(repo_root=repo, data_dir=tmp_path / "roundtrip-old")
    assert old.target_url_source == "file"
    update_target_config(repo, "https://new.example.test/b")
    restarted = Settings.create(repo_root=repo, data_dir=tmp_path / "roundtrip-new")
    assert restarted.target_url == "https://new.example.test/b"
    assert restarted.target_url_source == "file"
    assert "https://new.example.test" in restarted.allowed_domains
    assert "https://old.example.test" not in restarted.allowed_domains
    saved = json.loads((repo / "config.local.json").read_text(encoding="utf-8"))
    assert saved["llm"] == {"model": "fake-model"}


def test_idn_target_domain_pattern_uses_punycode_and_brackets_ipv6() -> None:
    assert target_domain_pattern("https://例子.测试/login?x=1") == "https://xn--fsqu00a.xn--0zwm56d"
    assert target_domain_pattern("http://[::1]:8765/x") == "http://[::1]"


def test_login_defaults_can_be_overridden_or_disabled(tmp_path) -> None:
    def create(**kwargs):
        options = {"repo_root": tmp_path / "login-repo", "data_dir": tmp_path / "login-data", **kwargs}
        return Settings.create(**options)

    default = create(login=None)
    assert default.login is not None
    assert default.login["usernameSelector"] == 'input[placeholder="请输入账号"]'
    assert default.login["passwordSelector"] == 'input[placeholder="请输入密码"]'
    assert default.login["submitSelector"] == 'button[type="submit"]'
    assert default.login["successPathExcludes"] == "/login"
    assert default.login["timeoutMs"] == 30000

    custom = create(login='{"usernameSelector":"#u","passwordSelector":"#p","submitSelector":"#go","successPathExcludes":"/signin","timeoutMs":5000}')
    assert custom.login == {"usernameSelector": "#u", "passwordSelector": "#p", "submitSelector": "#go", "successPathExcludes": "/signin", "timeoutMs": 5000}
    disabled = create(login="off")
    for bad in ('[]', '{"usernameSelector":""}', '{"timeoutMs":50}', '{"timeoutMs":true}', '{"successPathExcludes":""}'):
        with pytest.raises(ValueError):
            create(login=bad)


def test_target_url_rejects_invalid_placeholders_controls_and_overlong(tmp_path) -> None:
    valid = "https://app.example.test/index"
    assert validate_target_url(valid) == valid
    assert validate_target_url("  " + valid + "  ") == valid
    prefix = "https://app.example.test/"
    longest = prefix + "a" * (MAX_TARGET_URL_LENGTH - len(prefix))
    assert len(longest) == MAX_TARGET_URL_LENGTH
    assert validate_target_url(longest) == longest

    bad = (
        "",
        "   ",
        "app.example.test",
        "ftp://app.example.test/x",
        "https://user:pass@app.example.test/x",
        "https://user@app.example.test/x",
        "https:///missing-host",
        "javascript:alert(1)",
        "https://example.invalid/x",
        "https://app.example.invalid/index",
        "https://foo.invalid/x",
        "https://EXAMPLE.INVALID./x",
        "https://foo.example.invalid:8443/x",
        "https://app.example.test/a\nnext",
        "https://app.example.test/a\x00next",
        "https://app.example.test/a\x7fnext",
        "https://app.example.test/a\u200bnext",
        "https://app.example.test/a b",
        prefix + "a" * (MAX_TARGET_URL_LENGTH + 1 - len(prefix)),
        "https://[::1",
        "https://" + "a" * 64 + ".example.test/x",
    )
    for raw in bad:
        with pytest.raises(ValueError):
            validate_target_url(raw)
    with pytest.raises(ValueError):
        validate_target_url(None)  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        validate_target_url(123)  # type: ignore[arg-type]
    for bad_target in ("https://example.invalid/x", "https://app.example.test/a b"):
        with pytest.raises(ValueError):
            Settings.create(repo_root=tmp_path / "validate-repo", data_dir=tmp_path / "validate-data", target_url=bad_target)


def test_idn_target_is_added_to_allowed_domains(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    settings = Settings.create(repo_root=tmp_path / "idn-repo", data_dir=tmp_path / "idn-data", target_url="https://例子.测试/login")
    assert settings.target_url == "https://例子.测试/login"
    assert "https://xn--fsqu00a.xn--0zwm56d" in settings.allowed_domains


def test_frozen_settings_use_bundled_worker_runtime_and_resources(tmp_path, monkeypatch) -> None:
    import sys
    for key in ("TEST_ASSISTANT_DATA_DIR", "TEST_ASSISTANT_ACCOUNTS_FILE", "TEST_ASSISTANT_STANDARD_ACTIONS_FILE"):
        monkeypatch.delenv(key, raising=False)
    app_dir = tmp_path / "portable"
    app_dir.mkdir()
    bundle = tmp_path / "bundle"
    (bundle / "runtime").mkdir(parents=True)
    (bundle / "runtime" / "node.exe").write_text("", encoding="utf-8")
    (bundle / "resources").mkdir()
    (bundle / "resources" / "action-library.json").write_text("{}", encoding="utf-8")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setattr(sys, "executable", str(app_dir / "test-assistant.exe"), raising=False)
    settings = Settings.create()
    assert settings.repo_root == app_dir.resolve()
    assert settings.bundle_root == bundle.resolve()
    assert settings.data_dir == app_dir.resolve() / "data"
    assert settings.accounts_file == settings.data_dir / "accounts.local.tsv"
    assert settings.worker_entry == bundle.resolve() / "packages" / "execution" / "worker" / "src" / "main.ts"
    assert settings.standard_actions_file == (bundle / "resources" / "action-library.json").resolve()
    home = tmp_path / "user-data"
    monkeypatch.setenv("TEST_ASSISTANT_HOME", str(home))
    user_settings = Settings.create()
    assert user_settings.repo_root == home.resolve()
    assert user_settings.bundle_root == bundle.resolve()
    assert user_settings.data_dir == home.resolve() / "data"
    assert user_settings.standard_actions_file == (bundle / "resources" / "action-library.json").resolve()


def test_allowed_domains_validation_and_saved_config_roundtrip(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    monkeypatch.delenv("TEST_ASSISTANT_ALLOWED_DOMAINS", raising=False)
    assert normalize_allowed_domain_pattern("gateway.example.test") == "https://gateway.example.test"
    assert normalize_allowed_domain_pattern(" https://API.Example.test:8443/ ") == "https://api.example.test"
    assert normalize_allowed_domain_pattern("http://[::1]:8765") == "http://[::1]"
    assert normalize_allowed_domain_pattern("https://*.example.test") == "https://*.example.test"
    assert normalize_allowed_domain_pattern("例子.测试") == "https://xn--fsqu00a.xn--0zwm56d"
    assert normalize_allowed_domains(("a.example.test", "https://A.example.test")) == ("https://a.example.test",)
    for bad in ("", "ftp://bad.example.test", "https://user:pass@bad.example.test", "https://bad.example.test/path", "https://bad.example.test?x=1", "*", "https://*.test", "https://*", 3):
        with pytest.raises(AllowedDomainsError):
            normalize_allowed_domain_pattern(bad)
    with pytest.raises(AllowedDomainsError):
        normalize_allowed_domains("https://ok.example.test")
    with pytest.raises(AllowedDomainsError):
        normalize_allowed_domains([f"https://a{i}.example.test" for i in range(65)])

    repo = tmp_path / "repo-allowed"
    repo.mkdir()
    config_path = repo / "config.local.json"
    config_path.write_text(json.dumps({"llm": {"model": "fake-model"}, "targetUrl": "https://old.example.test/a", "other": 1}), encoding="utf-8")
    update_target_config(repo, "https://new.example.test/app", allowed_domains=("API.Example.test", "https://*.example.test", "https://api.example.test"))
    saved = json.loads(config_path.read_text(encoding="utf-8"))
    assert saved["targetUrl"] == "https://new.example.test/app"
    assert saved["allowedDomains"] == ["https://api.example.test", "https://*.example.test"]
    assert saved["llm"] == {"model": "fake-model"} and saved["other"] == 1
    settings = Settings.create(repo_root=repo, data_dir=tmp_path / "data-allowed")
    assert settings.custom_allowed_domains == ("https://api.example.test", "https://*.example.test")
    for pattern in [*settings.custom_allowed_domains, "https://new.example.test"]:
        assert pattern in settings.allowed_domains
    assert "https://old.example.test" not in settings.allowed_domains

    monkeypatch.setenv("TEST_ASSISTANT_ALLOWED_DOMAINS", "https://env.example.test")
    merged = Settings.create(repo_root=repo, data_dir=tmp_path / "data-merged")
    assert merged.custom_allowed_domains == ("https://env.example.test", "https://api.example.test", "https://*.example.test")
    assert "https://env.example.test" in merged.allowed_domains
    monkeypatch.delenv("TEST_ASSISTANT_ALLOWED_DOMAINS")
    cli_extra = Settings.create(repo_root=repo, data_dir=tmp_path / "data-cli", allowed_domains=(*config_module.DEFAULT_ALLOWED_DOMAINS, "https://cli.example.test"))
    assert cli_extra.custom_allowed_domains[0] == "https://cli.example.test"
    assert "https://cli.example.test" in cli_extra.allowed_domains

    update_target_config(repo, "https://new.example.test/app", allowed_domains=())
    cleared = json.loads(config_path.read_text(encoding="utf-8"))
    assert "allowedDomains" not in cleared
    config_path.write_text(json.dumps({"targetUrl": "https://saved.example.test/app", "allowedDomains": ["https://ok.example.test", "ftp://bad.example.test", 5]}), encoding="utf-8")
    tolerant = Settings.create(repo_root=repo, data_dir=tmp_path / "data-tolerant")
    assert tolerant.custom_allowed_domains == ("https://ok.example.test",)
