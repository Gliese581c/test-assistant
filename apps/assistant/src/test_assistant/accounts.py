"""Local account roster import: CSV/TSV, Excel workbooks, and the private local roster file."""

from __future__ import annotations

import csv
import io
import math
import re
from dataclasses import dataclass, field
from datetime import date, datetime, time
from pathlib import Path
from typing import Any

MAX_ACCOUNT_ROWS = 5000

_ALIASES: dict[str, set[str]] = {
    "account": {"account", "username", "user", "userid", "user_id", "账号", "帐户", "账户", "用户名"},
    "role": {"role", "角色", "岗位", "职位"},
    "name": {"name", "displayname", "display_name", "姓名", "名称"},
    "password": {"password", "passwd", "pwd", "密码", "口令"},
}


def _normalize_header(value: str) -> str:
    return re.sub(r"\s+", "", value.lstrip("\ufeff").strip().lower())


def _cell_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "是" if value else "否"
    if isinstance(value, float):
        if math.isnan(value):
            return ""
        if value.is_integer():
            return str(int(value))
        return repr(value).strip()
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    return str(value).strip()


@dataclass(frozen=True, slots=True)
class Account:
    user_id: str
    role: str
    display_name: str = ""
    password: str | None = field(default=None, repr=False)

    def public(self) -> dict[str, Any]:
        return {"userId": self.user_id, "role": self.role, "displayName": self.display_name}


def _rows_to_accounts(raw_rows: list[list[Any]]) -> list[Account]:
    rows = [[_cell_text(cell) for cell in row] for row in raw_rows]
    rows = [row for row in rows if any(cell != "" for cell in row)]
    if not rows:
        raise ValueError("账号清单为空")
    if len(rows) - 1 > MAX_ACCOUNT_ROWS:
        raise ValueError(f"账号清单最多支持 {MAX_ACCOUNT_ROWS} 行数据")
    headers = [_normalize_header(cell) for cell in rows[0]]
    columns: dict[str, int] = {}
    for field_name, aliases in _ALIASES.items():
        for index, header in enumerate(headers):
            if header in aliases:
                columns[field_name] = index
                break
    if "account" not in columns:
        raise ValueError("账号清单表头必须包含：账号 / account / username / 用户名")
    accounts: list[Account] = []
    seen: set[str] = set()
    for line_number, row in enumerate(rows[1:], start=2):
        def cell(name: str) -> str:
            index = columns.get(name)
            return row[index].strip() if index is not None and index < len(row) else ""
        account = cell("account")
        if account == "":
            raise ValueError(f"第 {line_number} 行缺少账号")
        if len(account) > 256:
            raise ValueError(f"第 {line_number} 行账号过长")
        if account in seen:
            raise ValueError(f"账号重复：{account}")
        role = cell("role") or "未指定"
        display_name = cell("name")
        raw_password = cell("password")
        password = raw_password if raw_password != "" else None
        accounts.append(Account(user_id=account, role=role, display_name=display_name, password=password))
        seen.add(account)
    if not accounts:
        raise ValueError("账号清单没有数据行")
    return accounts


def parse_accounts(text: str) -> list[Account]:
    """Parse a CSV/TSV roster with headers; passwords stay in memory and are never logged."""
    source = text.lstrip("\ufeff").strip()
    if source == "":
        raise ValueError("账号清单为空")
    delimiter = "\t" if "\t" in source.splitlines()[0] else ","
    rows = list(csv.reader(io.StringIO(source), delimiter=delimiter))
    return _rows_to_accounts(rows)


def _read_xlsx_rows(data: bytes) -> list[list[Any]]:
    try:
        import openpyxl
    except ImportError as error:
        raise ValueError("服务器缺少 openpyxl，无法读取 .xlsx 文件") from error
    try:
        workbook = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception as error:
        raise ValueError("Excel 文件无法解析，请确认文件是有效的 .xlsx 工作簿") from error
    try:
        sheet = workbook.active
        if sheet is None:
            raise ValueError("Excel 文件中没有工作表")
        return [list(row) for row in sheet.iter_rows(values_only=True)]
    finally:
        workbook.close()


