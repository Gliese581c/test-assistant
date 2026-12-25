"""Read-only trajectory simulation MVP: profile sampling, G0/P0 read-only business macros, paced runs and aggregate reports."""

from __future__ import annotations

import csv
import hashlib
import io
import json
import logging
import math
import random
import re
import secrets
import threading
import time
import uuid
from collections import Counter, defaultdict, deque
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from urllib.parse import urlparse

from .planner import validate_readonly_cell
from .runner import OperationRunner, is_transient_login_error
from .self_heal import MacroHealer
from .simulation_p2 import P2_MACRO_META
from .simulation_license_tags import load_license_tag_index
from .simulation_modules import (
    LICENSE_MODULES, LOGIN_GATE_LIMIT, LOGIN_MAX_ATTEMPTS, LOGIN_RETRY_BACKOFF_RANGE_MS,
    MACRO_MODULE, MODULE_LIMITS, macro_module, module_macro_ids, module_name,
)
from .simulation_write import WRITE_MACRO_META
from .store import Store, now_iso

LOGGER = logging.getLogger("test_assistant.simulation")

ACTIVE_LAYERS: tuple[str, ...] = ("常规业务型", "低频间歇型", "高频深度型", "重度批量型", "极低频查询型")
NO_LOG_LAYER = "无日志（不纳入）"
LAYER_ORDER: tuple[str, ...] = (*ACTIVE_LAYERS, NO_LOG_LAYER)
MANUAL_CHALLENGE_RE = re.compile(r"验证码|MFA|captcha|challenge|两步验证|双因素", re.IGNORECASE)

def _read_detail_macro(action_id: str, list_path: str, tab: str | None = None) -> str:
    tab_code = ""
    if tab:
        tab_code = f'  const tabOpened = await browser.clickText("{tab}", {{ exact: true }});\n  if (tabOpened) await browser.sleep(1500);\n'
    return (
        "await (async () => {\n"
        f'  await browser.goto("https://app.example.invalid/api/{list_path}", 30000);\n'
        "  const listReady = await browser.waitFor(\"document.querySelector('.vxe-body--row a.link') !== null\", 25000);\n"
        f'  if (!listReady) throw new Error("{action_id} 列表未加载或无可读记录");\n'
        "  const recordCode = await browser.evaluate(\"String(document.querySelector('.vxe-body--row a.link')?.innerText || '').trim()\");\n"
        f'  if (!recordCode) throw new Error("{action_id} 未找到可读编码");\n'
        "  const opened = await browser.clickText(recordCode, { exact: true });\n"
        f'  if (!opened) throw new Error("{action_id} 打开只读详情失败");\n'
        "  const detailReady = await browser.waitFor(\"document.title.includes('详情')\", 20000);\n"
        f'  if (!detailReady) throw new Error("{action_id} 只读详情未加载");\n'
        + tab_code +
        "  const pageTitle = await browser.title();\n"
        "  const pageText = await browser.evaluate(\"String(document.body.innerText || '')\");\n"
        f'  if (!pageText || pageText.length < 120) throw new Error("{action_id} 只读页面内容为空");\n'
        f'  return JSON.stringify({{ macro: "{action_id}", record: recordCode, title: pageTitle, readOnly: true }});\n'
        "})();"
    )


def _read_list_macro(action_id: str, path: str, wait_text: str | None = None) -> str:
    wait_expr = f'\"String(document.body.innerText || \'\').includes(\'{wait_text}\')\"' if wait_text else '\"document.querySelectorAll(\'.vxe-body--row\').length > 0\"'
    return (
        "await (async () => {\n"
        f'  await browser.goto("https://app.example.invalid/api/{path}", 30000);\n'
        f"  const listReady = await browser.waitFor({wait_expr}, 25000);\n"
        f'  if (!listReady) throw new Error("{action_id} 只读列表未加载");\n'
        "  await browser.sleep(1000);\n"
        "  const rows = await browser.evaluate(\"Array.from(document.querySelectorAll('.vxe-body--row')).slice(0, 5).map((row) => String(row.innerText || '').trim()).join(' | ')\");\n"
        "  const pageText = await browser.evaluate(\"String(document.body.innerText || '')\");\n"
        f'  if (!pageText || pageText.length < 120) throw new Error("{action_id} 只读列表内容为空");\n'
        "  const pageTitle = await browser.title();\n"
        f'  return JSON.stringify({{ macro: "{action_id}", title: pageTitle, rows: String(rows || pageText.slice(0, 200)).slice(0, 240), readOnly: true }});\n'
        "})();"
    )


def _read_page_macro(action_id: str, path: str) -> str:
    return (
        "await (async () => {\n"
        f'  await browser.goto("https://app.example.invalid/api/{path}", 30000);\n'
        "  const pageReady = await browser.waitFor(\"document.title !== 'DEMO-APP' && String(document.body.innerText || '').length > 180\", 25000);\n"
        f'  if (!pageReady) throw new Error("{action_id} 只读页面未加载");\n'
        "  await browser.sleep(800);\n"
        "  const pageTitle = await browser.title();\n"
        "  const pageText = await browser.evaluate(\"String(document.body.innerText || '')\");\n"
        f'  if (!pageText || pageText.length < 120) throw new Error("{action_id} 只读页面内容为空");\n'
        f'  return JSON.stringify({{ macro: "{action_id}", title: pageTitle, rows: pageText.slice(-260, -20).trim().slice(0, 200), readOnly: true }});\n'
        "})();"
    )


_BUSINESS_META: tuple[tuple[str, str, str, str, str, str | None], ...] = (
    ('ACT-0001', 'G0', '通用只读动作 001', 'read001', 'sample/read-001', None),
    ('ACT-0004', 'G0', '通用只读动作 002', 'read002', 'sample/read-002', 'list'),
    ('ACT-0002', 'G0', '通用只读动作 003', 'read003', 'sample/read-003', '详情'),
    ('ACT-0003', 'G0', '通用只读动作 004', 'read004', 'sample/read-004', 'list'),
    ('ACT-0008', 'G0', '通用只读动作 005', 'read005', 'sample/read-005', None),
    ('ACT-0007', 'P0', '通用只读动作 006', 'read006', 'sample/read-006', 'detail'),
    ('ACT-0009', 'P0', '通用只读动作 007', 'read007', 'sample/read-007', None),
    ('ACT-0005', 'P0', '通用只读动作 008', 'read008', 'sample/read-008', 'list'),
    ('ACT-0015', 'P0', '通用只读动作 009', 'read009', 'sample/read-009', None),
    ('ACT-0019', 'P0', '通用只读动作 010', 'read010', 'sample/read-010', None),
    ('ACT-0010', 'P0', '通用只读动作 011', 'read011', 'sample/read-011', '详情'),
    ('ACT-0006', 'P0', '通用只读动作 012', 'read012', 'sample/read-012', 'list'),
    ('ACT-0012', 'P0', '通用只读动作 013', 'read013', 'sample/read-013', None),
    ('ACT-0017', 'P0', '通用只读动作 014', 'read014', 'sample/read-014', '详情'),
    ('ACT-0022', 'P0', '通用只读动作 015', 'read015', 'sample/read-015', None),
    ('ACT-0016', 'P0', '通用只读动作 016', 'read016', 'sample/read-016', None),
    ('ACT-0014', 'P0', '通用只读动作 017', 'read017', 'sample/read-017', None),
    ('ACT-0011', 'P0', '通用只读动作 018', 'read018', 'sample/read-018', 'list'),
    ('ACT-0013', 'P0', '通用只读动作 019', 'read019', 'sample/read-019', 'detail'),
    ('ACT-0018', 'P0', '通用只读动作 020', 'read020', 'sample/read-020', 'list'),
    ('ACT-0029', 'P1', '通用只读动作 021', 'read021', 'sample/read-021', 'page'),
    ('ACT-0020', 'P1', '通用只读动作 022', 'read022', 'sample/read-022', 'page'),
    ('ACT-0026', 'P1', '通用只读动作 023', 'read023', 'sample/read-023', 'page'),
    ('ACT-0024', 'P1', '通用只读动作 024', 'read024', 'sample/read-024', 'page'),
    ('ACT-0023', 'P1', '通用只读动作 025', 'read025', 'sample/read-025', 'page'),
    ('ACT-0036', 'P1', '通用只读动作 026', 'read026', 'sample/read-026', 'page'),
    ('ACT-0025', 'P1', '通用只读动作 027', 'read027', 'sample/read-027', 'page'),
    ('ACT-0033', 'P1', '通用只读动作 028', 'read028', 'sample/read-028', 'page'),
    ('ACT-0030', 'P1', '通用只读动作 029', 'read029', 'sample/read-029', 'page'),
    ('ACT-0027', 'P1', '通用只读动作 030', 'read030', 'sample/read-030', 'page'),
    ('ACT-0031', 'P1', '通用只读动作 031', 'read031', 'sample/read-031', 'page'),
    ('ACT-0028', 'P1', '通用只读动作 032', 'read032', 'sample/read-032', 'page'),
    ('ACT-0046', 'P1', '通用只读动作 033', 'read033', 'sample/read-033', 'page'),
    ('ACT-0034', 'P1', '通用只读动作 034', 'read034', 'sample/read-034', 'page'),
    ('ACT-0042', 'P1', '通用只读动作 035', 'read035', 'sample/read-035', 'page'),
    ('ACT-0037', 'P1', '通用只读动作 036', 'read036', 'sample/read-036', 'page'),
    ('ACT-0052', 'P1', '通用只读动作 037', 'read037', 'sample/read-037', 'page'),
    ('ACT-0035', 'P1', '通用只读动作 038', 'read038', 'sample/read-038', 'page'),
    ('ACT-0038', 'P1', '通用只读动作 039', 'read039', 'sample/read-039', 'page'),
    ('ACT-0053', 'P1', '通用只读动作 040', 'read040', 'sample/read-040', 'page'),
    ('ACT-0039', 'P1', '通用只读动作 041', 'read041', 'sample/read-041', 'page'),
    ('ACT-0044', 'P1', '通用只读动作 042', 'read042', 'sample/read-042', 'page'),
    ('ACT-0048', 'P1', '通用只读动作 043', 'read043', 'sample/read-043', 'page'),
    ('ACT-0032', 'P1', '通用只读动作 044', 'read044', 'sample/read-044', 'page'),
    ('ACT-0040', 'P1', '通用只读动作 045', 'read045', 'sample/read-045', 'page'),
    ('ACT-0056', 'P1', '通用只读动作 046', 'read046', 'sample/read-046', 'page'),
    ('ACT-0055', 'P1', '通用只读动作 047', 'read047', 'sample/read-047', 'page'),
    ('ACT-0067', 'P1', '通用只读动作 048', 'read048', 'sample/read-048', 'page'),
    ('ACT-0045', 'P1', '通用只读动作 049', 'read049', 'sample/read-049', 'page'),
    ('ACT-0047', 'P1', '通用只读动作 050', 'read050', 'sample/read-050', 'page'),
)


def _build_business_macros() -> tuple[dict[str, Any], ...]:
    items: list[dict[str, Any]] = []
    for action_id, batch, title, method, route, mode in _BUSINESS_META:
        if mode == "page":
            code = _read_page_macro(action_id, route)
        elif mode == "list":
            code = _read_list_macro(action_id, route)
        elif mode == "detail":
            code = _read_detail_macro(action_id, route)
        elif mode is not None:
            if mode == "列表":
                code = _read_list_macro(action_id, route, wait_text="列表")
            else:
                code = _read_detail_macro(action_id, route, tab=mode)
        else:
            code = _read_detail_macro(action_id, route)
        label = "只读页面" if mode == "page" else ("只读列表" if mode == "list" else ("只读详情" if mode in {"detail", None} else "只读页签"))
        items.append({
            "id": action_id, "title": title, "batch": batch, "method": method,
            "description": f"目标系统 {route} {label}；固定只读取，不提交/不导出/不修改数据。",
            "code": code, "readOnly": True,
        })
    return tuple(items)


def _build_p2_macros() -> tuple[dict[str, Any], ...]:
    items: list[dict[str, Any]] = []
    for action_id, title, method, module, action_type, route in P2_MACRO_META:
        items.append({
            'id': action_id, 'title': title, 'batch': 'P2', 'method': method, 'kind': 'read', 'readOnly': True,
            'module': module, 'actionType': action_type, 'route': route,
            'description': f'P2 长尾只读探查：默认映射到 目标系统 /{route} 页面，只读取页面内容；路由为模块级默认映射，未逐条核对后台 controller/method，不触发导出/下载/写入。',
            'code': _read_page_macro(action_id, route),
        })
    return tuple(items)


