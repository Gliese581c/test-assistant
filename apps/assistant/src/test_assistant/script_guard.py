"""Static guards for imported action scripts: JS syntax checking and read/write script policies.

Untrusted scripts are never executed here. Syntax checking compiles each script in an
isolated Node.js ``vm.Script`` (parse only, never run) when Node.js is available, with a
pure-Python lexer fallback that checks token/bracket structure without executing anything.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .llm import validate_model_cell
from .planner import validate_readonly_cell

MAX_SCRIPT_CHARS = 30000

_NODE_CHECKER = r"""
const vm = require('node:vm');
let chunks = [];
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  let items;
  try { items = JSON.parse(chunks.join('')); } catch (e) { process.stdout.write(JSON.stringify({fatal: String((e && e.message) || e)})); return; }
  const results = [];
  for (const item of items) {
    const code = String((item && item.code) || '');
    const lines = code.split(/\r\n|\r|\n/).length;
    try {
      new vm.Script('(async function __action_asset_check__(){\n' + code + '\n})', {filename: 'macro_check.js'});
      results.push(null);
    } catch (err) {
      const message = String((err && err.message) || err || 'syntax error');
      const stack = String((err && err.stack) || '');
      const match = /macro_check\.js:(\d+)/.exec(stack);
      let line = match ? Number(match[1]) - 1 : null;
      if (line !== null) { line = Math.max(1, Math.min(lines, line)); }
      results.push({message, line});
    }
  }
  process.stdout.write(JSON.stringify({results}));
});
"""


def _find_node(explicit: str | None = None) -> str | None:
    if explicit and Path(explicit).is_file():
        return explicit
    configured = (os.environ.get("TEST_ASSISTANT_NODE") or "").strip()
    if configured and Path(configured).is_file():
        return configured
    return shutil.which("node")


class JsSyntaxChecker:
    """Batch JavaScript syntax checker; never executes the supplied scripts."""

    def __init__(self, node_executable: str | None = None) -> None:
        self.node = _find_node(node_executable)

    def check(self, scripts: list[tuple[str, str]]) -> dict[str, dict[str, Any]]:
        """Return ``{key: {"message": ..., "line": int | None}}`` for invalid scripts only."""
        invalid: dict[str, dict[str, Any]] = {}
        pending: list[tuple[str, str]] = []
        for key, code in scripts:
            if not isinstance(code, str) or code.strip() == "":
                invalid[key] = {"message": "脚本不能为空", "line": None}
            elif len(code) > MAX_SCRIPT_CHARS:
                invalid[key] = {"message": f"脚本过长（超过 {MAX_SCRIPT_CHARS} 字符）", "line": None}
            else:
                pending.append((key, code))
        if not pending:
            return invalid
        node_results = self._check_with_node(pending) if self.node else None
        if node_results is None:
            for key, code in pending:
                problem = check_js_syntax_fallback(code)
                if problem is not None:
                    invalid[key] = problem
            return invalid
        for (key, _code), problem in zip(pending, node_results):
            if problem is not None:
                invalid[key] = problem
        return invalid

    def _check_with_node(self, scripts: list[tuple[str, str]]) -> list[dict[str, Any] | None] | None:
        if not self.node:
            return None
        payload = json.dumps([{"key": key, "code": code} for key, code in scripts], ensure_ascii=False).encode("utf-8")
        env = dict(os.environ)
        env.pop("NODE_OPTIONS", None)
        kwargs: dict[str, Any] = {}
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            proc = subprocess.run([self.node, "-e", _NODE_CHECKER], input=payload, capture_output=True, timeout=30, env=env, **kwargs)
        except (OSError, subprocess.SubprocessError):
            return None
        if proc.returncode != 0:
            return None
        try:
            data = json.loads(proc.stdout.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        results = data.get('results') if isinstance(data, dict) else None
        if not isinstance(results, list) or len(results) != len(scripts):
            return None
        output: list[dict[str, Any] | None] = []
        for item in results:
            if item is None:
                output.append(None)
            elif isinstance(item, dict):
                line = item.get('line')
                output.append({"message": str(item.get("message") or "脚本语法错误"), "line": line if isinstance(line, int) else None})
            else:
                output.append({"message": "脚本语法错误", "line": None})
        return output


_REGEX_PRECEDERS = set("(,=:[!&|?{};+-*%<>~^")
_REGEX_KEYWORDS = {"return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"}
_KEYWORDS = {
    "await", "async", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
    "do", "else", "export", "extends", "finally", "for", "function", "if", "import", "in", "instanceof", "let",
    "new", "of", "return", "static", "super", "switch", "this", "throw", "try", "typeof", "var", "void", "while",
    "with", "yield",
}
_OPERATORS = (
    "...", "===", "!==", ">>>", "**=", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.",
    "++", "--", "+=", "-=", "*=", "/=", "%=", "**", "<<", ">>", "&=", "|=", "^=",
)
_BINARY_OPERATORS = {"+", "-", "*", "/", "%", "&&", "||", "??", "==", "===", "!=", "!==", "<", ">", "<=", ">=", "?", ":"}
_ASSIGN_OPERATORS = {"=", "+=", "-=", "*=", "/=", "%=", "**=", "&&=", "||=", "??=", "&=", "|=", "^=", "<<=", ">>=", ">>>="}


def _tokenize_js(code: str) -> tuple[list[dict[str, Any]] | None, dict[str, Any] | None]:
    tokens: list[dict[str, Any]] = []
    bracket_stack: list[tuple[str, int]] = []
    modes: list[str] = ["code"]
    i, line, n = 0, 1, len(code)
    prev: str | None = None
    while i < n:
        if modes[-1] == "template":
            ch = code[i]
            if ch == "\\":
                if i + 1 < n:
                    if code[i + 1] == "\n":
                        line += 1
                    i += 2
                    continue
                i += 1
                continue
            if ch == "`":
                modes.pop()
                tokens.append({"type": "template", "value": "`...`", "line": line})
                prev = "template"
                i += 1
                continue
            if ch == "$" and i + 1 < n and code[i + 1] == "{":
                modes.append("code")
                bracket_stack.append(("${", line))
                tokens.append({"type": "punct", "value": "${", "line": line})
                prev = "${"
                i += 2
                continue
            if ch == "\n":
                line += 1
            i += 1
            continue
        ch = code[i]
        if ch == "\n":
            line += 1
            i += 1
            continue
        if ch in " \t\r\f\v":
            i += 1
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "/":
            end = code.find("\n", i)
            i = n if end == -1 else end
            continue
        if ch == "/" and i + 1 < n and code[i + 1] == "*":
            end = code.find("*/", i + 2)
            if end == -1:
                return None, {"message": "块注释未闭合", "line": line}
            line += code.count("\n", i, end)
            i = end + 2
            continue
        if ch in ("'", '"'):
            quote, start_line, j, closed = ch, line, i + 1, False
            while j < n:
                c = code[j]
                if c == "\\":
                    if j + 1 < n and code[j + 1] == "\n":
                        line += 1
                    j += 2
                    continue
                if c == quote:
                    closed = True
                    j += 1
                    break
                if c == "\n":
                    return None, {"message": "字符串未闭合", "line": start_line}
                j += 1
            if not closed:
                return None, {"message": "字符串未闭合", "line": start_line}
            tokens.append({"type": "string", "value": code[i:j], "line": start_line})
            prev = "string"
            i = j
            continue
        if ch == "`":
            modes.append("template")
            prev = "template-start"
            i += 1
            continue
        if ch == "/" and (prev is None or prev in _REGEX_PRECEDERS or prev in _REGEX_KEYWORDS or prev == "op"):
            start_line, j, in_class, closed = line, i + 1, False, False
            while j < n:
                c = code[j]
                if c == "\\":
                    j += 2
                    continue
                if c == "\n":
                    return None, {"message": "正则表达式未闭合", "line": start_line}
                if c == "[":
                    in_class = True
                elif c == "]":
                    in_class = False
                elif c == "/" and not in_class:
                    closed = True
                    j += 1
                    break
                j += 1
            if not closed:
                return None, {"message": "正则表达式未闭合", "line": start_line}
            while j < n and code[j].isalpha():
                j += 1
            tokens.append({"type": "regex", "value": code[i:j], "line": start_line})
            prev = "regex"
            i = j
            continue
        if ch.isalpha() or ch in "_$":
            j = i + 1
            while j < n and (code[j].isalnum() or code[j] in "_$"):
                j += 1
            word = code[i:j]
            tokens.append({"type": "keyword" if word in _KEYWORDS else "ident", "value": word, "line": line})
            prev = word if word in _REGEX_KEYWORDS else "ident"
            i = j
            continue
        if ch.isdigit() or (ch == "." and i + 1 < n and code[i + 1].isdigit()):
            j = i + 1
            while j < n and (code[j].isalnum() or code[j] in "._"):
                j += 1
            tokens.append({"type": "number", "value": code[i:j], "line": line})
            prev = "number"
            i = j
            continue
        if ch in "()[]{}":
            if ch in "([{":
                bracket_stack.append((ch, line))
            else:
                if not bracket_stack:
                    return None, {"message": f"多余的右括号 {ch}", "line": line}
                open_ch, open_line = bracket_stack.pop()
                if open_ch == "${":
                    if ch != "}" or len(modes) <= 1:
                        return None, {"message": "模板表达式括号不匹配", "line": line}
                    modes.pop()
                    prev = "template"
                    tokens.append({"type": "punct", "value": ch, "line": line})
                    i += 1
                    continue
                pairs = {"(": ")", "[": "]", "{": "}"}
                if pairs[open_ch] != ch:
                    return None, {"message": f"括号不匹配：第 {open_line} 行的 {open_ch} 与第 {line} 行的 {ch}", "line": line}
            tokens.append({"type": "punct", "value": ch, "line": line})
            prev = ch
            i += 1
            continue
        if ch in ";,":
            tokens.append({"type": "punct", "value": ch, "line": line})
            prev = ch
            i += 1
            continue
        matched = None
        for operator in _OPERATORS:
            if code.startswith(operator, i):
                matched = operator
                break
        if matched is not None:
            tokens.append({"type": "op", "value": matched, "line": line})
            prev = "op"
            i += len(matched)
            continue
        tokens.append({"type": "op", "value": ch, "line": line})
        prev = "op"
        i += 1
    if modes[-1] == "template" or len(modes) > 1:
        return None, {"message": "模板字符串未闭合", "line": line}
    if bracket_stack:
        open_ch, open_line = bracket_stack[-1]
        return None, {"message": f"缺少闭合的 {open_ch}（第 {open_line} 行）", "line": open_line}
    return tokens, None


def _basic_structure_check(tokens: list[dict[str, Any]]) -> dict[str, Any] | None:
    total = len(tokens)
    for index, token in enumerate(tokens):
        nxt = tokens[index + 1] if index + 1 < total else None
        if token["type"] == "keyword" and token["value"] in {"const", "let", "var"}:
            if nxt is None or not (nxt["type"] == "ident" or (nxt["type"] == "punct" and nxt["value"] in "{[")):
                return {"message": f"{token['value']} 声明缺少标识符", "line": token["line"]}
        if token["type"] == "op" and token["value"] in (_ASSIGN_OPERATORS | _BINARY_OPERATORS):
            if nxt is not None and nxt["type"] == "punct" and nxt["value"] in {";", ")", "]", "}"}:
                return {"message": "表达式不完整：运算符后缺少操作数", "line": nxt["line"]}
    return None


def check_js_syntax_fallback(code: str) -> dict[str, Any] | None:
    """Pure-Python structural JS check used when Node.js is unavailable."""
    tokens, error = _tokenize_js(code)
    if error is not None:
        return error
    if tokens is not None:
        return _basic_structure_check(tokens)
    return None


_READONLY_WRITE_WORDS = (
    "新建", "创建", "新增", "编辑", "修改", "更新", "保存", "提交", "确认", "确定", "删除", "移除",
    "发布", "审核", "审批", "导出", "导入", "上传", "下载", "复制", "移动", "启用", "停用", "授权",
    "同步", "重置", "清除", "撤销", "检出", "检入", "执行", "运行", "完成",
)


def _clicktext_literals(code: str) -> list[str]:
    literals: list[str] = []
    for match in re.finditer(r"browser\.clickText\s*\(\s*(['\"`])", code):
        quote = match.group(1)
        index = match.end()
        chars: list[str] = []
        while index < len(code):
            ch = code[index]
            if ch == "\\" and index + 1 < len(code):
                chars.append(code[index + 1])
                index += 2
                continue
            if ch == quote:
                break
            chars.append(ch)
            index += 1
        literals.append("".join(chars))
    return literals


def readonly_script_problem(script: str) -> str | None:
    """Return a human-readable reason when a read-only macro script violates the guard."""
    if not isinstance(script, str) or script.strip() == "":
        return "脚本不能为空"
    if len(script) > MAX_SCRIPT_CHARS:
        return f"脚本过长（超过 {MAX_SCRIPT_CHARS} 字符）"
    reason = validate_readonly_cell(script)
    if reason is not None:
        return reason
    for literal in _clicktext_literals(script):
        for word in _READONLY_WRITE_WORDS:
            if word in literal:
                return f"只读脚本 clickText 目标包含写操作词「{word}」：{literal[:80]}"
    return None


_WRITE_URL_RE = re.compile(r"(?:https?|wss?|ftp)://[^\s\"'`)\]}>]+", re.IGNORECASE)
_GOTO_RE = re.compile(r"browser\.goto\s*\(\s*([^,)]+)")
_WRITE_FORBIDDEN: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bfetch\s*\("), "fetch"),
    (re.compile(r"XMLHttpRequest|sendBeacon|WebSocket|EventSource|\baxios\b|importScripts"), "网络 API"),
    (re.compile(r"\b(?:window\.)?open\s*\("), "window.open"),
    (re.compile(r"location\s*=|location\.(?:assign|replace|reload)\s*\(|document\.location|window\.location|\.location\s*="), "页面跳转/地址改写"),
    (re.compile(r"localStorage\.(?:setItem|removeItem|clear)\s*\(|sessionStorage|indexedDB|document\.cookie"), "浏览器存储写入/Cookie"),
    (re.compile(r"\.submit\s*\(|requestSubmit|\.dispatchEvent\s*\(|createEvent\s*\("), "提交/派发 DOM 事件"),
    (re.compile(r"\.innerHTML\s*=|\bouterHTML\s*=|\btextContent\s*=|\binnerText\s*=|appendChild\s*\(|removeChild\s*\(|insertAdjacentHTML|document\.write"), "修改 DOM"),
    (re.compile(r"\.setAttribute\s*\(|\.removeAttribute\s*\(|\.value\s*=|classList\.(?:add|remove|toggle)"), "修改元素属性"),
)
_LOCAL_WRITE_HOSTS = {"127.0.0.1", "localhost", "::1"}


def _allowed_write_lab_url(raw: str) -> bool:
    if raw == "__WRITE_LAB_URL__":
        return True
    try:
        parsed = urlsplit(raw)
    except ValueError:
        return False
    if parsed.scheme.lower() not in {"http", "https"} or parsed.hostname is None:
        return False
    if parsed.username is not None or parsed.password is not None:
        return False
    if parsed.hostname.lower() not in _LOCAL_WRITE_HOSTS:
        return False
    return parsed.path.rstrip("/") == "/write-lab"


def write_script_problem(script: str) -> str | None:
    """Return a human-readable reason when an isolated write macro script is unsafe."""
    if not isinstance(script, str) or script.strip() == "":
        return "脚本不能为空"
    if len(script) > MAX_SCRIPT_CHARS:
        return f"脚本过长（超过 {MAX_SCRIPT_CHARS} 字符）"
    host_reason = validate_model_cell(script)
    if host_reason is not None:
        return host_reason
    for pattern, label in _WRITE_FORBIDDEN:
        if pattern.search(script):
            return f"隔离写入脚本禁止使用：{label}"
    for raw_url in _WRITE_URL_RE.findall(script):
        url = raw_url.rstrip(".,;")
        if not _allowed_write_lab_url(url):
            return f"写入脚本包含非本机 /write-lab 地址：{url[:120]}"
    for raw_target in _GOTO_RE.findall(script):
        target = raw_target.strip()
        if len(target) >= 2 and target[0] == target[-1] and target[0] in ("'", '"', "`"):
            literal = target[1:-1]
            if not _allowed_write_lab_url(literal):
                return f"写入脚本 browser.goto 仅允许本机 /write-lab 地址或 __WRITE_LAB_URL__ 占位符：{literal[:120]}"
        elif not re.fullmatch(r"__WRITE_LAB_URL__", target):
            return "写入脚本 browser.goto 仅允许本机 /write-lab 地址或 __WRITE_LAB_URL__ 占位符"
    return None


_ISSUE_LINE_PATTERNS: tuple[str, ...] = (
    r"fetch\s*\(", r"XMLHttpRequest|WebSocket|EventSource|axios|sendBeacon|importScripts",
    r"\brequire\s*\(", r"\bprocess\s*\.", r"\bimport\s*\(", r"globalThis", r"__proto__|constructor",
    r"new\s+Function", r"innerHTML|outerHTML|textContent|appendChild|removeChild|setAttribute|removeAttribute|classList",
    r"localStorage|sessionStorage|indexedDB|document\.cookie", r"\.click\s*\(", r"browser\.click\s*\(",
    r"browser\.(?:dblclick|select|hover|press|fill)\s*\(", r"\.submit\s*\(|requestSubmit|dispatchEvent|createEvent",
    r"\.value\s*=|window\.open|location\s*=|document\.write", r"https?://|wss?://|ftp://",
)


def find_script_issue_line(script: str, kind: str = "read") -> int:
    """Best-effort 1-based line hint for a script guard violation (defaults to line 1)."""
    del kind
    if not isinstance(script, str):
        return 1
    for index, line in enumerate(script.splitlines(), start=1):
        if any(re.search(pattern, line) for pattern in _ISSUE_LINE_PATTERNS):
            return index
    return 1


def validate_script_pairs(scripts: list[tuple[str, str]]) -> dict[str, dict[str, Any]]:
    """Validate empty/length guards plus fallback syntax without a Node process."""
    invalid: dict[str, dict[str, Any]] = {}
    for key, code in scripts:
        if not isinstance(code, str) or code.strip() == "":
            invalid[key] = {"message": "脚本不能为空", "line": None}
        elif len(code) > MAX_SCRIPT_CHARS:
            invalid[key] = {"message": f"脚本过长（超过 {MAX_SCRIPT_CHARS} 字符）", "line": None}
        else:
            problem = check_js_syntax_fallback(code)
            if problem is not None:
                invalid[key] = problem
    return invalid