def _read_xls_rows(data: bytes) -> list[list[Any]]:
    try:
        import xlrd
    except ImportError as error:
        raise ValueError("服务器缺少 xlrd，无法读取 .xls 文件") from error
    try:
        workbook = xlrd.open_workbook(file_contents=data)
    except Exception as error:
        raise ValueError("Excel 文件无法解析，请确认文件是有效的 .xls 工作簿") from error
    if workbook.nsheets == 0:
        raise ValueError("Excel 文件中没有工作表")
    sheet = workbook.sheet_by_index(0)
    return [[sheet.cell_value(row_index, column_index) for column_index in range(sheet.ncols)] for row_index in range(sheet.nrows)]


def parse_accounts_bytes(data: bytes, filename: str) -> list[Account]:
    """Parse an uploaded roster file: modern .xlsx, legacy .xls, or UTF-8/GB18030 CSV/TSV."""
    if not data:
        raise ValueError("上传的文件为空")
    suffix = Path(filename).suffix.lower()
    if suffix in {".xlsx", ".xlsm"}:
        return _rows_to_accounts(_read_xlsx_rows(data))
    if suffix == ".xls":
        return _rows_to_accounts(_read_xls_rows(data))
    if suffix in {".csv", ".tsv", ".txt"}:
        text = None
        for encoding in ("utf-8-sig", "gb18030"):
            try:
                text = data.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            raise ValueError("文本文件编码无法识别，请使用 UTF-8 或 GB18030")
        return parse_accounts(text)
    raise ValueError("仅支持 Excel（.xlsx / .xls）或 CSV / TSV 文件")


def _identifier_text_rows(text: str) -> list[list[Any]]:
    source = text.lstrip("\ufeff").strip()
    if source == "":
        raise ValueError("账号名单为空")
    first_line = next((line for line in source.splitlines() if line.strip() != ""), "")
    delimiter = "\t" if "\t" in first_line else ","
    return list(csv.reader(io.StringIO(source), delimiter=delimiter))


def parse_identifier_rows_bytes(data: bytes, filename: str) -> list[list[Any]]:
    """Read account/name identifier rows from an uploaded xlsx/xls/csv/tsv file without mutating the roster."""
    if not data:
        raise ValueError("上传的名单文件为空")
    suffix = Path(filename).suffix.lower()
    if suffix in {".xlsx", ".xlsm"}:
        return _read_xlsx_rows(data)
    if suffix == ".xls":
        return _read_xls_rows(data)
    if suffix in {".csv", ".tsv", ".txt"}:
        text = None
        for encoding in ("utf-8-sig", "gb18030"):
            try:
                text = data.decode(encoding)
                break
            except UnicodeDecodeError:
                continue
        if text is None:
            raise ValueError("文本名单编码无法识别，请使用 UTF-8 或 GB18030")
        return _identifier_text_rows(text)
    raise ValueError("仅支持 Excel（.xlsx / .xls）或 CSV / TSV 名单文件")


def parse_identifier_rows_text(text: str) -> list[list[Any]]:
    """Read pasted account/name identifiers (single column or tab/comma separated cells)."""
    return _identifier_text_rows(text)


