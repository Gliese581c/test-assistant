from __future__ import annotations

import pytest

from test_assistant.accounts import Account, load_accounts_file, match_accounts_identifiers, parse_accounts, parse_identifier_rows_text, save_accounts_file, serialize_accounts


def test_parse_role_account_tsv_with_optional_fields() -> None:
    accounts = parse_accounts("角色\t账号\t姓名\t密码\n操作员\talice\t张三\tsecret-a\n审核员\tbob\t李四\t\n")
    assert [account.user_id for account in accounts] == ["alice", "bob"]
    assert accounts[0].role == "操作员"
    assert accounts[0].display_name == "张三"
    assert accounts[0].password == "secret-a"
    assert accounts[1].password is None
    assert accounts[0].public() == {"userId": "alice", "role": "操作员", "displayName": "张三"}
    assert "secret-a" not in repr(accounts[0])
    assert "secret-a" not in repr(accounts[0].public())


def test_parse_role_account_csv_and_english_aliases() -> None:
    accounts = parse_accounts("Role,Username\n操作员,user-1\n")
    assert len(accounts) == 1
    assert accounts[0].user_id == "user-1"
    assert accounts[0].role == "操作员"
    assert accounts[0].password is None


def test_parse_rejects_missing_account_duplicates_and_empty_roster() -> None:
    with pytest.raises(ValueError, match="表头"):
        parse_accounts("姓名,密码\n张三,x\n")
    with pytest.raises(ValueError, match="重复"):
        parse_accounts("角色,账号\n操作员,a\n审核员,a\n")
    with pytest.raises(ValueError, match="没有数据行"):
        parse_accounts("角色,账号\n")
    with pytest.raises(ValueError, match="缺少账号"):
        parse_accounts("角色,账号\n操作员,\n")


def test_accounts_round_trip_and_local_file(tmp_path) -> None:
    accounts = [Account(user_id="alice", role="操作员", display_name="张三", password="p\tss,word"), Account(user_id="bob", role="审核员")]
    text = serialize_accounts(accounts)
    restored = parse_accounts(text)
    assert restored == accounts
    path = tmp_path / "accounts.local.tsv"
    save_accounts_file(path, accounts)
    assert load_accounts_file(path) == accounts
    assert load_accounts_file(tmp_path / "missing.tsv") == []


def test_parse_excel_xlsx_roster_from_bytes() -> None:
    from io import BytesIO
    import openpyxl
    from test_assistant.accounts import parse_accounts_bytes

    workbook = openpyxl.Workbook()
    sheet = workbook.active
    sheet.append([None, None, None])
    sheet.append(["角色", "账号", "姓名", "密码"])
    sheet.append(["操作员", "alice", "张三", "secret-a"])
    sheet.append(["审核员", 1001, "李四", None])
    sheet.append([])
    buffer = BytesIO()
    workbook.save(buffer)
    accounts = parse_accounts_bytes(buffer.getvalue(), "accounts.xlsx")
    assert [(account.user_id, account.role, account.display_name, account.password) for account in accounts] == [
        ("alice", "操作员", "张三", "secret-a"),
        ("1001", "审核员", "李四", None),
    ]
    with pytest.raises(ValueError, match="表头"):
        workbook = openpyxl.Workbook()
        workbook.active.append(["姓名", "密码"])
        workbook.active.append(["张三", "x"])
        buffer = BytesIO()
        workbook.save(buffer)
        parse_accounts_bytes(buffer.getvalue(), "bad.xlsx")
    with pytest.raises(ValueError, match="有效"):
        parse_accounts_bytes(b"not a workbook", "broken.xlsx")
    with pytest.raises(ValueError, match="仅支持"):
        parse_accounts_bytes(b"x", "accounts.pdf")


def test_parse_csv_bytes_accepts_utf8_and_gb18030_and_rejects_empty() -> None:
    from test_assistant.accounts import parse_accounts_bytes

    assert [account.user_id for account in parse_accounts_bytes("角色,账号\n审核员,lisi\n".encode("utf-8-sig"), "a.csv")] == ["lisi"]
    assert [account.user_id for account in parse_accounts_bytes("角色,账号\n审核员,lisi\n".encode("gb18030"), "a.csv")] == ["lisi"]
    with pytest.raises(ValueError, match="为空"):
        parse_accounts_bytes(b"", "a.csv")



def test_match_accounts_identifiers_by_account_or_name() -> None:
    accounts = [
        Account("alice", "业务工程师", "张三"),
        Account("bob", "审核员", "李四"),
        Account("carol", "复核员", "李四"),
        Account("dave", "业务工程师", "王五"),
    ]
    rows = [
        ["账号", "姓名"],
        ["bob", ""],
        ["", "王五"],
        ["", "李四"],
        ["", "张三"],
        ["bob", ""],
        ["nobody", ""],
        ["", "不存在"],
    ]
    result = match_accounts_identifiers(accounts, rows)
    assert result == {
        "matchedUserIds": ["bob", "dave", "alice"],
        "matchedCount": 3,
        "rowCount": 7,
        "duplicateCount": 1,
        "ambiguousCount": 1,
        "missingCount": 2,
    }
    headerless = parse_identifier_rows_text("张三\n李四\n")
    result = match_accounts_identifiers(accounts, headerless)
    assert result["matchedUserIds"] == ["alice"]
    assert result["ambiguousCount"] == 1 and result["missingCount"] == 0
    with pytest.raises(ValueError, match="账号.*姓名"):
        match_accounts_identifiers(accounts, [["角色"], ["工程师"]])
