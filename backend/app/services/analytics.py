import uuid
from datetime import date, timedelta
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.entities import Account, Category, Transaction, TransactionType, TransferDirection
from app.services.finance import FinanceService, local_midnight_utc, valuation_as_of


class AnalyticsService:
    def __init__(self, session: AsyncSession, user_id: uuid.UUID): self.session, self.user_id = session, user_id

    async def cashflow(self, start: date, end: date, interval: str = "monthly") -> list[dict]:
        fmt = {"monthly": "%Y-%m", "yearly": "%Y"}.get(interval, "%Y-%m-%d")
        rows = await self.session.execute(
            select(Transaction.occurred_at, Transaction.type, Transaction.amount).where(
                Transaction.user_id == self.user_id,
                Transaction.occurred_at >= local_midnight_utc(start),
                Transaction.occurred_at < local_midnight_utc(end + timedelta(days=1)),
            ).order_by(Transaction.occurred_at)
        )
        totals = {}
        for at, kind, amount in rows:
            period = valuation_as_of(at).strftime(fmt)
            row = totals.setdefault(period, {"period": period, "income": Decimal(0), "expense": Decimal(0)})
            if kind in (TransactionType.income, TransactionType.expense):
                row[kind.value] += amount
        return [dict(row, net=row["income"] - row["expense"]) for row in totals.values()]

    async def category_spending(self, start: date, end: date) -> list[dict]:
        rows = (await self.session.execute(select(Category.id, Category.name, Category.color, func.sum(Transaction.amount).label("amount")).join(Transaction, Transaction.category_id == Category.id).where(Transaction.user_id == self.user_id, Transaction.type == TransactionType.expense, Transaction.occurred_at >= local_midnight_utc(start), Transaction.occurred_at < local_midnight_utc(end + timedelta(days=1))).group_by(Category.id, Category.name, Category.color).order_by(func.sum(Transaction.amount).desc()))).all()
        return [{"category_id": r.id, "category": r.name, "color": r.color, "amount": Decimal(r.amount)} for r in rows]

    async def asset_history(self, start: date, end: date, interval: str = "monthly") -> list[dict]:
        accounts = list(await self.session.scalars(select(Account).where(Account.user_id == self.user_id, Account.is_archived.is_(False))))
        points, cursor = [], date(start.year, start.month, 1)
        service = FinanceService(self.session, self.user_id)
        while cursor <= end:
            if interval == "yearly": next_point = date(cursor.year + 1, 1, 1)
            elif interval == "daily": next_point = date.fromordinal(cursor.toordinal() + 1)
            else: next_point = date(cursor.year + (cursor.month == 12), 1 if cursor.month == 12 else cursor.month + 1, 1)
            point_date = min(date.fromordinal(next_point.toordinal() - 1), end)
            at = local_midnight_utc(point_date + timedelta(days=1)) - timedelta(microseconds=1)
            total = Decimal("0")
            for account in accounts:
                total += await service.account_balance(account, at)
            points.append({"date": point_date, "assets": total}); cursor = next_point
        return points
