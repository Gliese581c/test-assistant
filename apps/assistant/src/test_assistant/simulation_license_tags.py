"""Read license markers from the canonical action library for the macro catalog."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def load_license_tag_index(path: Path | str | None) -> dict[str, dict[str, Any]]:
    """Return action_id -> license fields; a missing or stale source degrades to untagged macros."""
    if not path:
        return {}
    try:
        payload = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return {}
    actions = payload.get("actions") if isinstance(payload, dict) else None
    if not isinstance(actions, list):
        return {}
    index: dict[str, dict[str, Any]] = {}
    for action in actions:
        if not isinstance(action, dict):
            continue
        action_id = action.get("action_id")
        tags = action.get("license_tags", [])
        status = action.get("license_tag_status", "")
        if not isinstance(action_id, str) or not isinstance(tags, list) or any(not isinstance(tag, str) for tag in tags):
            continue
        index[action_id] = {"licenseTags": list(tags), "licenseTagStatus": status if isinstance(status, str) else ""}
    return index