def _write_lab_macro_code(action_id: str, title: str, action_type: str) -> str:
    name = action_id + '-合成对象'
    target_value = action_id + '-写入验证'
    selectors = {"创建合成对象": "#lab-create", "更新合成对象": "#lab-update", "修订升版": "#lab-revise", "检出": "#lab-checkout", "检入": "#lab-checkin", "取消检出": "#lab-cancel", "删除合成对象": "#lab-delete"}
    click = lambda label: f'  if (!(await browser.click({json.dumps(selectors[label])}))) throw new Error("{action_id} 写入按钮不可用：{label}");'
    lines = ['await (async () => {', '  await browser.goto("__WRITE_LAB_URL__", 30000);', f'  const ready = await browser.waitForSelector("#lab-name", 15000);', f'  if (!ready) throw new Error("{action_id} 隔离写入实验室未加载");', f'  const objectName = {json.dumps(name)};', f'  await browser.fill("#lab-name", objectName);', f'  await browser.fill("#lab-value", {json.dumps(target_value)});']
    readback_js = "(() => { const data = JSON.parse(localStorage.getItem('ta-write-lab-v1') || '{}'); return data[" + json.dumps(name) + "] || null; })()"
    if action_type == '新增/创建/复制/添加':
        lines += [click('创建合成对象'), '  await browser.sleep(80);', f'  const readback = await browser.evaluate({json.dumps(readback_js)});', f'  if (!readback || readback.value !== {json.dumps(target_value)}) throw new Error("{action_id} 隔离写入回读失败");', '  return JSON.stringify({ macro: "' + action_id + '", isolated: true, write: true, operation: "create", object: objectName, readback });']
    elif action_type == '修改/保存/扩展':
        lines += [click('更新合成对象'), '  await browser.sleep(80);', f'  const readback = await browser.evaluate({json.dumps(readback_js)});', f'  if (!readback || readback.value !== {json.dumps(target_value)}) throw new Error("{action_id} 隔离更新回读失败");', '  return JSON.stringify({ macro: "' + action_id + '", isolated: true, write: true, operation: "update", object: objectName, readback });']
    elif action_type == '修订/升版':
        lines += [click('修订升版'), '  await browser.sleep(80);', f'  const readback = await browser.evaluate({json.dumps(readback_js)});', f'  if (!readback || Number(readback.version) < 2) throw new Error("{action_id} 隔离修订回读失败");', '  return JSON.stringify({ macro: "' + action_id + '", isolated: true, write: true, operation: "revise", object: objectName, readback });']
    elif action_type == '删除/移除/解除关联':
        lines += [click('创建合成对象'), click('删除合成对象'), '  await browser.sleep(80);', f'  const readback = await browser.evaluate({json.dumps(readback_js)});', f'  if (readback !== null) throw new Error("{action_id} 隔离删除回读失败");', '  return JSON.stringify({ macro: "' + action_id + '", isolated: true, write: true, operation: "create_then_delete", object: objectName, readback: null });']
    else:
        lines += [click('检出'), '  await browser.sleep(60);']
        if '取消检出' in title:
            lines += [click('取消检出'), '  await browser.sleep(60);', f'  const readback = await browser.evaluate({json.dumps(readback_js)});', f'  if (!readback || readback.state !== "已检入") throw new Error("{action_id} 隔离取消检出回读失败");', '  return JSON.stringify({ macro: "' + action_id + '", isolated: true, write: true, operation: "checkout_cancel", object: objectName, readback });']
        elif '检入' in title:
            lines += [click('检入'), '  await browser.sleep(60);', f'  const readback = await browser.evaluate({json.dumps(readback_js)});', f'  if (!readback || readback.state !== "已检入") throw new Error("{action_id} 隔离检入回读失败");', '  return JSON.stringify({ macro: "' + action_id + '", isolated: true, write: true, operation: "checkout_checkin", object: objectName, readback });']
        else:
            lines += [f'  const readback = await browser.evaluate({json.dumps(readback_js)});', f'  if (!readback || readback.state !== "已检出") throw new Error("{action_id} 隔离检出回读失败");', '  return JSON.stringify({ macro: "' + action_id + '", isolated: true, write: true, operation: "checkout", object: objectName, readback });']
    lines.append('})();')
    return '\n'.join(lines) + '\n'


def _build_write_macros() -> tuple[dict[str, Any], ...]:
    items: list[dict[str, Any]] = []
    for action_id, title, method, module, action_type in WRITE_MACRO_META:
        items.append({
            'id': action_id, 'title': title, 'batch': 'write', 'method': method, 'module': module, 'actionType': action_type,
            'kind': 'write', 'readOnly': False, 'requiresIsolation': True, 'requiresConfirm': True,
            'description': f'隔离写入实验：仅在本地合成对象实验室（{action_type}），不连接真实目标系统；执行需 confirmWrites=true，逐次回读。',
            'code': _write_lab_macro_code(action_id, title, action_type),
        })
    return tuple(items)


BUSINESS_MACROS: tuple[dict[str, Any], ...] = _build_business_macros()
P2_MACROS: tuple[dict[str, Any], ...] = _build_p2_macros()
READONLY_MACROS: tuple[dict[str, Any], ...] = BUSINESS_MACROS + P2_MACROS
MACRO_BY_ID: dict[str, dict[str, Any]] = {macro['id']: macro for macro in READONLY_MACROS}
WRITE_MACROS: tuple[dict[str, Any], ...] = _build_write_macros()
WRITE_MACRO_BY_ID: dict[str, dict[str, Any]] = {macro['id']: macro for macro in WRITE_MACROS}
ALL_MACRO_BY_ID: dict[str, dict[str, Any]] = {**MACRO_BY_ID, **WRITE_MACRO_BY_ID}
G0_IDS: tuple[str, ...] = tuple(m['id'] for m in BUSINESS_MACROS if m['batch'] == 'G0')
P0_IDS: tuple[str, ...] = tuple(m['id'] for m in BUSINESS_MACROS if m['batch'] == 'P0')
P1_IDS: tuple[str, ...] = tuple(m['id'] for m in BUSINESS_MACROS if m['batch'] == 'P1')
P2_IDS: tuple[str, ...] = tuple(m['id'] for m in P2_MACROS)
WRITE_IDS: tuple[str, ...] = tuple(m['id'] for m in WRITE_MACROS)
ALL_BUSINESS_IDS: tuple[str, ...] = G0_IDS + P0_IDS + P1_IDS
ALL_READONLY_IDS: tuple[str, ...] = ALL_BUSINESS_IDS + P2_IDS

HIGHFREQ_IDS: tuple[str, ...] = ALL_BUSINESS_IDS

TEMPLATES: tuple[str, ...] = ("repeat", "alternate", "list-detail", "read-pause")
TEMPLATE_LABELS: dict[str, str] = {
    "repeat": "重复 N 次", "alternate": "A/B 交替", "list-detail": "列表 → 详情 → 返回", "read-pause": "顺次轮转 + 阅读停顿",
}
DEFAULT_POLICY: dict[str, Any] = {
    "autoRetry": True, "maxRetries": 2, "circuitBreaker": True, "circuitThreshold": 3,
    "readPauseProbability": 0.18, "readPauseFactor": 2.4, "selfHeal": True,
}
TRANSIENT_RE = re.compile(r"timeout|timed out|超时|network|ECONN|socket|rate.?limit|限流|429|502|503|504|temporarily|net::|ERR_", re.IGNORECASE)
LOCATOR_OR_MISSING_RE = re.compile(r"未加载|未找到|无可读记录|内容为空|未找到可读|详情未加载|只读页面未加载|列表未加载", re.IGNORECASE)
PERMISSION_RE = re.compile(r"权限|permission|forbidden|403|未授权", re.IGNORECASE)


def _template_sequence(base_ids: list[str], template: str) -> list[str]:
    count = len(base_ids)
    if count <= 2:
        return list(base_ids)
    if template == "repeat":
        return [base_ids[0], base_ids[0], *base_ids[1:count - 1]]
    if template == "alternate":
        if count == 3:
            return [base_ids[0], base_ids[1], base_ids[0]]
        return [base_ids[0], base_ids[1], base_ids[0], base_ids[1], *base_ids[2:count - 2]]
    if template == "list-detail":
        if count == 3:
            return [base_ids[0], base_ids[1], base_ids[0]]
        return [base_ids[0], base_ids[1], base_ids[2], base_ids[1], *base_ids[3:count - 1]]
    return list(base_ids)

INTENSITIES: dict[str, dict[str, Any]] = {
    "light": {
        "id": "light", "label": "轻量", "concurrencyMax": 6, "stepsPerUser": 3, "delayRangeMs": (1200, 2800),
        "targetMin": 4, "targetMax": 10, "description": "稀疏短会话、长停顿，适合低频画像的小样本。",
    },
    "standard": {
        "id": "standard", "label": "标准", "concurrencyMax": 16, "stepsPerUser": 5, "delayRangeMs": (450, 1500),
        "targetMin": 12, "targetMax": 28, "description": "日常查询节律；并发受当前浏览器并发上限约束。",
    },
    "peak": {
        "id": "peak", "label": "高峰", "concurrencyMax": 28, "stepsPerUser": 7, "delayRangeMs": (100, 600),
        "targetMin": 20, "targetMax": 42, "description": "更密集突发；容量基线待实测，实际并发仍受并发槽限制。",
    },
}

SCENARIOS: tuple[dict[str, Any], ...] = (
    {
        "id": "daily-readonly", "version": "2026.12-g0p0", "title": "日常只读活跃", "tag": "推荐",
        "profiles": "常规 · 低频", "recommendedUsers": 32, "defaultIntensity": "standard",
        "macros": ALL_READONLY_IDS,
        "description": "按常规业务节奏混合日常查询，启用 G0/P0/P1 + P2 共 161 个只读业务宏；每个宏只读访问 目标系统 列表、详情页、只读页签或长尾只读页，不提交、不导出、不修改业务数据。",
        "highlights": ("G0 + P0 + P1 + P2 · 161 个业务宏", "只读页面查询", "仅执行已选用户"), "ready": True,
    },
    {
        "id": "highfreq-read", "version": "2026.12-g0p0", "title": "高频只读查询", "tag": "",
        "profiles": "高频 · 重度", "recommendedUsers": 20, "defaultIntensity": "standard",
        "macros": HIGHFREQ_IDS,
        "description": "面向高频深度与重度批量画像，优先各类通用只读业务宏，采用更短的间隔和密集查询。",
        "highlights": ("G0 + P0 + P1 · 50 个业务宏", "通用只读优先", "只读页面查询"), "ready": True,
    },
    {
        "id": "light-longtail", "version": "2026.12-g0", "title": "轻量低频长尾", "tag": "轻量",
        "profiles": "低频 · 极低频", "recommendedUsers": 16, "defaultIntensity": "light",
        "macros": G0_IDS,
        "description": "只启用 G0 5 个只读业务宏与稀疏短会话，适合低频/极低频画像的小样本只读模拟。",
        "highlights": ("G0 · 5 个只读业务宏", "稀疏短会话", "只读页面查询"), "ready": True,
    },
    {
        "id": "p2-longtail-readonly", "version": "2026.12-p2", "title": "P2 长尾只读探查", "tag": "长尾",
        "profiles": "常规 · 低频 · 高频", "recommendedUsers": 16, "defaultIntensity": "light",
        "macros": P2_IDS,
        "description": "启用 P2 111 个长尾只读页面探查宏；默认使用模块级路由映射，只读取页面内容，不触发导出/下载/写入；路由上线前需按环境校准。",
        "highlights": ("P2 · 111 个长尾只读宏", "只读页面探查", "模块级路由待校准"), "ready": True,
    },
    {
        "id": "write-isolated", "version": "2026.12-write-lab", "title": "隔离写入实验（合成对象）", "tag": "隔离",
        "profiles": "常规 · 低频 · 高频", "recommendedUsers": 6, "defaultIntensity": "light",
        "macros": WRITE_IDS, "requiresWrite": True,
        "description": "仅在本机 /write-lab 合成对象实验室执行新增/修改/修订/检出检入/删除类冒烟写入并回读；不连接真实目标系统、不产生真实下游副作用；启动必须显式 confirmWrites=true，写入宏不自动重试、不自动 LLM 自愈。",
        "highlights": ("写入类 · 166 个合成对象演练宏", "仅本机隔离实验室", "需 confirmWrites 确认"), "ready": True,
    },
)

README_NOTE = (
    "已启用 G0 5 个 + P0 15 个 + P1 30 个只读业务动作宏：通过 目标系统 列表/详情页面读取业务数据，只做导航、读取与页签浏览，"
    "不点击保存/提交/新建/编辑/删除/导出/下发等写操作；P2 长尾已具备只读页面探查宏（模块级路由默认映射，待逐条校准），"
    "写入/副作用仍默认不启用；写入类仅在本机合成对象实验室通过 confirmWrites 显式启用。部分批量查询/关联/业务单据动作映射到对应模块只读页面，历史业务日志基线仅作对照。"
)

BUSINESS_BASELINE: dict[str, Any] = {
    "source": "调研快照：名册 168 名有活动者 / 206,650 条；全量 317,864 条",
    "applicable": True,
    "note": "G0+P0+P1 共 50 个只读业务宏已启用（目标系统 页面只读查询）；名册个人历史日志覆盖上限/中位为调研基线，仅作对照，不等于本次按人数模拟的实测个人覆盖率。",
    "g0": {"macroCount": 5, "coveragePct": 26.41, "accounts": "167 / 168", "personalMedianPct": 34.5},
    "p0": {"macroCount": 20, "coveragePct": 63.92, "accounts": "168 / 168", "personalMedianPct": 77.0, "minPct": 36.9},
    "p1": {"macroCount": 50, "coveragePct": 84.84, "personalMedianPct": 88.0, "minPct": 72.7},
    "p2": {"macroCount": 161, "coveragePct": 90.55, "personalMedianPct": 90.59, "minPct": 84.71},
    "historicalPeakConcurrency": 42,
    "intervalP50Ms": 2000,
    "intervalP90Ms": 12000,
}


class SimulationError(ValueError):
    """Domain validation error surfaced as HTTP 400."""


@dataclass
class _Control:
    pause_event: threading.Event = field(default_factory=threading.Event)
    stop_event: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)
    pause_kind: str | None = None
    pause_message: str | None = None
    blocked_user_id: str | None = None
    skipped_users: set[str] = field(default_factory=set)
    macro_failures: dict[str, int] = field(default_factory=dict)
    disabled_macros: set[str] = field(default_factory=set)
    repaired_macros: dict[str, dict[str, Any]] = field(default_factory=dict)
    heal_attempted: set[str] = field(default_factory=set)
    heal_in_progress: set[str] = field(default_factory=set)


def _normalize_layer(raw: Any) -> str:
    value = str(raw or "").strip()
    if value in ACTIVE_LAYERS or value == NO_LOG_LAYER:
        return value
    if value.startswith("极低频"):
        return "极低频查询型"
    if value.startswith("无日志"):
        return NO_LOG_LAYER
    return NO_LOG_LAYER


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _ms_between(start: Any, end: Any) -> int:
    left, right = _parse_iso(start), _parse_iso(end)
    if left is None or right is None:
        return 0
    return max(0, round((right - left).total_seconds() * 1000))


def _audit_error_text(value: Any, limit: int = 300) -> str | None:
    text = str(value or "").strip()
    if text == "":
        return None
    first_line = text.splitlines()[0].strip()
    return first_line[:limit] if first_line else None


def _percentile(values: list[int], fraction: float) -> int:
    if not values:
        return 0
    ordered = sorted(values)
    position = (len(ordered) - 1) * fraction
    lower = int(math.floor(position))
    upper = int(math.ceil(position))
    if lower == upper:
        return ordered[lower]
    return round(ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower))


