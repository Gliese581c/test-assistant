"""PyInstaller entry point for the frozen Windows executable."""

from __future__ import annotations

from test_assistant.cli import main


if __name__ == "__main__":
    raise SystemExit(main())
