from datetime import date, datetime, timezone
from zoneinfo import ZoneInfo

from app.services import finance


def test_jst_month_end(monkeypatch):
    monkeypatch.setattr(finance, "get_settings", lambda: type("Settings", (), {"timezone": ZoneInfo("Asia/Tokyo")}))
    midnight = finance.local_midnight_utc(date(2026, 12, 1))
    assert midnight == datetime(2026, 11, 30, 15, tzinfo=timezone.utc)
    assert finance._occurred_date(datetime(2026, 11, 30, 14, 59, 59, 999999)) == date(2026, 11, 30)
    assert finance._occurred_date(midnight) == date(2026, 12, 1)
    assert finance._occurred_date(datetime(2026, 11, 30, 23, 54, 23)) == date(2026, 12, 1)
