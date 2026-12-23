from datetime import date, datetime, timedelta, timezone
from typing import Literal

from fastapi import Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Mapped, Session, mapped_column

from .accounts import PlatformAccount, account_profile_key
from .services import Base, engine
from .work_metrics import SHANGHAI, router

FOLLOWER_PLATFORMS = {"bilibili", "douyin", "xiaohongshu", "wechat"}


class FollowerSnapshot(Base):
    __tablename__ = "follower_snapshots"
    platform: Mapped[str] = mapped_column(primary_key=True)
    external_id: Mapped[str] = mapped_column(primary_key=True)
    day: Mapped[str] = mapped_column(primary_key=True)
    total: Mapped[int]
    observed_at: Mapped[str]


class FollowerRefresh(Base):
    __tablename__ = "follower_refresh"
    account_id: Mapped[str] = mapped_column(primary_key=True)
    external_id: Mapped[str]
    checked_at: Mapped[str]
    status: Mapped[str]


class FollowerDay(BaseModel):
    model_config = ConfigDict(extra="forbid")
    day: date
    total: int = Field(ge=0, le=2**53-1, strict=True)


class FollowerReport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    external_id: str = Field(min_length=1, max_length=64)
    status: Literal["ok", "account", "unavailable"]
    total: int | None = Field(default=None, ge=0, le=2**53-1, strict=True)
    history: list[FollowerDay] = Field(default_factory=list, max_length=90)


@router.post("/followers/accounts/{account_id}")
def store_followers(account_id: str, body: FollowerReport, x_zolytech_sync: Literal["1"] = Header(),
                    x_zolytech_profile: str = Header(default="")):
    now = datetime.now(timezone.utc)
    today = now.astimezone(SHANGHAI).date()
    with Session(engine) as db:
        account = db.get(PlatformAccount, account_id)
        if not account or account.platform not in FOLLOWER_PLATFORMS or account.external_id != body.external_id or (
                account_profile_key(account.id, account.platform) != x_zolytech_profile):
            raise HTTPException(409, "粉丝采集账号与工作台登记不一致")
        if (body.status == "ok") != (body.total is not None) or (body.status != "ok" and body.history):
            raise HTTPException(422, "粉丝采集结果不完整")
        if body.total is not None:
            history = {point.day: point.total for point in body.history if today - timedelta(days=90) <= point.day < today}
            for day, total in history.items():
                stmt = insert(FollowerSnapshot).values(platform=account.platform, external_id=account.external_id,
                    day=day.isoformat(), total=total, observed_at=now.isoformat())
                db.execute(stmt.on_conflict_do_nothing(index_elements=[FollowerSnapshot.platform,
                    FollowerSnapshot.external_id, FollowerSnapshot.day]))
            stmt = insert(FollowerSnapshot).values(platform=account.platform, external_id=account.external_id,
                day=today.isoformat(), total=body.total, observed_at=now.isoformat())
            db.execute(stmt.on_conflict_do_update(index_elements=[FollowerSnapshot.platform,
                FollowerSnapshot.external_id, FollowerSnapshot.day],
                set_={"total": stmt.excluded.total, "observed_at": stmt.excluded.observed_at}))
        report = dict(external_id=account.external_id, checked_at=now.isoformat(), status=body.status)
        db.execute(insert(FollowerRefresh).values(account_id=account.id, **report).on_conflict_do_update(
            index_elements=[FollowerRefresh.account_id], set_=report))
        db.commit()
        return {"ok": True}


def followers_by_platform(db: Session, today: date) -> list[dict]:
    accounts = list(db.scalars(select(PlatformAccount).where(PlatformAccount.platform.in_(FOLLOWER_PLATFORMS))))
    reports = {row.account_id: row for row in db.scalars(select(FollowerRefresh))}
    data = {}
    for row in db.scalars(select(FollowerSnapshot).where(FollowerSnapshot.day <= today.isoformat())
                          .order_by(FollowerSnapshot.day)):
        data.setdefault((row.platform, row.external_id), {})[row.day] = row
    cards = []
    days = [(today - timedelta(days=i)).isoformat() for i in range(29, -1, -1)]
    today_key = today.isoformat()
    for platform in sorted(FOLLOWER_PLATFORMS):
        bound = {a.external_id: a for a in accounts if a.platform == platform and a.external_id}
        histories = [data.get((platform, external_id), {}) for external_id in bound]
        latest = [history[max(history)] for history in histories if history]
        read = [reports.get(a.id) for a in bound.values()]
        def delta(days_ago):
            baseline = (today - timedelta(days=days_ago)).isoformat()
            values = [h[today_key].total - h[baseline].total for h in histories if today_key in h and baseline in h]
            return {"value": sum(values) if values else None, "accounts": len(values)}
        # The line must compare the same set of accounts from day to day.
        points = [{"day": day, "total": sum(h[day].total for h in histories)} for day in days
                  if histories and all(day in h for h in histories)]
        cards.append({
            "platform": platform, "accounts": len(bound), "measured": len(latest),
            "total": sum(row.total for row in latest) if latest else None,
            "as_of": min((row.day for row in latest), default=""),
            "observed_at": min((row.observed_at for row in latest), default=""),
            "today": delta(1), "week": delta(7), "month": delta(30), "history": points,
            "status": "unbound" if not bound else "ok" if latest and all(
                r and r.external_id in bound and r.status == "ok" for r in read) else
                "account" if any(r and r.status == "account" for r in read) else
                "unavailable" if any(r and r.status == "unavailable" for r in read) else "pending",
        })
    return cards


@router.get("/followers")
def follower_cards():
    with Session(engine) as db:
        return followers_by_platform(db, datetime.now(SHANGHAI).date())