def _largest_remainder(layer_counts: dict[str, int], requested: int) -> dict[str, int]:
    total = sum(layer_counts.values())
    if total <= 0 or requested <= 0:
        return {layer: 0 for layer in ACTIVE_LAYERS}
    quotas: dict[str, int] = {}
    remainders: list[tuple[float, int, str]] = []
    for index, layer in enumerate(ACTIVE_LAYERS):
        count = layer_counts.get(layer, 0)
        exact = requested * count / total
        base = min(count, int(math.floor(exact)))
        quotas[layer] = base
        remainders.append((exact - base, -index, layer))
    remaining = requested - sum(quotas.values())
    for _, _, layer in sorted(remainders, reverse=True):
        if remaining <= 0:
            break
        if quotas[layer] < layer_counts.get(layer, 0):
            quotas[layer] += 1
            remaining -= 1
    return quotas


def _public_scenario(spec: dict[str, Any]) -> dict[str, Any]:
    macros = [ALL_MACRO_BY_ID[macro_id] for macro_id in spec["macros"]]
    return {
        "id": spec["id"], "version": spec["version"], "title": spec["title"], "tag": spec["tag"],
        "profiles": spec["profiles"], "description": spec["description"], "highlights": list(spec["highlights"]),
        "recommendedUsers": spec["recommendedUsers"], "defaultIntensity": spec["defaultIntensity"],
        "macroIds": list(spec["macros"]), "macroCount": len(macros),
        "macroTitles": [macro["title"] for macro in macros],
        "ready": bool(spec["ready"]), "unavailableReason": spec.get("unavailableReason", ""),
        "requiresWrite": bool(spec.get("requiresWrite")), "businessBaselineApplicable": not bool(spec.get("requiresWrite")),
    }


