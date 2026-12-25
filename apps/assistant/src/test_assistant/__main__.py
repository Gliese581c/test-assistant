"""Allow running with python -m test_assistant."""

from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
