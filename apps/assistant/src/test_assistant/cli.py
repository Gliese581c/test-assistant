"""Command-line entry point for the local operation MVP console."""

from __future__ import annotations

import argparse
import logging
import sys
from pathlib import Path

from .config import Settings
from .server import create_server
from .worker_client import WorkerCallError


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="operation-mvp", description="Local multi-user browser operation MVP")
    parser.add_argument("--host", default="127.0.0.1", help="loopback host (default: 127.0.0.1)")
    parser.add_argument("--port", type=int, default=8765, help="port; 0 picks a free port (default: 8765)")
    parser.add_argument("--data-dir", type=Path, default=None, help="runtime data directory (default: <repo>/.test-assistant)")
    parser.add_argument("--accounts", type=Path, default=None, help="CSV/TSV account roster file (default: <data-dir>/accounts.local.tsv)")
    parser.add_argument("--target-url", default=None, help="target system URL; its origin is added to allowed domains (default: env TEST_ASSISTANT_TARGET_URL or https://app.example.invalid/index)")
    parser.add_argument("--dwell", default=None, help="JSON dwell policy or off (default: uniform 800-2500 ms; env TEST_ASSISTANT_DWELL)")
    parser.add_argument("--login", default=None, help="JSON login selectors or off (default matches 目标系统 placeholders; env TEST_ASSISTANT_LOGIN)")
    parser.add_argument("--max-browsers", type=int, default=None, help="maximum concurrent browser sessions (default: 2 or TEST_ASSISTANT_MAX_BROWSERS)")
    parser.add_argument("--allowed-domains", default=None, help="comma-separated domain patterns in addition to local loopback defaults")
    parser.add_argument("--verbose", action="store_true", help="enable debug logging")
    parser.add_argument("--headed", action="store_true", help="show real Chrome windows instead of headless (debugging/demo)")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", stream=sys.stderr)
    allowed = None
    if args.allowed_domains:
        extra = tuple(item.strip() for item in args.allowed_domains.split(",") if item.strip())
        allowed = tuple(dict.fromkeys(("http://127.0.0.1:*", "http://localhost:*", *extra)))
    try:
        settings = Settings.create(host=args.host, port=args.port, data_dir=args.data_dir, max_browsers=args.max_browsers, allowed_domains=allowed, accounts_file=args.accounts, target_url=args.target_url, headless=not args.headed, dwell=args.dwell, login=args.login)
        logging.getLogger("test_assistant.cli").info("starting test-assistant data_dir=%s target=%s headless=%s", settings.data_dir, settings.target_url, settings.headless)
        server, app = create_server(settings)
    except (ValueError, OSError, WorkerCallError) as error:
        print(f"Startup failed: {error}", file=sys.stderr, flush=True)
        return 2
    print(f"Operation MVP is running at {app.base_url}", flush=True)
    print("Press Ctrl+C to stop. Runtime data: " + str(settings.data_dir), flush=True)
    try:
        server.serve_forever(poll_interval=0.2)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        app.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
