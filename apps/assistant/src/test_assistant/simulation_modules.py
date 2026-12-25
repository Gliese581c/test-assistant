"""Synthetic license-module catalog for the generic public read-only simulation snapshot."""
from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

MODULE_LIMITS: dict[str, int] = {"maxAccounts": 64, "maxConcurrencyTotal": 64}
LOGIN_GATE_LIMIT = 2
LOGIN_MAX_ATTEMPTS = 2
LOGIN_RETRY_BACKOFF_RANGE_MS = (2000, 5000)
RESIDENT_LOGIN_JITTER_MAX_MS = 300
RESIDENT_CALIBRATED_BATCHES = ("G0", "P0", "P1")

LICENSE_MODULES: list[dict[str, Any]] = [
    {"id": "module_a", "name": "模块 A", "order": 1},
    {"id": "module_b", "name": "模块 B", "order": 2},
    {"id": "module_c", "name": "模块 C", "order": 3},
    {"id": "module_d", "name": "模块 D", "order": 4},
]
MODULE_BY_ID: dict[str, dict[str, Any]] = {item["id"]: item for item in LICENSE_MODULES}
MODULE_ORDER: tuple[str, ...] = tuple(item["id"] for item in LICENSE_MODULES)

CALIBRATED_MACRO_IDS: frozenset[str] = frozenset(["ACT-0001", "ACT-0004", "ACT-0002", "ACT-0003", "ACT-0008", "ACT-0007", "ACT-0009", "ACT-0005", "ACT-0015", "ACT-0019", "ACT-0010", "ACT-0006", "ACT-0012", "ACT-0017", "ACT-0022", "ACT-0016", "ACT-0014", "ACT-0011", "ACT-0013", "ACT-0018", "ACT-0029", "ACT-0020", "ACT-0026", "ACT-0024", "ACT-0023", "ACT-0036", "ACT-0025", "ACT-0033", "ACT-0030", "ACT-0027", "ACT-0031", "ACT-0028", "ACT-0046", "ACT-0034", "ACT-0042", "ACT-0037", "ACT-0052", "ACT-0035", "ACT-0038", "ACT-0053", "ACT-0039", "ACT-0044", "ACT-0048", "ACT-0032", "ACT-0040", "ACT-0056", "ACT-0055", "ACT-0067", "ACT-0045", "ACT-0047"])

MACRO_MODULE: dict[str, dict[str, Any]] = {
    "ACT-0001": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0004": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0002": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0003": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0008": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0007": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0009": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0005": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0015": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0019": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0010": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0006": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0012": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0017": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0022": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0016": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0014": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0011": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0013": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0018": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0029": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0020": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0026": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0024": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0023": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0036": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0025": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0033": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0030": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0027": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0031": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0028": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0046": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0034": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "low", "mapped": False, "review": True},
    "ACT-0042": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0037": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0052": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0035": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0038": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0053": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0039": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0044": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0048": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0032": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0040": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0056": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0055": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0067": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0045": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0047": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0062": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0066": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0065": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0059": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0064": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0076": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0082": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0051": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0071": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0089": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0073": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0105": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0075": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0057": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0097": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0116": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0077": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0109": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0110": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0093": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0114": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0099": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0135": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0115": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0137": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0141": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0069": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0144": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0106": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0146": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0088": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0118": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0139": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0125": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0150": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0131": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0104": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "low", "mapped": False, "review": True},
    "ACT-0108": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0107": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0165": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0148": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0152": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0160": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0127": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0162": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0159": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0170": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0155": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0151": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0185": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0158": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0181": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0138": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0095": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0179": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0157": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0167": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0079": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0182": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "low", "mapped": False, "review": True},
    "ACT-0196": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0187": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0091": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "medium", "mapped": False, "review": True},
    "ACT-0220": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0190": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0178": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0120": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0112": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0200": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0224": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0174": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0169": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0136": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0188": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0249": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0255": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0268": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0203": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0269": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0192": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0277": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0290": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0214": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0153": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "medium", "mapped": False, "review": True},
    "ACT-0286": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0244": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0205": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0102": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0235": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0209": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0251": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0335": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0275": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0344": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0375": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0308": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0345": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0376": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0377": {"moduleId": "module_b", "moduleCode": "module_b", "moduleName": "模块 B", "confidence": "high", "mapped": True, "review": False},
    "ACT-0128": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0364": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0274": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "low", "mapped": False, "review": True},
    "ACT-0295": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0357": {"moduleId": "module_c", "moduleCode": "module_c", "moduleName": "模块 C", "confidence": "high", "mapped": True, "review": False},
    "ACT-0264": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
    "ACT-0265": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0284": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0327": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0215": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0395": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0411": {"moduleId": "module_d", "moduleCode": "module_d", "moduleName": "模块 D", "confidence": "high", "mapped": True, "review": False},
    "ACT-0412": {"moduleId": "module_a", "moduleCode": "module_a", "moduleName": "模块 A", "confidence": "high", "mapped": True, "review": False},
}

def _macro_id(macro: Any) -> str | None:
    if isinstance(macro, str):
        return macro
    if isinstance(macro, Mapping):
        value = macro.get("id")
        return value if isinstance(value, str) else None
    return None

def macro_module(macro_id: Any) -> dict[str, Any] | None:
    """Return the module assignment for a READONLY macro id, or None when unknown."""
    if not isinstance(macro_id, str):
        return None
    info = MACRO_MODULE.get(macro_id)
    return dict(info) if info is not None else None

def module_info(module_id: Any) -> dict[str, Any] | None:
    if not isinstance(module_id, str):
        return None
    info = MODULE_BY_ID.get(module_id)
    return dict(info) if info is not None else None

def module_name(module_id: str) -> str:
    return str(MODULE_BY_ID[module_id]["name"])

def is_calibrated(macro_id: str) -> bool:
    """Resident only accepts calibrated G0/P0/P1 macros (P2 stays daily-only)."""
    return isinstance(macro_id, str) and macro_id in CALIBRATED_MACRO_IDS

def module_counts(readonly_macros: Iterable[Any]) -> dict[str, int]:
    """Count macros per module id in page order; includes review-suggested macros."""
    counts = {mid: 0 for mid in MODULE_ORDER}
    for macro in readonly_macros:
        info = MACRO_MODULE.get(_macro_id(macro) or "")
        if info is not None:
            counts[str(info["moduleId"])] += 1
    return counts

def module_macro_ids(readonly_macros: Iterable[Any], *, calibrated: bool = False) -> dict[str, list[str]]:
    """Group macro ids by module id in catalog order; calibrated excludes P2 only."""
    result: dict[str, list[str]] = {mid: [] for mid in MODULE_ORDER}
    for macro in readonly_macros:
        mid = _macro_id(macro)
        info = MACRO_MODULE.get(mid or "")
        if mid is None or info is None:
            continue
        batch = macro.get("batch") if isinstance(macro, Mapping) else None
        if calibrated and batch == "P2":
            continue
        result[str(info["moduleId"])].append(mid)
    return result

def review_macro_ids(readonly_macros: Iterable[Any] | None = None) -> list[str]:
    """Macro ids whose module assignment is only a review suggestion."""
    if readonly_macros is None:
        return [mid for mid, info in MACRO_MODULE.items() if info.get("review")]
    result: list[str] = []
    for macro in readonly_macros:
        mid = _macro_id(macro)
        if mid is not None and MACRO_MODULE.get(mid, {}).get("review"):
            result.append(mid)
    return result