def match_accounts_identifiers(accounts: list[Account], rows: list[list[Any]]) -> dict[str, Any]:
    """Resolve names/accounts in rows to existing roster accounts; read-only, no passwords returned."""
    normalized: list[list[str]] = []
    for row in rows:
        cells = [_cell_text(cell).strip() for cell in row]
        if any(cells):
            normalized.append(cells)
    if not normalized:
        raise ValueError("账号名单为空")
    if len(normalized) > MAX_ACCOUNT_ROWS + 1:
        raise ValueError(f"账号名单最多支持 {MAX_ACCOUNT_ROWS} 行数据")
    all_aliases = set().union(*_ALIASES.values())
    first_headers = [_normalize_header(cell) for cell in normalized[0]]
    has_known_header = any(header in all_aliases for header in first_headers if header)
    account_col = next((i for i, header in enumerate(first_headers) if header in _ALIASES["account"]), None)
    name_col = next((i for i, header in enumerate(first_headers) if header in _ALIASES["name"]), None)
    if has_known_header and account_col is None and name_col is None:
        raise ValueError("名单表头需包含“账号”或“姓名”")
    data_rows = normalized[1:] if has_known_header else normalized

    by_id_exact: dict[str, Account] = {}
    by_id_folded: dict[str, list[Account]] = {}
    by_name_exact: dict[str, list[Account]] = {}
    by_name_folded: dict[str, list[Account]] = {}
    for account in accounts:
        by_id_exact[account.user_id] = account
        by_id_folded.setdefault(account.user_id.casefold(), []).append(account)
        if account.display_name:
            by_name_exact.setdefault(account.display_name, []).append(account)
            by_name_folded.setdefault(account.display_name.casefold(), []).append(account)

    def resolve(value: str) -> tuple[str, str | None]:
        key = value.strip()
        if not key:
            return ("none", None)
        if key in by_id_exact:
            return ("match", by_id_exact[key].user_id)
        folded = key.casefold()
        id_matches = by_id_folded.get(folded, [])
        if len(id_matches) == 1:
            return ("match", id_matches[0].user_id)
        if len(id_matches) > 1:
            return ("ambiguous", None)
        name_matches = by_name_exact.get(key)
        if name_matches is None:
            name_matches = by_name_folded.get(folded, [])
        if len(name_matches) == 1:
            return ("match", name_matches[0].user_id)
        if len(name_matches) > 1:
            return ("ambiguous", None)
        return ("missing", None)

    matched_ids: list[str] = []
    matched_seen: set[str] = set()
    duplicate_count = ambiguous_count = missing_count = row_count = 0
    for row in data_rows:
        if has_known_header:
            values = []
            if account_col is not None and account_col < len(row):
                values.append(row[account_col])
            if name_col is not None and name_col < len(row):
                values.append(row[name_col])
        else:
            values = [cell for cell in row if cell]
        if not any(value.strip() for value in values):
            continue
        row_count += 1
        status = "missing"
        matched_id: str | None = None
        for value in values:
            outcome, resolved = resolve(value)
            if outcome == "match" and resolved is not None:
                status = "match"
                matched_id = resolved
                break
            if outcome == "ambiguous":
                status = "ambiguous"
        if status == "match" and matched_id is not None:
            if matched_id in matched_seen:
                duplicate_count += 1
            else:
                matched_seen.add(matched_id)
                matched_ids.append(matched_id)
        elif status == "ambiguous":
            ambiguous_count += 1
        else:
            missing_count += 1
    return {
        "matchedUserIds": matched_ids,
        "matchedCount": len(matched_ids),
        "rowCount": row_count,
        "duplicateCount": duplicate_count,
        "ambiguousCount": ambiguous_count,
        "missingCount": missing_count,
    }


def serialize_accounts(accounts: list[Account]) -> str:
    """Canonical local TSV; written only to an ignored/private path."""
    has_password = any(account.password is not None for account in accounts)
    has_name = any(account.display_name != "" for account in accounts)
    headers = ["role", "account"]
    if has_name:
        headers.append("name")
    if has_password:
        headers.append("password")
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer, delimiter="\t", lineterminator="\n")
    writer.writerow(headers)
    for account in accounts:
        row = [account.role, account.user_id]
        if has_name:
            row.append(account.display_name)
        if has_password:
            row.append(account.password or "")
        writer.writerow(row)
    return buffer.getvalue()


def load_accounts_file(path: Path) -> list[Account]:
    if not path.is_file():
        return []
    return parse_accounts(path.read_text(encoding="utf-8-sig"))


def save_accounts_file(path: Path, accounts: list[Account]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(serialize_accounts(accounts), encoding="utf-8", newline="")
    try:
        path.chmod(0o600)
    except OSError:
        pass