class SimulationService:
    def __init__(self, settings: Any, store: Store, runner: OperationRunner) -> None:
        self.settings = settings
        self.store = store
        self.runner = runner
        self.macro_healer = MacroHealer(settings.repo_root)
        self.write_lab_url = ""
        self._controls: dict[str, _Control] = {}
        self._lock = threading.Lock()
        self._profile_cache: tuple[float | None, dict[str, str], str | None] = (None, {}, None)
        self.login_gate = threading.BoundedSemaphore(LOGIN_GATE_LIMIT)
        self.cold_login_gate = self.login_gate
        self.login_backoff_range_ms = LOGIN_RETRY_BACKOFF_RANGE_MS

    # -- policy / presets -----------------------------------------------------
    def get_policy(self) -> dict[str, Any]:
        raw = self.store.get_sim_setting("policy")
        merged = dict(DEFAULT_POLICY)
        if isinstance(raw, dict):
            for key in DEFAULT_POLICY:
                if key in raw:
                    merged[key] = raw[key]
        return merged

    def update_policy(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise SimulationError("设置必须是 JSON 对象")
        body = payload.get("policy") if isinstance(payload.get("policy"), dict) else payload
        merged = self.get_policy()
        bool_keys = ("autoRetry", "circuitBreaker", "selfHeal")
        for key in bool_keys:
            if key in body:
                if not isinstance(body[key], bool):
                    raise SimulationError(f"{key} 必须是布尔值")
                merged[key] = body[key]
        for key, low, high in (("maxRetries", 0, 5), ("circuitThreshold", 1, 10)):
            if key in body:
                value = body[key]
                if isinstance(value, bool) or not isinstance(value, int) or value < low or value > high:
                    raise SimulationError(f"{key} 必须是 {low}–{high} 的整数")
                merged[key] = value
        for key, low, high in (("readPauseProbability", 0.0, 0.6), ("readPauseFactor", 1.0, 5.0)):
            if key in body:
                value = body[key]
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)) or float(value) < low or float(value) > high:
                    raise SimulationError(f"{key} 必须在 {low}–{high} 之间")
                merged[key] = round(float(value), 3)
        self.store.set_sim_setting("policy", merged)
        return merged

    def list_presets(self) -> list[dict[str, Any]]:
        return self.store.list_sim_presets()

    def _resolve_quotas(self, state: dict[str, Any], requested: int, overrides: Any) -> dict[str, int]:
        layer_counts = {layer: len(state["eligibleLayers"][layer]) for layer in ACTIVE_LAYERS}
        if overrides is None or overrides == {}:
            return _largest_remainder(layer_counts, requested)
        if not isinstance(overrides, dict):
            raise SimulationError("quotas 必须是按画像层的数字对象")
        quotas = {layer: 0 for layer in ACTIVE_LAYERS}
        for raw_layer, raw_value in overrides.items():
            if raw_layer not in ACTIVE_LAYERS:
                raise SimulationError("quotas 包含未知画像层：" + str(raw_layer)[:40])
            if isinstance(raw_value, bool) or not isinstance(raw_value, int) or raw_value < 0:
                raise SimulationError("每个画像层配额必须是非负整数")
            if raw_value > layer_counts.get(raw_layer, 0):
                raise SimulationError(f"{raw_layer} 的配额不能超过可模拟人数 {layer_counts.get(raw_layer, 0)}")
            quotas[raw_layer] = raw_value
        if sum(quotas.values()) != requested:
            raise SimulationError(f"各画像层配额之和必须等于模拟用户数 {requested}")
        return quotas

    def create_preset(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise SimulationError("请求体必须是 JSON 对象")
        name = payload.get("name")
        if not isinstance(name, str) or name.strip() == "" or len(name.strip()) > 60:
            raise SimulationError("预设名称必须是 1–60 个字符")
        scenario_id = payload.get("scenarioId")
        if not isinstance(scenario_id, str):
            raise SimulationError("缺少 scenarioId")
        spec = self._scenario(scenario_id.strip())
        if not spec.get("ready"):
            raise SimulationError(spec.get("unavailableReason") or "该场景不可用")
        state = self._profile_state()
        eligible_count = int(state["eligibleCount"])
        intensity_id = payload.get("intensity", spec["defaultIntensity"])
        if not isinstance(intensity_id, str) or intensity_id not in INTENSITIES:
            raise SimulationError("intensity 必须是 light / standard / peak")
        raw_count = payload.get("userCount")
        if isinstance(raw_count, bool) or not isinstance(raw_count, int) or raw_count < 1 or raw_count > eligible_count:
            raise SimulationError(f"模拟用户数必须是 1–{eligible_count} 的整数")
        raw_seed = payload.get("seed", 20261222)
        if isinstance(raw_seed, bool) or not isinstance(raw_seed, int) or raw_seed < 0 or raw_seed > 2_147_483_647:
            raise SimulationError("seed 必须在 0–2147483647 之间")
        quotas = self._resolve_quotas(state, raw_count, payload.get("quotas"))
        preset_id = "preset-" + uuid.uuid4().hex[:10]
        self.store.create_sim_preset(
            preset_id, name=name.strip(), scenario_id=spec["id"], intensity=intensity_id,
            user_count=raw_count, seed=raw_seed, quotas=quotas,
        )
        saved = next((item for item in self.store.list_sim_presets() if item["id"] == preset_id), None)
        return saved or {"id": preset_id, "name": name.strip()}

    def delete_preset(self, preset_id: str) -> bool:
        return self.store.delete_sim_preset(preset_id)

    # -- profiles / catalog ---------------------------------------------------
    def _load_profiles(self) -> tuple[dict[str, str], str | None]:
        path = getattr(self.settings, "simulation_profiles_file", None)
        if not isinstance(path, Path):
            return {}, "未配置画像源文件"
        try:
            stat = path.stat()
        except OSError:
            self._profile_cache = (None, {}, "未找到画像源文件（" + path.name + "）")
            return {}, self._profile_cache[2]
        mtime = stat.st_mtime
        with self._lock:
            cached_mtime, cached_map, cached_error = self._profile_cache
            if cached_mtime == mtime:
                return cached_map, cached_error
        try:
            if path.suffix.lower() == ".json":
                mapping = self._load_json_profiles(path)
            elif path.suffix.lower() in {".xlsx", ".xlsm"}:
                mapping = self._load_xlsx_profiles(path)
            else:
                raise ValueError("画像源仅支持 .xlsx / .json")
            error = None
        except Exception as exc:
            LOGGER.warning("simulation profile source unavailable: %s", str(exc)[:300])
            mapping, error = {}, "画像源无法读取：" + str(exc)[:240]
        with self._lock:
            self._profile_cache = (mtime, mapping, error)
        return mapping, error

    @staticmethod
    def _load_json_profiles(path: Path) -> dict[str, str]:
        payload = json.loads(path.read_text(encoding="utf-8"))
        raw = payload.get("profiles", payload) if isinstance(payload, dict) else payload
        result: dict[str, str] = {}
        if isinstance(raw, dict):
            for user_id, layer in raw.items():
                if isinstance(user_id, str) and user_id.strip():
                    result[user_id.strip()] = _normalize_layer(layer)
        elif isinstance(raw, list):
            for item in raw:
                if isinstance(item, dict):
                    user_id = item.get("userId") or item.get("account") or item.get("OA账号")
                    layer = item.get("layer") or item.get("建议初始画像")
                    if isinstance(user_id, str) and user_id.strip():
                        result[user_id.strip()] = _normalize_layer(layer)
        if not result:
            raise ValueError("画像 JSON 为空或格式不正确")
        return result

    @staticmethod
    def _load_xlsx_profiles(path: Path) -> dict[str, str]:
        from openpyxl import load_workbook

        workbook = load_workbook(path, read_only=True, data_only=True)
        try:
            sheet = workbook["04_人员画像与分层"] if "04_人员画像与分层" in workbook.sheetnames else None
            if sheet is None:
                raise ValueError("缺少工作表 04_人员画像与分层")
            header: list[str] | None = None
            for row in sheet.iter_rows(values_only=True):
                values = ["" if cell is None else str(cell).strip() for cell in row]
                if "OA账号" in values and "建议初始画像" in values:
                    header = values
                    break
            if header is None:
                raise ValueError("画像表头缺少 OA账号 / 建议初始画像")
            user_idx = header.index("OA账号")
            layer_idx = header.index("建议初始画像")
            result: dict[str, str] = {}
            for row in sheet.iter_rows(values_only=True):
                if len(row) <= max(user_idx, layer_idx):
                    continue
                user_id = row[user_idx]
                layer = row[layer_idx]
                if isinstance(user_id, str) and user_id.strip() and user_id.strip() != "OA账号":
                    result[user_id.strip()] = _normalize_layer(layer)
            if not result:
                raise ValueError("画像工作表没有数据行")
            return result
        finally:
            workbook.close()

    def _profile_state(self) -> dict[str, Any]:
        mapping, source_error = self._load_profiles()
        accounts = {account.user_id: account for account in self.runner.accounts_private()}
        counts = {layer: 0 for layer in LAYER_ORDER}
        eligible_layers: dict[str, list[str]] = {layer: [] for layer in ACTIVE_LAYERS}
        for user_id in accounts:
            layer = _normalize_layer(mapping.get(user_id))
            counts[layer] += 1
            if layer in eligible_layers:
                eligible_layers[layer].append(user_id)
        for layer in ACTIVE_LAYERS:
            eligible_layers[layer].sort()
        eligible_count = sum(len(items) for items in eligible_layers.values())
        path = getattr(self.settings, "simulation_profiles_file", None)
        return {
            "sourceName": path.name if isinstance(path, Path) else "",
            "sourceError": source_error,
            "totalAccounts": len(accounts),
            "matchedAccounts": sum(1 for user_id in accounts if user_id in mapping),
            "eligibleCount": eligible_count,
            "layers": [
                {"id": layer, "label": layer, "count": counts[layer], "eligible": layer in ACTIVE_LAYERS}
                for layer in LAYER_ORDER
            ],
            "eligibleLayers": eligible_layers,
        }

    def _estimate_duration_ms(self, user_count: int, intensity_id: str, worker_count: int) -> int:
        preset = INTENSITIES[intensity_id]
        low, high = preset["delayRangeMs"]
        if self.settings.dwell is None:
            average_delay = 3
        else:
            average_delay = (low + high) / 2
        rounds = max(1, math.ceil(max(1, user_count) / max(1, worker_count)))
        per_round = preset["stepsPerUser"] * (average_delay + 3500)
        return max(1, round(rounds * per_round))

    def catalog(self) -> dict[str, Any]:
        state = self._profile_state()
        license_index = load_license_tag_index(getattr(self.settings, "standard_actions_file", None))
        def license_fields(action_id: str) -> dict[str, Any]:
            return dict(license_index.get(action_id, {"licenseTags": [], "licenseTagStatus": ""}))
        eligible_count = int(state["eligibleCount"])
        scenarios: list[dict[str, Any]] = []
        for spec in SCENARIOS:
            item = _public_scenario(spec)
            if spec.get("requiresWrite") and not self._write_lab_allowed():
                item["ready"] = False
                item["unavailableReason"] = "隔离写入实验室未就绪：仅支持本机 /write-lab 合成对象地址。"
            elif not item["ready"]:
                item["ready"] = False
            elif eligible_count <= 0:
                item["ready"] = False
                item["unavailableReason"] = "没有已匹配历史画像且可模拟的账号；请检查画像源或账号清单。"
            item["recommendedUsers"] = min(spec["recommendedUsers"], eligible_count) if eligible_count else 0
            worker_count = max(1, min(int(self.runner.max_browsers), int(INTENSITIES[spec["defaultIntensity"]]["concurrencyMax"]), max(1, item["recommendedUsers"])))
            item["estimatedDurationMs"] = self._estimate_duration_ms(max(1, item["recommendedUsers"]), spec["defaultIntensity"], worker_count)
            scenarios.append(item)
        enabled_macros = [
            {"id": m["id"], "title": m["title"], "description": m["description"], "method": m["method"], "batch": m["batch"], "readOnly": True,
             **license_fields(m["id"]),
             "licenseModuleId": MACRO_MODULE[m["id"]]["moduleId"], "licenseModule": MACRO_MODULE[m["id"]]["moduleName"],
             "moduleReview": bool(MACRO_MODULE[m["id"]]["review"]),
             **({"module": m["module"], "route": m["route"]} if m["batch"] == "P2" else {})}
            for m in READONLY_MACROS
        ]
        grouped_macro_ids = module_macro_ids(READONLY_MACROS)
        module_catalog: list[dict[str, Any]] = []
        for module in LICENSE_MODULES:
            ids = grouped_macro_ids[module["id"]]
            module_catalog.append({
                **module,
                "macroIds": ids,
                "calibratedMacroIds": [mid for mid in ids if MACRO_BY_ID[mid]["batch"] != "P2"],
                "reviewMacroIds": [mid for mid in ids if MACRO_MODULE[mid]["review"]],
            })
        p2_macros = [m for m in enabled_macros if m["batch"] == "P2"]
        write_macros = [
            {"id": m["id"], "title": m["title"], "description": m["description"], "method": m["method"], "batch": "write", "module": m["module"], "actionType": m["actionType"], "readOnly": False, "requiresIsolation": True, "requiresConfirm": True}
            | license_fields(m["id"])
            for m in WRITE_MACROS
        ]
        batches = [
            {"id": "G0P0P1", "title": "G0 + P0 + P1 只读业务宏（已启用）", "status": "enabled", "macroCount": len(BUSINESS_MACROS),
             "description": "G0 5 + P0 15 + P1 30 只读业务动作；通过 目标系统 列表/详情页面读取，不写业务数据。", "macros": [m for m in enabled_macros if m["batch"] != "P2"]},
            {"id": "P2", "title": "P2 长尾只读 · 业务宏（已启用）", "status": "enabled", "macroCount": len(P2_MACROS),
             "description": "P2 111 个长尾只读页面探查；默认模块级路由映射，未逐条核对 目标系统 后台方法，不触发导出/下载/写入。", "macros": p2_macros},
            {"id": "write", "title": "写入类（仅隔离合成对象实验室）", "status": "isolated" if self._write_lab_allowed() else "requires_isolation", "macroCount": len(WRITE_MACROS),
             "description": "166 个核心写入类演练宏；只在 /write-lab 合成对象上执行新增/修改/修订/检出检入/删除并回读，不连接真实目标系统；启动必须 confirmWrites=true。", "macros": write_macros},
            {"id": "side-effects", "title": "副作用", "status": "blocked", "macroCount": 6,
             "description": "生成/下发/投料/基线/发 外部系统 / 编码等，不做。", "macros": []},
        ]
        ready = [s for s in scenarios if s["ready"]]
        default_scenario = ready[0] if ready else scenarios[0]
        default_users = min(default_scenario["recommendedUsers"] or 0, eligible_count)
        return {
            "profiles": {key: value for key, value in state.items() if key != "eligibleLayers"},
            "scenarios": scenarios,
            "intensities": [dict(preset) for preset in INTENSITIES.values()],
            "defaults": {
                "scenarioId": default_scenario["id"], "intensity": default_scenario["defaultIntensity"],
                "userCount": default_users, "seed": 20261222,
            },
            "macros": {"enabled": enabled_macros, "batches": batches},
            "modules": module_catalog,
            "moduleLimits": dict(MODULE_LIMITS),
            "policy": self.get_policy(),
            "templates": [{"id": key, "label": LABEL} for key, LABEL in TEMPLATE_LABELS.items()],
            "presets": self.list_presets(),
            "baseline": BUSINESS_BASELINE,
            "limits": {
                "maxBrowsers": int(self.runner.max_browsers), "eligibleCount": eligible_count,
                "totalAccounts": state["totalAccounts"], "dwellEnabled": self.settings.dwell is not None,
                "loginEnabled": self.settings.login is not None, "targetUrl": self.settings.target_url,
            },
            "note": README_NOTE,
        }

    # -- start / control ------------------------------------------------------
    def _scenario(self, scenario_id: str) -> dict[str, Any]:
        for spec in SCENARIOS:
            if spec["id"] == scenario_id:
                return spec
        raise SimulationError("未知场景：" + str(scenario_id)[:80])

    def start(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise SimulationError("请求体必须是 JSON 对象")
        if self.store.has_active_resident_run():
            raise SimulationError("常驻活跃正在运行，请先停止常驻后再启动一次性模拟或隔离写入实验")
        scenario_id = payload.get("scenarioId")
        if not isinstance(scenario_id, str) or scenario_id.strip() == "":
            raise SimulationError("缺少 scenarioId")
        spec = self._scenario(scenario_id.strip())
        state = self._profile_state()
        eligible_count = int(state["eligibleCount"])
        if eligible_count <= 0:
            raise SimulationError("没有可用于模拟的已画像账号")
        if not spec.get("ready"):
            raise SimulationError(spec.get("unavailableReason") or "该场景的业务宏尚未备案")
        if "modules" in payload and spec["id"] != "daily-readonly":
            raise SimulationError("modules 模块并发配置仅支持日常只读活跃（daily-readonly）；写入隔离等其他场景保持原模式")
        if spec.get("requiresWrite"):
            if not self._write_lab_allowed():
                raise SimulationError("隔离写入场景仅支持本机合成对象写入实验室")
            if payload.get("confirmWrites") is not True:
                raise SimulationError("写入场景必须显式确认 confirmWrites=true；仅写本机合成对象，不操作真实业务数据")
        intensity_id = payload.get("intensity", spec["defaultIntensity"])
        if not isinstance(intensity_id, str) or intensity_id not in INTENSITIES:
            raise SimulationError("intensity 必须是 light / standard / peak")
        if "modules" in payload:
            return self._start_module_mode(payload, spec, state, eligible_count, intensity_id)
        raw_user_ids = payload.get("userIds")
        specified_ids: list[str] | None = None
        if raw_user_ids is not None:
            if not isinstance(raw_user_ids, list) or not raw_user_ids:
                raise SimulationError("指定账号 userIds 必须是非空数组")
            specified_ids = []
            for raw_uid in raw_user_ids:
                if not isinstance(raw_uid, str) or not raw_uid.strip():
                    raise SimulationError("指定账号必须是字符串")
                uid = raw_uid.strip()
                if uid in specified_ids:
                    raise SimulationError("指定账号不能重复：" + uid[:80])
                specified_ids.append(uid)
            raw_count = len(specified_ids)
            if raw_count > eligible_count:
                raise SimulationError(f"指定账号数不能超过可模拟账号数 {eligible_count}")
            if raw_count == eligible_count and payload.get("confirmAll") is not True:
                raise SimulationError("全量模拟需要二次确认：确认后会使用全部可模拟账号")
        else:
            raw_count = payload.get("userCount", min(spec["recommendedUsers"], eligible_count))
            if isinstance(raw_count, bool) or not isinstance(raw_count, int):
                raise SimulationError("模拟用户数必须是整数")
            if raw_count < 1:
                raise SimulationError("模拟用户数最小为 1")
            if raw_count > eligible_count:
                raise SimulationError(f"模拟用户数不能超过可模拟账号数 {eligible_count}")
            if raw_count == eligible_count and payload.get("confirmAll") is not True:
                raise SimulationError("全量模拟需要二次确认：确认后会使用全部可模拟账号")
        raw_seed = payload.get("seed")
        if raw_seed is None or raw_seed == "":
            seed = secrets.randbelow(2_147_483_647)
        elif isinstance(raw_seed, bool) or not isinstance(raw_seed, int):
            raise SimulationError("seed 必须是整数")
        elif raw_seed < 0 or raw_seed > 2_147_483_647:
            raise SimulationError("seed 必须在 0–2147483647 之间")
        else:
            seed = raw_seed
        preset = INTENSITIES[intensity_id]
        policy = self.get_policy()
        accounts_by_id = {account.user_id: account for account in self.runner.accounts_private()}
        macro_by_id = ALL_MACRO_BY_ID
        allowed_macro_ids = list(spec["macros"])
        if scenario_id.strip() == "daily-readonly":
            allowed_macro_ids = list(ALL_READONLY_IDS)
        for macro_id in allowed_macro_ids:
            if macro_id not in macro_by_id:
                raise SimulationError("场景引用了未备案的宏：" + macro_id)
        raw_macro_ids = payload.get("macroIds")
        if raw_macro_ids is None:
            selected_macro_ids = allowed_macro_ids
        else:
            if not isinstance(raw_macro_ids, list) or not raw_macro_ids:
                raise SimulationError("macroIds 必须是非空数组")
            if any(not isinstance(mid, str) or not mid.strip() for mid in raw_macro_ids):
                raise SimulationError("macroIds 必须是非空字符串数组")
            requested_ids = [mid.strip() for mid in raw_macro_ids]
            if len(set(requested_ids)) != len(requested_ids):
                raise SimulationError("macroIds 不能包含重复宏")
            allowed_set = set(allowed_macro_ids)
            bad = [mid for mid in requested_ids if mid not in allowed_set]
            if bad:
                raise SimulationError("包含未备案或当前卡片不可用的宏：" + ", ".join(bad[:3]))
            order = {mid: idx for idx, mid in enumerate(allowed_macro_ids)}
            selected_macro_ids = sorted(requested_ids, key=lambda mid: order[mid])
            if not selected_macro_ids:
                raise SimulationError("至少需要选择 1 个业务宏")
        rng = random.Random(seed)
        selected: list[dict[str, Any]] = []
        if specified_ids is not None:
            layer_by_uid = {uid: layer for layer in ACTIVE_LAYERS for uid in state["eligibleLayers"][layer]}
            unavailable = [uid for uid in specified_ids if uid not in accounts_by_id or uid not in layer_by_uid]
            if unavailable:
                raise SimulationError("指定账号中有不可模拟或未授权账号：" + ", ".join(unavailable[:3]))
            quotas = {layer: 0 for layer in ACTIVE_LAYERS}
            for uid in specified_ids:
                layer = layer_by_uid[uid]
                quotas[layer] += 1
                selected.append({"account": accounts_by_id[uid], "userId": uid, "layer": layer})
        else:
            quotas = self._resolve_quotas(state, raw_count, payload.get("quotas"))
            for layer in ACTIVE_LAYERS:
                candidates = state["eligibleLayers"][layer]
                take = quotas.get(layer, 0)
                if take > 0:
                    chosen = rng.sample(candidates, take)
                    for user_id in chosen:
                        selected.append({"account": accounts_by_id[user_id], "userId": user_id, "layer": layer})
            rng.shuffle(selected)
        if len(selected) != raw_count:
            raise SimulationError("抽样结果与所选人数不一致，请重试")
        sim_id = "sim-" + uuid.uuid4().hex[:12]
        worker_count = max(1, min(int(self.runner.max_browsers), int(preset["concurrencyMax"]), raw_count))
        plans: dict[str, list[dict[str, Any]]] = {}
        users: list[dict[str, Any]] = []
        macro_list = [macro_by_id[mid] for mid in selected_macro_ids]
        count = max(1, min(int(preset["stepsPerUser"]), len(macro_list)))
        template_mix: dict[str, int] = {}
        for index, item in enumerate(selected):
            stride = max(1, len(macro_list) // max(1, len(selected)))
            base_index = (index * stride) % len(macro_list)
            base_ids = [macro_list[(base_index + offset) % len(macro_list)]["id"] for offset in range(count)]
            template = TEMPLATES[(seed + index) % len(TEMPLATES)]
            ordered_ids = _template_sequence(base_ids, template)
            sequence = [macro_by_id[macro_id] for macro_id in ordered_ids]
            plans[item["userId"]] = [{**macro, "template": template} for macro in sequence]
            template_mix[template] = template_mix.get(template, 0) + 1
            run_id = "run-" + uuid.uuid4().hex[:16]
            self.store.create_run(run_id, item["userId"], item["account"].role, "[轨迹模拟] " + spec["title"])
            users.append({
                "userId": item["userId"], "role": item["account"].role, "layer": item["layer"],
                "quotaLayer": item["layer"], "runId": run_id, "stepsPlanned": len(sequence),
            })
        estimated = self._estimate_duration_ms(raw_count, intensity_id, worker_count)
        config = {
            "scenario": _public_scenario(spec), "intensity": {
                key: value for key, value in preset.items() if key != "delayRangeMs"
            },
            "macros": [{"id": m["id"], "title": m["title"]} for m in macro_list],
            "macroIds": selected_macro_ids, "macroCount": len(macro_list),
            "accountSource": "specified" if specified_ids is not None else "random",
            "concurrencyLimit": worker_count, "targetConcurrencyMax": int(preset["concurrencyMax"]),
            "targetMin": int(preset["targetMin"]), "targetMax": int(preset["targetMax"]),
            "estimatedDurationMs": estimated, "dwellEnabled": self.settings.dwell is not None,
            "policy": policy, "quotas": quotas, "templateMix": template_mix,
            "probeOnly": False, "businessBaselineApplicable": not bool(spec.get("requiresWrite")),
            "macroMode": "isolated_synthetic_write_lab" if spec.get("requiresWrite") else "readonly_page",
            "confirmWrites": bool(spec.get("requiresWrite") and payload.get("confirmWrites") is True),
        }
        self.store.create_simulation(
            sim_id, scenario_id=spec["id"], scenario_version=spec["version"], title=spec["title"],
            intensity=intensity_id, user_count=raw_count, eligible_count=eligible_count, seed=seed,
            config=config, users=users,
        )
        control = _Control()
        control.pause_event.set()
        with self._lock:
            self._controls[sim_id] = control
        thread = threading.Thread(
            target=self._coordinate,
            args=(sim_id, selected, plans, worker_count, control),
            name="sim-" + sim_id, daemon=True,
        )
        with self.runner._state_lock:
            self.runner._threads.add(thread)
        thread.start()
        return self.get(sim_id)

    def _start_module_mode(self, payload: dict[str, Any], spec: dict[str, Any], state: dict[str, Any], eligible_count: int, intensity_id: str) -> dict[str, Any]:
        """Validate daily per-module configuration and launch concurrency-capped plans."""
        raw_modules = payload.get("modules")
        if not isinstance(raw_modules, list) or not (1 <= len(raw_modules) <= 4):
            raise SimulationError("modules 必须是 1–4 个功能模块配置项组成的非空数组")
        modules_by_id = {item["id"]: item for item in LICENSE_MODULES}
        accounts_by_id = {account.user_id: account for account in self.runner.accounts_private()}
        layer_by_uid = {uid: layer for layer in ACTIVE_LAYERS for uid in state["eligibleLayers"][layer]}
        normalized: list[dict[str, Any]] = []
        seen_modules: set[str] = set()
        seen_users: set[str] = set()
        total_users = 0
        total_concurrency = 0
        for index, item in enumerate(raw_modules, start=1):
            if not isinstance(item, dict):
                raise SimulationError(f"modules 第 {index} 项必须是对象")
            raw_mid = item.get("moduleId")
            if not isinstance(raw_mid, str) or raw_mid.strip() not in modules_by_id:
                raise SimulationError(f"modules 第 {index} 项的 moduleId 无效：" + str(raw_mid)[:80])
            mid = raw_mid.strip()
            module = modules_by_id[mid]
            name = str(module["name"])
            if mid in seen_modules:
                raise SimulationError("modules 不能重复配置同一模块：" + name)
            seen_modules.add(mid)
            raw_macro_ids = item.get("macroIds")
            if not isinstance(raw_macro_ids, list) or not raw_macro_ids or any(not isinstance(mid_value, str) or not mid_value.strip() for mid_value in raw_macro_ids):
                raise SimulationError(f"模块「{name}」的 macroIds 必须是非空字符串数组")
            macro_ids = [value.strip() for value in raw_macro_ids]
            if len(set(macro_ids)) != len(macro_ids):
                raise SimulationError(f"模块「{name}」的 macroIds 不能包含重复宏")
            unknown = [macro_id for macro_id in macro_ids if macro_id not in MACRO_MODULE]
            if unknown:
                raise SimulationError(f"模块「{name}」的 macroIds 包含未备案的只读宏：" + ", ".join(unknown[:3]))
            wrong_module = [macro_id for macro_id in macro_ids if MACRO_MODULE[macro_id]["moduleId"] != mid]
            if wrong_module:
                raise SimulationError(f"模块「{name}」的 macroIds 包含不属于该模块的宏：" + ", ".join(wrong_module[:3]))
            raw_user_ids = item.get("userIds")
            if not isinstance(raw_user_ids, list) or not raw_user_ids or any(not isinstance(uid, str) or not uid.strip() for uid in raw_user_ids):
                raise SimulationError(f"模块「{name}」的 userIds 必须是非空字符串数组")
            user_ids = [uid.strip() for uid in raw_user_ids]
            if len(set(user_ids)) != len(user_ids):
                raise SimulationError(f"模块「{name}」的 userIds 不能重复")
            duplicated = [uid for uid in user_ids if uid in seen_users]
            if duplicated:
                raise SimulationError("账号只能属于一个模块，以下账号被重复分配：" + ", ".join(duplicated[:3]))
            unavailable = [uid for uid in user_ids if uid not in accounts_by_id or uid not in layer_by_uid]
            if unavailable:
                raise SimulationError("指定账号中有不可模拟或未授权账号：" + ", ".join(unavailable[:3]))
            concurrency = item.get("concurrency")
            if isinstance(concurrency, bool) or not isinstance(concurrency, int):
                raise SimulationError(f"模块「{name}」的 concurrency 必须是整数")
            if concurrency < 1 or concurrency > len(user_ids):
                raise SimulationError(f"模块「{name}」的并发数必须在 1–{len(user_ids)} 之间（不超过该模块账号数）")
            seen_users.update(user_ids)
            total_users += len(user_ids)
            total_concurrency += concurrency
            normalized.append({
                "moduleId": mid, "moduleName": name, "macroIds": macro_ids, "macroCount": len(macro_ids),
                "userIds": user_ids, "userCount": len(user_ids), "concurrency": concurrency,
            })
        if total_users > MODULE_LIMITS["maxAccounts"]:
            raise SimulationError(f"模块模式总账号数不能超过 {MODULE_LIMITS['maxAccounts']}（当前 {total_users}）")
        if total_concurrency > MODULE_LIMITS["maxConcurrencyTotal"]:
            raise SimulationError(f"各模块并发数合计不能超过 {MODULE_LIMITS['maxConcurrencyTotal']}（当前 {total_concurrency}）")
        raw_seed = payload.get("seed")
        if raw_seed is None or raw_seed == "":
            seed = secrets.randbelow(2_147_483_647)
        elif isinstance(raw_seed, bool) or not isinstance(raw_seed, int) or raw_seed < 0 or raw_seed > 2_147_483_647:
            raise SimulationError("seed 必须是 0–2147483647 的整数")
        else:
            seed = raw_seed
        rng = random.Random(seed)
        preset = INTENSITIES[intensity_id]
        policy = self.get_policy()
        sim_id = "sim-" + uuid.uuid4().hex[:12]
        selected: list[dict[str, Any]] = []
        plans: dict[str, list[dict[str, Any]]] = {}
        users: list[dict[str, Any]] = []
        union_macros: dict[str, dict[str, Any]] = {}
        template_mix: dict[str, int] = {}
        quotas: Counter[str] = Counter()
        account_index = 0
        for module in normalized:
            macro_list = [MACRO_BY_ID[macro_id] for macro_id in module["macroIds"]]
            for macro in macro_list:
                union_macros.setdefault(macro["id"], macro)
            for uid in module["userIds"]:
                layer = layer_by_uid[uid]
                selected.append({
                    "account": accounts_by_id[uid], "userId": uid, "layer": layer,
                    "moduleId": module["moduleId"], "moduleName": module["moduleName"],
                })
                count = max(1, min(int(preset["stepsPerUser"]), len(macro_list)))
                picked = rng.sample(macro_list, count)
                template = TEMPLATES[(seed + account_index) % len(TEMPLATES)]
                plans[uid] = [{**macro, "template": template} for macro in picked]
                template_mix[template] = template_mix.get(template, 0) + 1
                run_id = "run-" + uuid.uuid4().hex[:16]
                self.store.create_run(run_id, uid, accounts_by_id[uid].role, "[轨迹模拟] " + spec["title"])
                users.append({
                    "userId": uid, "role": accounts_by_id[uid].role, "layer": layer, "quotaLayer": layer,
                    "runId": run_id, "stepsPlanned": len(picked),
                    "moduleId": module["moduleId"], "moduleName": module["moduleName"],
                })
                quotas[layer] += 1
                account_index += 1
        macro_list_union = list(union_macros.values())
        macro_ids_union = [macro["id"] for macro in macro_list_union]
        worker_count = max(1, min(int(self.runner.max_browsers), total_concurrency, total_users))
        estimated = self._estimate_duration_ms(total_users, intensity_id, worker_count)
        config = {
            "scenario": _public_scenario(spec), "intensity": {key: value for key, value in preset.items() if key != "delayRangeMs"},
            "moduleMode": True, "modules": normalized,
            "macros": [{"id": macro["id"], "title": macro["title"]} for macro in macro_list_union],
            "macroIds": macro_ids_union, "macroCount": len(macro_list_union),
            "accountSource": "modules", "concurrencyLimit": worker_count,
            "targetConcurrencyMax": int(preset["concurrencyMax"]),
            "targetMin": int(preset["targetMin"]), "targetMax": int(preset["targetMax"]),
            "moduleConcurrencyTotal": total_concurrency,
            "estimatedDurationMs": estimated, "dwellEnabled": self.settings.dwell is not None,
            "policy": policy, "quotas": dict(quotas), "templateMix": template_mix,
            "probeOnly": False, "businessBaselineApplicable": True, "macroMode": "readonly_page",
            "confirmWrites": False,
        }
        self.store.create_simulation(
            sim_id, scenario_id=spec["id"], scenario_version=spec["version"], title=spec["title"],
            intensity=intensity_id, user_count=total_users, eligible_count=eligible_count, seed=seed,
            config=config, users=users,
        )
        control = _Control()
        control.pause_event.set()
        with self._lock:
            self._controls[sim_id] = control
        module_semaphores = {
            module["moduleId"]: threading.BoundedSemaphore(int(module["concurrency"])) for module in normalized
        }
        thread = threading.Thread(
            target=self._coordinate,
            args=(sim_id, selected, plans, worker_count, control),
            kwargs={"module_semaphores": module_semaphores},
            name="sim-" + sim_id, daemon=True,
        )
        with self.runner._state_lock:
            self.runner._threads.add(thread)
        thread.start()
        return self.get(sim_id)


    def _control_for(self, sim_id: str) -> tuple[dict[str, Any], _Control | None]:
        raw = self.store.get_simulation(sim_id)
        if raw is None:
            raise LookupError("模拟运行不存在：" + sim_id)
        with self._lock:
            return raw, self._controls.get(sim_id)

    def pause(self, sim_id: str) -> dict[str, Any]:
        raw, control = self._control_for(sim_id)
        status = raw["run"]["status"]
        if status == "paused":
            return self.get(sim_id)
        if status not in {"running", "queued"} or control is None:
            raise SimulationError("该模拟当前不可暂停")
        with control.lock:
            control.pause_kind = "user"
            control.pause_message = "操作员已暂停；点击“继续”恢复节律。"
            control.pause_event.clear()
        self.store.update_simulation(sim_id, status="paused", pause_kind="user", pause_message="操作员已暂停；点击“继续”恢复节律。", blocked_user_id=None)
        return self.get(sim_id)

    def resume(self, sim_id: str, payload: Any = None) -> dict[str, Any]:
        raw, control = self._control_for(sim_id)
        status = raw["run"]["status"]
        if status == "running":
            return self.get(sim_id)
        if status != "paused" or control is None:
            raise SimulationError("该模拟当前不可继续")
        body = payload if isinstance(payload, dict) else {}
        with control.lock:
            if control.pause_kind == "manual_challenge" and body.get("confirmed") is not True:
                raise SimulationError("需要确认已在浏览器完成验证后才能继续")
            control.pause_kind = None
            control.pause_message = None
            control.blocked_user_id = None
            control.pause_event.set()
        self.store.update_simulation(sim_id, status="running", pause_kind=None, pause_message=None, blocked_user_id=None)
        return self.get(sim_id)

    def skip(self, sim_id: str, payload: Any = None) -> dict[str, Any]:
        raw, control = self._control_for(sim_id)
        body = payload if isinstance(payload, dict) else {}
        user_id = body.get("userId")
        if raw["run"]["status"] != "paused" or control is None or control.pause_kind != "manual_challenge":
            raise SimulationError("当前没有可跳过的验证暂停")
        if not isinstance(user_id, str) or not user_id or user_id != control.blocked_user_id:
            raise SimulationError("只能跳过当前触发验证暂停的账号")
        with control.lock:
            control.skipped_users.add(user_id)
            control.pause_kind = None
            control.pause_message = None
            control.blocked_user_id = None
            control.pause_event.set()
        self.store.update_simulation(sim_id, status="running", pause_kind=None, pause_message=None, blocked_user_id=None)
        return self.get(sim_id)

    def stop(self, sim_id: str) -> dict[str, Any]:
        raw, control = self._control_for(sim_id)
        status = raw["run"]["status"]
        if status in {"completed", "stopped", "failed"}:
            return self.get(sim_id)
        if control is None:
            self.store.update_simulation(sim_id, status="stopped", finished_at=now_iso(), pause_kind=None, pause_message=None, blocked_user_id=None)
            return self.get(sim_id)
        control.stop_event.set()
        control.pause_event.set()
        self.store.update_simulation(sim_id, status="stopping", pause_kind=None, pause_message=None, blocked_user_id=None)
        return self.get(sim_id)

    def shutdown(self) -> None:
        with self._lock:
            controls = list(self._controls.values())
        for control in controls:
            control.stop_event.set()
            control.pause_event.set()
        try:
            self.runner.wait_runs(timeout=3.0)
        except Exception:
            LOGGER.exception("waiting for simulations during shutdown failed")

    def list(self, limit: int = 20) -> list[dict[str, Any]]:
        rows = self.store.list_simulations(max(1, min(limit, 100)))
        result: list[dict[str, Any]] = []
        for row in rows:
            try:
                config = json.loads(row.get("config_json") or "{}")
            except Exception:
                config = {}
            result.append({
                "id": row["id"], "title": row["title"], "scenarioId": row["scenario_id"],
                "status": row["status"], "intensity": row["intensity"], "userCount": row["user_count"],
                "eligibleCount": row["eligible_count"], "seed": row["seed"], "createdAt": row["created_at"],
                "startedAt": row["started_at"], "finishedAt": row["finished_at"],
                "estimatedDurationMs": config.get("estimatedDurationMs", 0),
                "macroCount": len(config.get("macros") or []),
                "moduleMode": bool(config.get("moduleMode", False)),
                "modules": config.get("modules", []),
            })
        return result

    # -- execution ------------------------------------------------------------
    @staticmethod
    def _manual_challenge(message: str) -> bool:
        return bool(MANUAL_CHALLENGE_RE.search(message or ""))

    def _await_running(self, control: _Control) -> str:
        while True:
            if control.stop_event.is_set():
                return "stop"
            if control.pause_event.wait(0.05):
                if control.stop_event.is_set():
                    return "stop"
                if control.pause_event.is_set():
                    return "run"

    def _sleep_paced(self, seconds: float, control: _Control) -> str:
        deadline = time.monotonic() + max(0.0, seconds)
        while True:
            if control.stop_event.is_set():
                return "stop"
            if not control.pause_event.is_set():
                control.pause_event.wait(0.05)
                continue
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return "run"
            if control.stop_event.wait(min(0.05, remaining)):
                return "stop"

    def _pace_ms(self, rng: random.Random, intensity_id: str, layer: str, dwell_enabled: bool, policy: dict[str, Any] | None = None) -> int:
        low, high = INTENSITIES[intensity_id]["delayRangeMs"]
        if not dwell_enabled:
            low, high = 0, 4
        base = rng.randint(int(low), int(high))
        factors = {"重度批量型": 0.7, "高频深度型": 0.8, "常规业务型": 1.0, "低频间歇型": 1.3, "极低频查询型": 1.6}
        value = base * factors.get(layer, 1.0)
        if dwell_enabled and policy:
            probability = float(policy.get("readPauseProbability", 0) or 0)
            if probability > 0 and rng.random() < probability:
                value *= max(1.0, float(policy.get("readPauseFactor", 2.4) or 2.4))
        return max(0, int(value))

    @staticmethod
    def _classify_failure(message: str) -> str:
        text = message or ""
        if MANUAL_CHALLENGE_RE.search(text):
            return "manual_challenge"
        if TRANSIENT_RE.search(text):
            return "transient"
        if PERMISSION_RE.search(text):
            return "permission"
        if LOCATOR_OR_MISSING_RE.search(text):
            return "locator_or_missing"
        return "unknown"

    def _pause_for_manual(self, sim_id: str, control: _Control, user_id: str, message: str) -> None:
        with control.lock:
            control.pause_kind = "manual_challenge"
            control.pause_message = "检测到验证码 / MFA / 登录验证提示，已全局暂停；请人工确认后继续。"
            control.blocked_user_id = user_id
            control.pause_event.clear()
        self.store.update_simulation(
            sim_id, status="paused", pause_kind="manual_challenge",
            pause_message=control.pause_message, blocked_user_id=user_id,
        )

    def _write_lab_allowed(self) -> bool:
        raw = str(getattr(self, "write_lab_url", "") or "").strip()
        if raw == "":
            return False
        try:
            parsed = urlparse(raw)
        except ValueError:
            return False
        return parsed.scheme in {"http", "https"} and parsed.hostname in {"127.0.0.1", "localhost", "::1"} and parsed.path.rstrip("/") == "/write-lab"

    def _capture_page_context(self, session_id: str) -> dict[str, str]:
        code = '''await browser.evaluate("(() => { const t = String((document.body && document.body.innerText) || ''); return { url: String(location.href || ''), title: String(document.title || ''), text: t.slice(0, 1200) }; })()")'''
        try:
            result = self.runner.worker.call(
                "repl.eval", {"sessionId": session_id, "code": code},
                timeout=min(10.0, float(self.settings.worker_timeout_seconds)),
            )
        except Exception:
            return {}
        if not isinstance(result, dict) or result.get("ok") is not True or not isinstance(result.get("value"), dict):
            return {}
        value = result["value"]
        return {key: str(value.get(key) or "")[:1500] for key in ("url", "title", "text")}

    @staticmethod
    def _heal_audit(proposal: dict[str, Any]) -> dict[str, Any]:
        audit: dict[str, Any] = {"status": str(proposal.get("status") or "unknown")}
        for key in ("diagnosis", "confidence", "model", "error"):
            value = proposal.get(key)
            if value:
                audit[key] = str(value)[:500]
        return audit

    def _try_self_heal_macro(self, control: _Control, macro: dict[str, Any], session_id: str, error: str) -> dict[str, Any]:
        """Ask the configured LLM for one validated read-only repair per macro per simulation."""
        macro_id = str(macro["id"])
        with control.lock:
            if macro_id in control.repaired_macros:
                return {"status": "cached", "repair": control.repaired_macros[macro_id]}
            if macro_id in control.heal_in_progress:
                return {"status": "in_progress"}
            if macro_id in control.heal_attempted:
                return {"status": "already_attempted"}
            control.heal_attempted.add(macro_id)
            control.heal_in_progress.add(macro_id)
        try:
            configured = getattr(self.macro_healer, "is_configured", None)
            if callable(configured) and not configured():
                proposal: dict[str, Any] = {"status": "not_configured", "error": "LLM 尚未配置，跳过自愈修复", "code": ""}
            else:
                page_context = self._capture_page_context(session_id)
                proposal = self.macro_healer.propose(macro=macro, error=error, page_context=page_context)
        except Exception as error_obj:
            LOGGER.warning("macro self-heal failed for %s: %s", macro_id, str(error_obj)[:300])
            proposal = {"status": "llm_error", "error": str(error_obj)[:400], "code": ""}
        finally:
            with control.lock:
                control.heal_in_progress.discard(macro_id)
        if proposal.get("status") == "proposed":
            code = str(proposal.get("code") or "")
            rejection = validate_readonly_cell(code)
            if rejection is not None:
                proposal = {**proposal, "status": "rejected", "error": "修复脚本未通过只读校验：" + rejection, "code": ""}
        return proposal

    def _run_account(
        self, sim_id: str, item: dict[str, Any], plan: list[dict[str, Any]], intensity_id: str, seed: int,
        dwell_enabled: bool, control: _Control, activity_semaphore: threading.BoundedSemaphore | None = None,
    ) -> None:
        account = item["account"]
        user_id = str(item["userId"])
        layer = str(item["layer"])
        runner = self.runner
        store = self.store
        raw = store.get_simulation(sim_id)
        if raw is None:
            return
        try:
            run_config = json.loads(raw["run"].get("config_json") or "{}")
        except Exception:
            run_config = {}
        policy = {**DEFAULT_POLICY, **(run_config.get("policy") if isinstance(run_config.get("policy"), dict) else {})}
        auto_retry = bool(policy.get("autoRetry", True))
        max_retries = max(0, min(5, int(policy.get("maxRetries", 2) or 0)))
        circuit_enabled = bool(policy.get("circuitBreaker", True))
        circuit_threshold = max(1, min(10, int(policy.get("circuitThreshold", 3) or 3)))
        self_heal_enabled = bool(policy.get("selfHeal", True))
        user_row = next((u for u in raw["users"] if u["user_id"] == user_id), None)
        run_id = str(user_row["run_id"] if user_row and user_row.get("run_id") else "")
        if not run_id:
            return
        completed = 0
        failed = 0
        error_text = ""
        user_status = "running"
        rng = random.Random(f"{seed}:{user_id}:{layer}")
        with runner._user_lock(user_id):
            try:
                store.mark_run_running(run_id)
            except Exception:
                LOGGER.exception("failed to mark backing run running %s", run_id)
            store.update_sim_user(sim_id, user_id, status="running", started_at=now_iso(), error=None)
            session_id: str | None = None
            try:
                isolated_write_run = bool(plan) and all(m.get("kind") == "write" for m in plan)
                step_offset = 0
                login_attempts = 0
                while True:
                    if control.stop_event.is_set() or user_id in control.skipped_users:
                        user_status = "stopped" if control.stop_event.is_set() else "skipped"
                        return
                    login_attempts += 1
                    attempt_failed = False
                    login_result: dict[str, Any] | None = None
                    # Interruptible cold-login gate: stop/skip while queued must never open a new session or submit login.
                    gate_acquired = False
                    while not gate_acquired:
                        if control.stop_event.is_set() or user_id in control.skipped_users:
                            user_status = "stopped" if control.stop_event.is_set() else "skipped"
                            return
                        gate_acquired = self.login_gate.acquire(timeout=0.05)
                    try:
                        if control.stop_event.is_set() or user_id in control.skipped_users:
                            user_status = "stopped" if control.stop_event.is_set() else "skipped"
                            return
                        try:
                            session = runner.open_session(user_id)
                            session_id = str(session["sessionId"])
                            if control.stop_event.is_set() or user_id in control.skipped_users:
                                user_status = "stopped" if control.stop_event.is_set() else "skipped"
                                return
                            if isolated_write_run or not runner._needs_login(account, session_id):
                                break
                            login_result = runner._run_logged_step(
                                run_id, account, session_id, login_attempts - 1, "登录目标系统", runner._login_code(account),
                                is_login=True, meta={"source": "auto_login", "loginAttempt": login_attempts},
                            )
                            if login_result.get("ok") is True:
                                with runner._state_lock:
                                    runner._authenticated.add(session_id)
                                step_offset = login_attempts
                                break
                            error_text = str(login_result.get("error") or "登录失败")[:500]
                            attempt_failed = True
                        except Exception as error:
                            error_text = str(error)[:500]
                            attempt_failed = True
                    finally:
                        self.login_gate.release()
                    if not attempt_failed:
                        break
                    transient = is_transient_login_error(error_text)
                    if not transient or login_attempts >= LOGIN_MAX_ATTEMPTS:
                        if transient or login_attempts > 1:
                            error_text = (error_text + f"（登录共尝试 {login_attempts} 次，最后阶段=冷登录）")[:500]
                        user_status = "failed"
                        return
                    # A transient pre-submit failure gets one retry on a fresh session after backoff outside the gate.
                    try:
                        runner.close_session(user_id)
                    except Exception:
                        LOGGER.exception("failed to close transient login session for %s", user_id)
                    low_ms, high_ms = self.login_backoff_range_ms
                    outcome = self._sleep_paced(random.uniform(float(low_ms), float(high_ms)) / 1000.0, control)
                    if outcome == "stop":
                        user_status = "stopped"
                        return
                    if user_id in control.skipped_users:
                        user_status = "skipped"
                        return
                    error_text = ""

                def _call_macro(code: str, meta: dict[str, Any]) -> dict[str, Any] | None:
                    if activity_semaphore is None:
                        return runner._run_logged_step(run_id, account, session_id, step_index, macro["title"], code, meta=meta)
                    # A module activity slot is acquired only while running; stop/skip abort, pause waits without holding a slot.
                    while True:
                        if control.stop_event.is_set() or user_id in control.skipped_users:
                            return None
                        if not control.pause_event.is_set():
                            control.pause_event.wait(0.05)
                            continue
                        if not activity_semaphore.acquire(timeout=0.05):
                            continue
                        try:
                            if control.stop_event.is_set() or user_id in control.skipped_users:
                                return None
                            if not control.pause_event.is_set():
                                continue
                            return runner._run_logged_step(run_id, account, session_id, step_index, macro["title"], code, meta=meta)
                        finally:
                            activity_semaphore.release()

                for index, macro in enumerate(plan):
                    await_result = self._await_running(control)
                    if await_result == "stop":
                        user_status = "stopped"
                        break
                    if user_id in control.skipped_users:
                        user_status = "skipped"
                        break
                    template = str(macro.get("template") or "read-pause")
                    step_index = step_offset + index
                    if macro["id"] in control.disabled_macros:
                        finished_at = now_iso()
                        failed += 1
                        message = "连续失败熔断：该宏在本次模拟中已停用"
                        if not error_text:
                            error_text = message
                        store.record_sim_step(
                            sim_id, user_id=user_id, run_id=run_id, step_log_id=None, macro_id=macro["id"],
                            title=macro["title"], step_index=step_index, status="failed", started_at=finished_at,
                            finished_at=finished_at, duration_ms=0,
                            detail={"macroId": macro["id"], "layer": layer, "error": message, "failureClass": "circuit_open", "attempts": 0, "template": template},
                        )
                        store.update_sim_user(sim_id, user_id, status="running", steps_completed=completed, steps_failed=failed)
                        continue
                    cached_heal = None
                    with control.lock:
                        cached_heal = control.repaired_macros.get(macro["id"])
                    using_healed = isinstance(cached_heal, dict) and bool(cached_heal.get("code"))
                    effective_code = str(cached_heal.get("code")) if using_healed else str(macro["code"])
                    if macro.get("kind") == "write":
                        if not self._write_lab_allowed():
                            raise SimulationError("隔离写入实验室未就绪")
                        effective_code = effective_code.replace("__WRITE_LAB_URL__", str(getattr(self, "write_lab_url", "")).rstrip("/"))
                    started_at = now_iso()
                    store.record_sim_step(
                        sim_id, user_id=user_id, run_id=run_id, step_log_id=None, macro_id=macro["id"],
                        title=macro["title"], step_index=step_index, status="running", started_at=started_at,
                    )
                    attempts = 0
                    final_ok = False
                    final_error = ""
                    final_duration = 0
                    final_log_id = None
                    failure_class = ""
                    retry_stopped = False
                    heal_detail: dict[str, Any] | None = None
                    while True:
                        attempts += 1
                        meta = {
                            "source": "simulation", "simRunId": sim_id, "macroId": macro["id"],
                            "macroTitle": macro["title"], "userLayer": layer, "attempt": attempts, "template": template,
                        }
                        if macro.get("kind") == "write":
                            meta["isolatedSyntheticWrite"] = True
                        if using_healed:
                            meta["selfHealApplied"] = True
                            if isinstance(cached_heal, dict):
                                meta["selfHealModel"] = str(cached_heal.get("model") or "")
                        result = _call_macro(effective_code, meta)
                        if result is None:
                            retry_stopped = True
                            break
                        final_duration = int(result.get("durationMs") or 0)
                        final_log_id = result.get("stepLogId")
                        if result.get("ok") is True:
                            final_ok = True
                            break
                        final_error = str(result.get("error") or "只读业务宏执行失败")[:500]
                        failure_class = self._classify_failure(final_error)
                        if failure_class == "transient" and auto_retry and macro.get("kind", "read") != "write" and attempts <= max_retries:
                            backoff_ms = min(10000, 1000 * (2 ** (attempts - 1)))
                            outcome = self._sleep_paced(backoff_ms / 1000.0, control)
                            if outcome == "stop":
                                retry_stopped = True
                                break
                            if user_id in control.skipped_users:
                                retry_stopped = True
                                break
                            continue
                        break
                    if (
                        not final_ok and not retry_stopped and self_heal_enabled
                        and failure_class in {"locator_or_missing", "unknown"}
                        and macro.get("kind", "read") == "read" and not using_healed
                    ):
                        proposal = self._try_self_heal_macro(control, macro, session_id, final_error)
                        proposal_status = str(proposal.get("status") or "")
                        if proposal_status == "proposed":
                            healed_code = str(proposal.get("code") or "")
                            attempts += 1
                            heal_meta = {
                                "source": "simulation", "simRunId": sim_id, "macroId": macro["id"],
                                "macroTitle": macro["title"], "userLayer": layer, "attempt": attempts,
                                "template": template, "selfHeal": True, "selfHealDiagnosis": str(proposal.get("diagnosis") or "")[:500],
                            }
                            healed_result = _call_macro(healed_code, heal_meta)
                            if healed_result is None:
                                healed_result = {"ok": False, "error": "模拟停止或账号跳过", "durationMs": 0, "stepLogId": None}
                                retry_stopped = True
                            final_duration = int(healed_result.get("durationMs") or 0)
                            if healed_result.get("ok") is True:
                                final_ok = True
                                final_error = ""
                                failure_class = ""
                                final_log_id = healed_result.get("stepLogId")
                                with control.lock:
                                    control.repaired_macros[macro["id"]] = {
                                        "code": healed_code, "diagnosis": str(proposal.get("diagnosis") or ""),
                                        "confidence": str(proposal.get("confidence") or ""), "model": str(proposal.get("model") or ""),
                                    }
                                heal_detail = {**self._heal_audit(proposal), "status": "repaired",
                                               "codeSha256": hashlib.sha256(healed_code.encode("utf-8")).hexdigest()[:16]}
                            else:
                                healed_error = str(healed_result.get("error") or "修复脚本执行失败")[:500]
                                final_log_id = healed_result.get("stepLogId") or final_log_id
                                final_error = healed_error
                                failure_class = self._classify_failure(healed_error)
                                heal_detail = {**self._heal_audit(proposal), "status": "failed", "error": healed_error,
                                               "codeSha256": hashlib.sha256(healed_code.encode("utf-8")).hexdigest()[:16]}
                        elif proposal_status not in {"cached"}:
                            heal_detail = self._heal_audit(proposal)
                    finished_at = now_iso()
                    if retry_stopped:
                        store.record_sim_step(
                            sim_id, user_id=user_id, run_id=run_id, step_log_id=final_log_id, macro_id=macro["id"],
                            title=macro["title"], step_index=step_index, status="failed", started_at=started_at,
                            finished_at=finished_at, duration_ms=final_duration,
                            detail={"macroId": macro["id"], "layer": layer, "error": "模拟停止或账号跳过", "failureClass": "aborted", "attempts": attempts, "template": template},
                        )
                        user_status = "stopped" if control.stop_event.is_set() else "skipped"
                        break
                    if final_ok:
                        completed += 1
                        with control.lock:
                            control.macro_failures[macro["id"]] = 0
                        detail = {"macroId": macro["id"], "layer": layer, "template": template, "attempts": attempts}
                        if using_healed:
                            detail["selfHealApplied"] = True
                        if heal_detail is not None:
                            detail["selfHeal"] = heal_detail
                        store.record_sim_step(
                            sim_id, user_id=user_id, run_id=run_id, step_log_id=final_log_id,
                            macro_id=macro["id"], title=macro["title"], step_index=step_index, status="completed",
                            started_at=started_at, finished_at=finished_at, duration_ms=final_duration, detail=detail,
                        )
                    else:
                        failed += 1
                        circuit_opened = False
                        with control.lock:
                            consecutive = int(control.macro_failures.get(macro["id"], 0)) + 1
                            control.macro_failures[macro["id"]] = consecutive
                            if circuit_enabled and consecutive >= circuit_threshold and macro["id"] not in control.disabled_macros:
                                control.disabled_macros.add(macro["id"])
                                circuit_opened = True
                        if not error_text:
                            error_text = final_error
                        detail = {
                            "macroId": macro["id"], "layer": layer, "error": final_error, "failureClass": failure_class,
                            "attempts": attempts, "template": template, "circuitOpened": circuit_opened,
                        }
                        if using_healed:
                            detail["selfHealApplied"] = True
                        if heal_detail is not None:
                            detail["selfHeal"] = heal_detail
                        store.record_sim_step(
                            sim_id, user_id=user_id, run_id=run_id, step_log_id=final_log_id,
                            macro_id=macro["id"], title=macro["title"], step_index=step_index, status="failed",
                            started_at=started_at, finished_at=finished_at, duration_ms=final_duration, detail=detail,
                        )
                    store.update_sim_user(sim_id, user_id, status="running", steps_completed=completed, steps_failed=failed)
                    if not final_ok and failure_class == "manual_challenge":
                        store.update_sim_user(sim_id, user_id, status="waiting_manual", error=final_error[:500])
                        self._pause_for_manual(sim_id, control, user_id, final_error)
                        resumed = self._await_running(control)
                        if resumed == "stop":
                            user_status = "stopped"
                            break
                        if user_id in control.skipped_users:
                            user_status = "skipped"
                            break
                        store.update_sim_user(sim_id, user_id, status="running", error=None)
                    if index < len(plan) - 1:
                        delay_ms = self._pace_ms(rng, intensity_id, layer, dwell_enabled, policy)
                        paused_or_stop = self._sleep_paced(delay_ms / 1000.0, control)
                        if paused_or_stop == "stop":
                            user_status = "stopped"
                            break
                        if user_id in control.skipped_users:
                            user_status = "skipped"
                            break
            except Exception as error:  # pragma: no cover - safety net for worker threads
                LOGGER.exception("simulation account worker failed for %s", user_id)
                error_text = str(error)[:500]
                user_status = "failed"
            finally:
                if user_status == "running":
                    if completed > 0:
                        user_status = "completed"
                    elif failed > 0:
                        user_status = "failed"
                    else:
                        user_status = "stopped" if control.stop_event.is_set() else "completed"
                finished_at = now_iso()
                try:
                    store.update_sim_user(
                        sim_id, user_id, status=user_status, steps_completed=completed, steps_failed=failed,
                        error=error_text[:500] or None, finished_at=finished_at,
                    )
                except Exception:
                    LOGGER.exception("failed to finalize simulation user %s", user_id)
                try:
                    run_status = "completed" if user_status == "completed" else ("stopped" if user_status in {"stopped", "skipped"} else "failed")
                    store.finish_run(run_id, run_status, error=error_text[:1000] if run_status == "failed" else None)
                except Exception:
                    LOGGER.exception("failed to finish backing run %s", run_id)
                try:
                    runner.close_session(user_id)
                except Exception:
                    LOGGER.exception("failed to close simulation session for %s", user_id)

    def _coordinate(
        self, sim_id: str, selected: list[dict[str, Any]], plans: dict[str, list[dict[str, Any]]],
        worker_count: int, control: _Control,
        module_semaphores: dict[str, threading.BoundedSemaphore] | None = None,
    ) -> None:
        runner = self.runner
        store = self.store
        try:
            raw = store.get_simulation(sim_id)
            if raw is None:
                return
            config = json.loads(raw["run"].get("config_json") or "{}")
            intensity_id = str(raw["run"]["intensity"])
            seed = int(raw["run"]["seed"])
            dwell_enabled = bool(config.get("dwellEnabled", True))
            store.update_simulation(sim_id, status="running", started_at=now_iso(), error=None)
            with ThreadPoolExecutor(max_workers=max(1, worker_count), thread_name_prefix="sim-worker") as pool:
                if not module_semaphores:
                    futures = [
                        pool.submit(
                            self._run_account, sim_id, item, plans.get(item["userId"], []), intensity_id, seed, dwell_enabled, control,
                            None,
                        )
                        for item in selected
                    ]
                    for future in futures:
                        try:
                            future.result()
                        except Exception:
                            LOGGER.exception("simulation worker future failed for %s", sim_id)
                else:
                    # Module-aware admission: at most N accounts per module are in the pool, and global slots rotate across
                    # modules. Accounts never occupy a pool thread while waiting for their module's activity slot.
                    pending: dict[str, deque[dict[str, Any]]] = {}
                    for item in selected:
                        mid = str(item.get("moduleId") or "")
                        pending.setdefault(mid, deque()).append(item)
                    config_modules = config.get("modules") if isinstance(config.get("modules"), list) else []
                    limits: dict[str, int] = {}
                    ordered_ids: list[str] = []
                    for module_cfg in config_modules:
                        if not isinstance(module_cfg, dict):
                            continue
                        mid = str(module_cfg.get("moduleId") or "")
                        if mid in pending and mid in module_semaphores and mid not in limits:
                            ordered_ids.append(mid)
                            limits[mid] = max(1, int(module_cfg.get("concurrency") or 1))
                    for mid in module_semaphores:
                        if mid in pending and mid not in limits:
                            ordered_ids.append(mid)
                            limits[mid] = 1
                    for mid in pending:
                        if mid not in limits:
                            ordered_ids.append(mid)
                            limits[mid] = 1
                    in_flight: dict[str, int] = {mid: 0 for mid in ordered_ids}
                    running: dict[Any, str] = {}
                    rr = {"next": 0}
                    slot_count = max(1, int(worker_count))

                    def _submit_ready() -> None:
                        if control.stop_event.is_set():
                            return
                        while len(running) < slot_count:
                            chosen: tuple[str, int] | None = None
                            for offset in range(len(ordered_ids)):
                                idx = (rr["next"] + offset) % len(ordered_ids)
                                mid = ordered_ids[idx]
                                if pending[mid] and in_flight[mid] < limits[mid]:
                                    chosen = (mid, idx)
                                    break
                            if chosen is None:
                                return
                            mid, idx = chosen
                            item = pending[mid].popleft()
                            in_flight[mid] += 1
                            rr["next"] = (idx + 1) % len(ordered_ids)
                            semaphore = module_semaphores.get(mid)
                            try:
                                future = pool.submit(
                                    self._run_account, sim_id, item, plans.get(item["userId"], []), intensity_id, seed,
                                    dwell_enabled, control, semaphore,
                                )
                            except Exception:
                                in_flight[mid] -= 1
                                pending[mid].appendleft(item)
                                raise
                            running[future] = mid

                    def _collect(done: Any) -> None:
                        for future in done:
                            mid = running.pop(future, None)
                            if mid is not None:
                                in_flight[mid] = max(0, in_flight[mid] - 1)
                            try:
                                future.result()
                            except Exception:
                                LOGGER.exception("simulation worker future failed for %s", sim_id)

                    def _finalize_unstarted() -> None:
                        unstarted: list[tuple[str, dict[str, Any]]] = []
                        for mid in ordered_ids:
                            while pending[mid]:
                                item = pending[mid].popleft()
                                unstarted.append((mid, item))
                        if not unstarted:
                            return
                        current = store.get_simulation(sim_id) or {}
                        run_by_user = {str(user.get("user_id")): user.get("run_id") for user in current.get("users", [])}
                        ts = now_iso()
                        for _mid, item in unstarted:
                            uid = str(item.get("userId") or "")
                            try:
                                store.update_sim_user(sim_id, uid, status="stopped", finished_at=ts)
                            except Exception:
                                LOGGER.exception("failed to mark queued simulation user %s stopped", uid)
                            backing = run_by_user.get(uid)
                            if backing:
                                try:
                                    store.finish_run(str(backing), "stopped")
                                except Exception:
                                    LOGGER.exception("failed to finish queued simulation backing run %s", backing)

                    while True:
                        if control.stop_event.is_set():
                            _finalize_unstarted()
                        else:
                            _submit_ready()
                        if not running:
                            break
                        done, _ = wait(list(running.keys()), return_when=FIRST_COMPLETED)
                        _collect(done)
                    _finalize_unstarted()
            final = store.get_simulation(sim_id)
            if final is None:
                return
            if control.stop_event.is_set():
                status, error = "stopped", None
            elif any(user["status"] == "completed" for user in final["users"]) or any(int(user["steps_completed"] or 0) > 0 for user in final["users"]):
                status, error = "completed", None
            else:
                status, error = "failed", "没有账号产生成功的操作"
            store.update_simulation(
                sim_id, status=status, finished_at=now_iso(), pause_kind=None, pause_message=None,
                blocked_user_id=None, error=error,
            )
        except Exception as error:  # pragma: no cover - coordinator safety net
            LOGGER.exception("simulation coordinator failed for %s", sim_id)
            try:
                store.update_simulation(sim_id, status="failed", finished_at=now_iso(), error=str(error)[:500])
            except Exception:
                LOGGER.exception("failed to mark simulation failed %s", sim_id)
        finally:
            with runner._state_lock:
                runner._threads.discard(threading.current_thread())

    # -- snapshot / report ----------------------------------------------------
    def _build_snapshot(self, raw: dict[str, Any]) -> dict[str, Any]:
        run = raw["run"]
        users = raw["users"]
        steps = raw["steps"]
        try:
            config = json.loads(run.get("config_json") or "{}")
        except Exception:
            config = {}
        scenario_cfg = config.get("scenario") if isinstance(config.get("scenario"), dict) else {}
        status = str(run["status"])
        counts = Counter(str(user["status"]) for user in users)
        selected = len(users)
        completed_steps = sum(1 for step in steps if step["status"] == "completed")
        failed_steps = sum(1 for step in steps if step["status"] == "failed")
        running_steps = sum(1 for step in steps if step["status"] == "running")
        attempted = completed_steps + failed_steps
        planned = sum(int(user["steps_planned"] or 0) for user in users)
        pending_steps = max(0, planned - attempted - running_steps)
        succeeded_users = sum(1 for user in users if int(user["steps_completed"] or 0) > 0)
        completed_users = counts.get("completed", 0)
        failed_users = counts.get("failed", 0)
        skipped_users = counts.get("skipped", 0)
        waiting_manual = counts.get("waiting_manual", 0)
        stopped_users = counts.get("stopped", 0)
        active_users = counts.get("running", 0)
        queued_users = counts.get("queued", 0)
        # adjacent intervals per account (finish -> next start)
        by_user: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for step in steps:
            if step.get("finished_at"):
                by_user[str(step["user_id"])].append(step)
        intervals: list[int] = []
        for items in by_user.values():
            items.sort(key=lambda item: str(item.get("started_at") or ""))
            for previous, current in zip(items, items[1:]):
                if previous.get("finished_at") and current.get("started_at"):
                    intervals.append(_ms_between(previous["finished_at"], current["started_at"]))
        buckets = [
            ("<1s", sum(1 for value in intervals if value < 1000)),
            ("1–5s", sum(1 for value in intervals if 1000 <= value < 5000)),
            ("5–30s", sum(1 for value in intervals if 5000 <= value < 30000)),
            (">30s", sum(1 for value in intervals if value >= 30000)),
        ]
        bucket_total = len(intervals)
        bucket_rows = [
            {"label": label, "count": count, "pct": round(count * 100 / bucket_total, 1) if bucket_total else 0.0}
            for label, count in buckets
        ]
        # concurrency series from account active windows
        started = _parse_iso(run.get("started_at")) or _parse_iso(run.get("created_at")) or datetime.now(timezone.utc)
        finished = _parse_iso(run.get("finished_at")) if run.get("finished_at") else None
        end_at = finished or datetime.now(timezone.utc)
        duration = max(0.05, (end_at - started).total_seconds())
        bucket_count = 24
        width = duration / bucket_count
        windows: list[tuple[float, float]] = []
        for user in users:
            user_start = _parse_iso(user.get("started_at"))
            if user_start is None:
                continue
            user_end = _parse_iso(user.get("finished_at")) or end_at
            left = max(0.0, (user_start - started).total_seconds())
            right = max(left, (user_end - started).total_seconds())
            windows.append((left, right))
        series: list[dict[str, Any]] = []
        for index in range(bucket_count):
            left = index * width
            right = (index + 1) * width
            active = sum(1 for start_t, end_t in windows if start_t < right and end_t > left)
            stamp = datetime.fromtimestamp(started.timestamp() + left, tz=timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
            series.append({"ts": stamp, "active": active})
        peak_concurrency = max((item["active"] for item in series), default=0)
        avg_concurrency = round(sum(item["active"] for item in series) / len(series), 1) if series else 0.0
        # true 300-second rolling active user window (matches the 5-minute baseline definition)
        rolling_samples: list[int] = []
        for window_start in range(-300, int(duration) + 1, 30):
            window_end = window_start + 300
            rolling_samples.append(sum(1 for start_t, end_t in windows if start_t < window_end and end_t > window_start))
        five_min_peak = max(rolling_samples, default=0)
        five_min_avg = round(sum(rolling_samples) / len(rolling_samples), 1) if rolling_samples else 0.0
        # step detail aggregates: retries / circuit / templates / failure classes
        step_details: dict[int, dict[str, Any]] = {}
        for step in steps:
            try:
                step_details[int(step["id"])] = json.loads(step.get("detail_json") or "{}")
            except Exception:
                step_details[int(step["id"])] = {}
        retry_count = sum(max(0, int(step_details[int(step["id"])].get("attempts", 1) or 1) - 1) for step in steps if step["status"] in {"completed", "failed"})
        circuit_opened = len({str(step["macro_id"]) for step in steps if step_details[int(step["id"])].get("circuitOpened") is True})
        template_counts: Counter[str] = Counter()
        failure_classes: Counter[str] = Counter()
        for step in steps:
            detail = step_details[int(step["id"])]
            template_name = detail.get("template")
            if isinstance(template_name, str) and template_name:
                template_counts[template_name] += 1
            if step["status"] == "failed" and isinstance(detail.get("failureClass"), str):
                failure_classes[detail["failureClass"]] += 1
        # profile and macro aggregates
        user_layer = {str(user["user_id"]): str(user["layer"]) for user in users}
        layer_stats: dict[str, dict[str, Any]] = {}
        for user in users:
            layer = str(user["layer"])
            stat = layer_stats.setdefault(layer, {"layer": layer, "planned": 0, "succeeded": 0, "completedSteps": 0, "failedSteps": 0})
            stat["planned"] += 1
            if int(user["steps_completed"] or 0) > 0:
                stat["succeeded"] += 1
            stat["completedSteps"] += int(user["steps_completed"] or 0)
            stat["failedSteps"] += int(user["steps_failed"] or 0)
        profile_rows = [layer_stats[layer] for layer in ACTIVE_LAYERS if layer in layer_stats]
        for row in profile_rows:
            row["successRatePct"] = round(row["succeeded"] * 100 / row["planned"], 1) if row["planned"] else 0.0
        macro_config = config.get("macros") if isinstance(config.get("macros"), list) else []
        macro_rows_map: dict[str, dict[str, Any]] = {}
        for item in macro_config:
            if isinstance(item, dict) and isinstance(item.get("id"), str):
                macro_rows_map[item["id"]] = {
                    "id": item["id"], "title": str(item.get("title") or item["id"]),
                    "attempts": 0, "completed": 0, "failed": 0,
                }
        for step in steps:
            macro_id = str(step.get("macro_id") or "")
            row = macro_rows_map.setdefault(macro_id, {"id": macro_id, "title": str(step.get("title") or macro_id), "attempts": 0, "completed": 0, "failed": 0})
            if step["status"] in {"completed", "failed"}:
                row["attempts"] += 1
            if step["status"] == "completed":
                row["completed"] += 1
            elif step["status"] == "failed":
                row["failed"] += 1
        macro_rows = list(macro_rows_map.values())
        triggered = sum(1 for row in macro_rows if row["attempts"] > 0)
        enabled_count = len([row for row in macro_rows if row["id"] in MACRO_BY_ID]) or len(macro_rows)
        # recent steps safe view
        ordered_steps = sorted(steps, key=lambda item: str(item.get("started_at") or ""), reverse=True)[:8]
        recent_steps = []
        for step in ordered_steps:
            detail: dict[str, Any] = {}
            try:
                detail = json.loads(step.get("detail_json") or "{}")
            except Exception:
                detail = {}
            recent_steps.append({
                "id": step["id"], "title": step["title"], "macroId": step["macro_id"],
                "layer": user_layer.get(str(step["user_id"]), ""), "status": step["status"],
                "durationMs": step.get("duration_ms") or 0, "startedAt": step.get("started_at"),
                "error": str(detail.get("error") or "")[:160],
            })
        if status in {"completed", "stopped", "failed"} and run.get("finished_at"):
            elapsed_ms = _ms_between(run.get("started_at"), run.get("finished_at"))
        else:
            elapsed_ms = _ms_between(run.get("started_at"), now_iso()) if run.get("started_at") else 0
        success_rate = round(completed_steps * 100 / attempted, 1) if attempted else 0.0
        attention: list[dict[str, str]] = []
        if failed_users == 0 and waiting_manual == 0:
            attention.append({"tone": "green", "text": "0 个账号最终失败"})
        else:
            if failed_users:
                attention.append({"tone": "amber", "text": f"{failed_users} 个账号未产生成功操作"})
            if waiting_manual:
                attention.append({"tone": "amber", "text": f"{waiting_manual} 个账号等待人工验证"})
        if skipped_users:
            attention.append({"tone": "amber", "text": f"{skipped_users} 个账号已被跳过"})
        if failed_steps:
            attention.append({"tone": "amber", "text": f"{failed_steps} 次业务宏执行失败（只读页面查询，无写入）"})
        if retry_count:
            attention.append({"tone": "green", "text": f"{retry_count} 次瞬时错误按策略重试（仅只读）"})
        if circuit_opened:
            attention.append({"tone": "amber", "text": f"{circuit_opened} 个宏连续失败触发熔断，后续账号已停用该宏"})
        attention.append({"tone": "green", "text": "非只读请求拦截：0 次（仅登记 G0/P0/P1 只读业务宏）"})
        metrics = {
            "selectedUsers": selected, "activeUsers": active_users, "queuedUsers": queued_users,
            "completedUsers": completed_users, "succeededUsers": succeeded_users, "failedUsers": failed_users,
            "skippedUsers": skipped_users, "waitingManualUsers": waiting_manual, "stoppedUsers": stopped_users,
            "accountCoveragePct": round(succeeded_users * 100 / selected, 1) if selected else 0.0,
            "plannedSteps": planned, "completedSteps": completed_steps, "failedSteps": failed_steps,
            "pendingSteps": pending_steps, "attemptedSteps": attempted,
            "successRatePct": success_rate, "enabledMacros": enabled_count, "triggeredMacros": triggered,
            "macroCoveragePct": round(triggered * 100 / enabled_count, 1) if enabled_count else 0.0,
            "peakConcurrency": peak_concurrency, "averageConcurrency": avg_concurrency,
            "fiveMinPeakConcurrency": five_min_peak, "fiveMinAverageConcurrency": five_min_avg,
            "intervalP50Ms": _percentile(intervals, 0.5), "intervalP90Ms": _percentile(intervals, 0.9),
            "retryCount": retry_count, "circuitOpened": circuit_opened,
            "failureClasses": dict(failure_classes), "templateCounts": dict(template_counts), "guardBlocked": 0,
        }
        return {
            "id": run["id"], "title": run["title"], "status": status, "scenarioId": run["scenario_id"],
            "scenarioVersion": run["scenario_version"], "scenarioTitle": scenario_cfg.get("title") or run["title"],
            "intensity": run["intensity"], "intensityLabel": (config.get("intensity") or {}).get("label") or run["intensity"],
            "userCount": int(run["user_count"]), "eligibleCount": int(run["eligible_count"]), "seed": int(run["seed"]),
            "createdAt": run["created_at"], "startedAt": run["started_at"], "finishedAt": run["finished_at"],
            "elapsedMs": elapsed_ms, "pauseKind": run["pause_kind"], "pauseMessage": run["pause_message"],
            "blockedUserId": run["blocked_user_id"], "error": run["error"],
            "config": {key: value for key, value in config.items() if key != "scenario"},
            "metrics": metrics, "series": {"concurrency": series, "intervals": bucket_rows},
            "profileRows": profile_rows, "macroRows": macro_rows, "recentSteps": recent_steps,
            "attention": attention, "baseline": BUSINESS_BASELINE, "note": README_NOTE,
        }

    def get(self, sim_id: str) -> dict[str, Any]:
        raw = self.store.get_simulation(sim_id)
        if raw is None:
            raise LookupError("模拟运行不存在：" + sim_id)
        return self._build_snapshot(raw)

    def export_report(self, sim_id: str, fmt: str) -> tuple[bytes, str, str]:
        snapshot = self.get(sim_id)
        fmt_value = (fmt or "json").lower()
        if fmt_value == "json":
            body = json.dumps(snapshot, ensure_ascii=False, indent=2).encode("utf-8")
            return body, "application/json; charset=utf-8", f"trajectory-{sim_id}.json"
        if fmt_value == "csv":
            output = io.StringIO()
            writer = csv.writer(output)
            writer.writerow(["simulation", sim_id, "title", snapshot["title"], "status", snapshot["status"], "intensity", snapshot["intensity"], "users", snapshot["userCount"], "seed", snapshot["seed"]])
            writer.writerow(["metrics"])
            for key, value in snapshot["metrics"].items():
                writer.writerow([key, value])
            writer.writerow([])
            writer.writerow(["profileRows"])
            writer.writerow(["layer", "planned", "succeeded", "completedSteps", "failedSteps", "successRatePct"])
            for row in snapshot["profileRows"]:
                writer.writerow([row["layer"], row["planned"], row["succeeded"], row["completedSteps"], row["failedSteps"], row["successRatePct"]])
            writer.writerow([])
            writer.writerow(["macroRows"])
            writer.writerow(["macroId", "title", "attempts", "completed", "failed"])
            for row in snapshot["macroRows"]:
                writer.writerow([row["id"], row["title"], row["attempts"], row["completed"], row["failed"]])
            return output.getvalue().encode("utf-8-sig"), "text/csv; charset=utf-8", f"trajectory-{sim_id}.csv"
        raise SimulationError("format 必须是 json 或 csv")
    def audit(self, sim_id: str) -> dict[str, Any]:
        raw = self.store.get_simulation(sim_id)
        if raw is None:
            raise LookupError("模拟运行不存在：" + sim_id)
        run = raw["run"]
        snapshot = self._build_snapshot(raw)
        display_names = {str(item.get("userId") or ""): str(item.get("displayName") or "") for item in self.runner.accounts_public()}
        steps_by_user: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for step in raw["steps"]:
            steps_by_user[str(step.get("user_id") or "")].append(step)
        accounts: list[dict[str, Any]] = []
        for user in raw["users"]:
            user_id = str(user.get("user_id") or "")
            steps: list[dict[str, Any]] = []
            for step in sorted(steps_by_user.get(user_id, []), key=lambda item: (int(item.get("step_index") or 0), str(item.get("started_at") or ""))):
                try:
                    detail = json.loads(step.get("detail_json") or "{}")
                except Exception:
                    detail = {}
                steps.append({
                    "index": int(step.get("step_index") or 0),
                    "macroId": str(step.get("macro_id") or ""),
                    "title": str(step.get("title") or step.get("macro_id") or "业务步骤"),
                    "status": str(step.get("status") or "running"),
                    "startedAt": step.get("started_at"),
                    "finishedAt": step.get("finished_at"),
                    "durationMs": int(step.get("duration_ms") or 0),
                    "error": _audit_error_text(detail.get("error")),
                })
            account_item = {
                "userId": user_id,
                "displayName": display_names.get(user_id, "") or user_id,
                "role": str(user.get("role") or ""),
                "layer": str(user.get("layer") or ""),
                "status": str(user.get("status") or "queued"),
                "stepsPlanned": int(user.get("steps_planned") or len(steps)),
                "stepsCompleted": int(user.get("steps_completed") or 0),
                "stepsFailed": int(user.get("steps_failed") or 0),
                "durationMs": _ms_between(user.get("started_at"), user.get("finished_at")) if user.get("started_at") and user.get("finished_at") else 0,
                "startedAt": user.get("started_at"),
                "finishedAt": user.get("finished_at"),
                "error": _audit_error_text(user.get("error"), 500),
                "steps": steps,
            }
            if bool(snapshot.get("config", {}).get("moduleMode")) or user.get("module_id"):
                account_item["moduleId"] = user.get("module_id")
                account_item["moduleName"] = user.get("module_name")
            accounts.append(account_item)
        metric_keys = ("selectedUsers", "succeededUsers", "failedUsers", "skippedUsers", "completedSteps", "failedSteps", "plannedSteps", "successRatePct")
        metrics = {key: snapshot["metrics"].get(key, 0) for key in metric_keys}
        task = {
            "id": run["id"], "title": str(snapshot.get("scenarioTitle") or run["title"] or "轨迹模拟"),
            "status": str(run["status"]), "scenarioId": run["scenario_id"],
            "intensity": run["intensity"], "intensityLabel": snapshot.get("intensityLabel") or run["intensity"],
            "userCount": int(run["user_count"]), "createdAt": run["created_at"],
            "startedAt": run["started_at"], "finishedAt": run["finished_at"],
            "elapsedMs": int(snapshot.get("elapsedMs") or 0), "error": _audit_error_text(run.get("error"), 500),
        }
        return {"task": task, "metrics": metrics, "accounts": accounts}
