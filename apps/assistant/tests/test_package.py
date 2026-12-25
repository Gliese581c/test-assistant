"""Smoke checks for the Python application package skeleton."""

from test_assistant import __version__


def test_package_is_importable_with_manifest_version() -> None:
    assert __version__ == "0.2.0"
