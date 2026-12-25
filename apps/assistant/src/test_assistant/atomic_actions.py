"""Atomic browser actions collected from successful planner actions, sampled for random trajectories."""

from __future__ import annotations

import random
from typing import Any


def sample_atomic_actions(atoms: list[dict[str, Any]], count: int | None = None, rng: random.Random | random.SystemRandom | None = None) -> list[dict[str, Any]]:
    """Pick distinct atomic actions without replacement and return them in random order."""
    if not atoms:
        raise ValueError("动作库为空，没有可组合的原子动作")
    if count is None:
        count = len(atoms)
    if isinstance(count, bool) or not isinstance(count, int) or count < 1 or count > len(atoms):
        raise ValueError(f"抽取动作数必须是 1 到 {len(atoms)} 的整数")
    picker = rng if rng is not None else random.SystemRandom()
    return picker.sample(atoms, count)


def public_atomic_action(atom: dict[str, Any]) -> dict[str, Any]:
    """Safe library view: replay payloads, page expressions, selectors and fill values stay private."""
    return {
        "id": atom["id"],
        "action": atom["action"],
        "target": atom["target"],
        "title": atom["title"],
        "sourceRunId": atom.get("sourceRunId"),
        "successCount": atom.get("successCount", 1),
        "createdAt": atom.get("createdAt"),
        "lastSeenAt": atom.get("lastSeenAt"),
    }
