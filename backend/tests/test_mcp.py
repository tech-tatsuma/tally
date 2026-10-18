import pytest

from app.mcp.server import mcp, period_bounds


async def test_removed_account_and_delete_tools_are_absent():
    names = set(await mcp.get_tools())
    assert {"create_account", "update_account", "delete_account", "delete_transaction"}.isdisjoint(names)
    assert "list_transactions" in names
    assert "journal" in (await mcp.get_tool("list_transactions")).description


def test_period_bounds_are_inclusive_app_timezone_days():
    start_at, end_at = period_bounds("2026-10-01", "2026-10-03")
    assert start_at.isoformat() == "2026-10-01T00:00:00+09:00"
    assert end_at.isoformat().startswith("2026-10-03T23:59:59.999999+09:00")


def test_period_bounds_accept_offset_datetimes_as_tokyo_days():
    start_at, end_at = period_bounds("2026-10-01T15:00:00+00:00", "2026-10-03T14:59:59+00:00")
    assert start_at.date().isoformat() == "2026-10-02"
    assert end_at.date().isoformat() == "2026-10-03"


def test_period_bounds_reject_an_inverted_range():
    with pytest.raises(ValueError):
        period_bounds("2026-10-03", "2026-10-01")
