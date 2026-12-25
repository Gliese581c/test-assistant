from __future__ import annotations

import pytest

from test_assistant.config import DEFAULT_TARGET_URL, Settings, target_domain_pattern, validate_target_url


def test_target_url_is_configurable_and_adds_its_origin_to_allowed_domains(tmp_path, monkeypatch) -> None:
    monkeypatch.delenv("TEST_ASSISTANT_TARGET_URL", raising=False)
    default = Settings.create(data_dir=tmp_path / "default")
    assert default.target_url == DEFAULT_TARGET_URL
    assert target_domain_pattern(default.target_url) == "https://app.example.invalid"
    assert "https://app.example.invalid" in default.allowed_domains

    custom = Settings.create(data_dir=tmp_path / "custom", target_url="https://app.example.invalid/index?from=test#top")
    assert custom.target_url == "https://app.example.invalid/index?from=test#top"
    assert "https://app.example.invalid" in custom.allowed_domains
    assert "http://127.0.0.1:*" in custom.allowed_domains

    monkeypatch.setenv("TEST_ASSISTANT_TARGET_URL", "http://127.0.0.1:9000/app")
    from_env = Settings.create(data_dir=tmp_path / "env")
    assert from_env.target_url == "http://127.0.0.1:9000/app"
    assert "http://127.0.0.1" in from_env.allowed_domains

    override = Settings.create(data_dir=tmp_path / "override", target_url="https://other.example/form")
    assert override.target_url == "https://other.example/form"
    assert "https://other.example" in override.allowed_domains
    assert "https://app.example.invalid" not in override.allowed_domains


def test_login_defaults_can_be_overridden_or_disabled() -> None:
    default = Settings.create(data_dir=None, login=None)
    assert default.login is not None
    assert default.login["usernameSelector"] == 'input[placeholder="请输入账号"]'
    assert default.login["passwordSelector"] == 'input[placeholder="请输入密码"]'
    assert default.login["submitSelector"] == 'button[type="submit"]'
    assert default.login["successPathExcludes"] == "/login"
    assert default.login["timeoutMs"] == 30000

    custom = Settings.create(data_dir=None, login='{"usernameSelector":"#u","passwordSelector":"#p","submitSelector":"#go","successPathExcludes":"/signin","timeoutMs":5000}')
    assert custom.login == {"usernameSelector": "#u", "passwordSelector": "#p", "submitSelector": "#go", "successPathExcludes": "/signin", "timeoutMs": 5000}
    disabled = Settings.create(data_dir=None, login="off")
    assert disabled.login is None
    import pytest
    for bad in ('[]', '{"usernameSelector":""}', '{"timeoutMs":50}', '{"timeoutMs":true}', '{"successPathExcludes":""}'):
        with pytest.raises(ValueError):
            Settings.create(data_dir=None, login=bad)


def test_target_url_rejects_invalid_or_embedded_credentials() -> None:
    assert validate_target_url("https://app.example.invalid/index") == "https://app.example.invalid/index"
    for bad in ("", "app.example.invalid", "ftp://app.example.invalid/x", "https://user:pass@app.example.invalid/x", "https:///missing-host"):
        with pytest.raises(ValueError):
            validate_target_url(bad)
    with pytest.raises(ValueError):
        Settings.create(data_dir=None, target_url="javascript:alert(1)")


def test_frozen_settings_use_bundled_worker_runtime_and_resources(tmp_path, monkeypatch) -> None:
    import sys
    for key in ("TEST_ASSISTANT_DATA_DIR", "TEST_ASSISTANT_ACCOUNTS_FILE", "TEST_ASSISTANT_STANDARD_ACTIONS_FILE", "TEST_ASSISTANT_SIM_PROFILE_FILE"):
        monkeypatch.delenv(key, raising=False)
    app_dir = tmp_path / "portable"
    app_dir.mkdir()
    bundle = tmp_path / "bundle"
    (bundle / "runtime").mkdir(parents=True)
    (bundle / "runtime" / "node.exe").write_text("", encoding="utf-8")
    (bundle / "resources").mkdir()
    (bundle / "resources" / "action-library.json").write_text("{}", encoding="utf-8")
    (bundle / "resources" / "profile-sample.xlsx").write_bytes(b"")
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
    assert settings.simulation_profiles_file == (bundle / "resources" / "profile-sample.xlsx").resolve()
    home = tmp_path / "user-data"
    monkeypatch.setenv("TEST_ASSISTANT_HOME", str(home))
    user_settings = Settings.create()
    assert user_settings.repo_root == home.resolve()
    assert user_settings.bundle_root == bundle.resolve()
    assert user_settings.data_dir == home.resolve() / "data"
    assert user_settings.standard_actions_file == (bundle / "resources" / "action-library.json").resolve()
