from datetime import datetime, timedelta, timezone
from time import monotonic
from threading import Lock
from uuid import uuid4
import re
from typing import Literal
from urllib.parse import urlsplit

from fastapi import Header, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import ForeignKey, UniqueConstraint, and_, func, inspect, select, update
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Mapped, Session, mapped_column

from .accounts import (ACCOUNT_ID_CONFLICT, PlatformAccount, account_identity_taken, account_profile_key,
                       duplicate_account_identities, lock_publish_accounts)
from .followers import FollowerRefresh
from .services import Base, DeletedBatch, PlatformSync, Task, engine, mark_work_deleted, workbench_port
from .work_metrics import SHANGHAI, router

PLATFORM_IDS = {
    "douyin": (r"[1-9][0-9]{14,21}", "https://www.douyin.com/video/"),
    "xiaohongshu": (r"[a-f0-9]{24}", "https://www.xiaohongshu.com/explore/"),
    "bilibili": (r"BV[A-Za-z0-9]{10}", "https://www.bilibili.com/video/"),
    "wechat": (r"[A-Za-z0-9_+/=-]{16,128}", ""),
}
METRICS = ("views", "likes", "comments", "shares")
COLLECTION_REQUESTS: dict[tuple[int, str], float] = {}
COLLECTION_REQUEST_LOCK = Lock()


def request_collection(port: int, profile: str):
    with COLLECTION_REQUEST_LOCK:
        COLLECTION_REQUESTS[(port, profile)] = monotonic() + 600


def collection_requested(port: int, profile: str):
    with COLLECTION_REQUEST_LOCK:
        return COLLECTION_REQUESTS.get((port, profile), 0) > monotonic()


def take_collection(port: int, profile: str):
    with COLLECTION_REQUEST_LOCK:
        deadline = COLLECTION_REQUESTS.pop((port, profile), 0)
    return deadline > monotonic()


class CreatorWork(Base):
    __tablename__ = "creator_works"
    __table_args__ = (UniqueConstraint("platform", "work_id"),)
    id: Mapped[str] = mapped_column(primary_key=True)
    platform: Mapped[str]
    work_id: Mapped[str]
    external_id: Mapped[str]
    title: Mapped[str]
    published_at: Mapped[str]
    url: Mapped[str]
    cover_url: Mapped[str] = mapped_column(default="", server_default="")
    deleted_at: Mapped[str] = mapped_column(default="", server_default="")


def initialize_creator_columns():
    with engine.begin() as conn:
        columns = {col["name"] for col in inspect(conn).get_columns("creator_works")}
        for field in ("cover_url", "deleted_at"):
            if field not in columns:
                conn.exec_driver_sql(f"ALTER TABLE creator_works ADD COLUMN {field} VARCHAR NOT NULL DEFAULT ''")


def safe_creator_cover(platform: str, url: str) -> str:
    domains = {
        "wechat": ("finder.video.qq.com", "qpic.cn"),
        "bilibili": ("hdslb.com",),
        "xiaohongshu": ("xhscdn.com", "xiaohongshu.com"),
        "douyin": ("douyinpic.com", "byteimg.com", "douyincdn.com"),
    }
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        allowed = any(host == domain or host.endswith("." + domain) for domain in domains.get(platform, ()))
        if allowed and parts.scheme in {"http", "https"} and not parts.username and not parts.password and parts.port in {None, 443}:
            return parts._replace(scheme="https", fragment="").geturl()
    except ValueError:
        pass
    return ""


class CreatorSnapshot(Base):
    __tablename__ = "creator_work_snapshots"
    work_id: Mapped[str] = mapped_column(ForeignKey("creator_works.id"), primary_key=True)
    day: Mapped[str] = mapped_column(primary_key=True)
    observed_at: Mapped[str]
    views: Mapped[int | None]
    likes: Mapped[int | None]
    comments: Mapped[int | None]
    shares: Mapped[int | None]


class CreatorRefresh(Base):
    __tablename__ = "creator_refresh"
    account_id: Mapped[str] = mapped_column(ForeignKey("platform_accounts.id"), primary_key=True)
    external_id: Mapped[str]
    checked_at: Mapped[str]
    status: Mapped[str]
    count: Mapped[int]


class CreatorReading(BaseModel):
    model_config = ConfigDict(extra="forbid")
    work_id: str = Field(min_length=1, max_length=128)
    title: str = Field(max_length=500)
    published_at: str = Field(default="", max_length=40)
    cover_url: str = Field(default="", max_length=4096)
    views: int | None = Field(default=None, ge=0, le=2**53-1, strict=True)
    likes: int | None = Field(default=None, ge=0, le=2**53-1, strict=True)
    comments: int | None = Field(default=None, ge=0, le=2**53-1, strict=True)
    shares: int | None = Field(default=None, ge=0, le=2**53-1, strict=True)


class CreatorReport(BaseModel):
    external_id: str = Field(min_length=1, max_length=64)
    status: Literal["ok", "partial", "empty", "account", "unavailable"]
    works: list[CreatorReading] = Field(max_length=1000)
    deleted_work_ids: list[str] = Field(default_factory=list, max_length=1000)


def reconcile_collected_publications(db: Session, account_id: str | None = None):
    last_seen = select(func.max(CreatorSnapshot.observed_at)).where(
        CreatorSnapshot.work_id == CreatorWork.id).correlate(CreatorWork).scalar_subquery()
    candidates = select(Task, PlatformSync, CreatorWork, last_seen).join(
        PlatformSync, PlatformSync.task_id == Task.id).join(
        PlatformAccount, and_(PlatformAccount.id == Task.account_id, PlatformAccount.platform == Task.platform)).join(
        CreatorWork, and_(CreatorWork.platform == Task.platform, CreatorWork.work_id == Task.platform_work_id,
                          CreatorWork.external_id == PlatformAccount.external_id)).where(
        Task.status.in_(("review", "submitted", "uncertain")),
        PlatformSync.status.in_(("submitted", "uncertain")),
        CreatorWork.deleted_at == "",
        Task.platform_work_id != "",
        (Task.publish_account_id == "") | (Task.publish_account_id == PlatformAccount.external_id),
        ~Task.batch_id.in_(select(DeletedBatch.batch_id)),
    )
    if account_id is not None:
        candidates = candidates.where(Task.account_id == account_id)
    for task, sync, work, observed_at in db.execute(candidates):
        if not observed_at:
            continue
        observed = datetime.fromisoformat(observed_at)
        if observed < datetime.fromisoformat(sync.updated_at):
            continue
        if task.native_schedule_at and observed < datetime.fromisoformat(task.native_schedule_at):
            continue
        task.status = "published"
        task.url = work.url or task.url
        sync.status = "submitted"
        sync.message = "已在平台作品管理核实发布成功。"
        if not task.url:
            sync.message += "未读取到公开链接，可在平台作品管理查看。"


@router.get("/creator-metrics/accounts")
def metric_accounts(x_zolytech_sync: Literal["1"] = Header(), x_zolytech_profile: str = Header(default=""),
                    x_zolytech_maintenance: Literal["1"] = Header()):
    with Session(engine) as db:
        accounts = db.scalars(select(PlatformAccount).where(
            PlatformAccount.platform.in_(PLATFORM_IDS), PlatformAccount.external_id != ""))
        conflicts = duplicate_account_identities(db)
        return [{"id": a.id, "platform": a.platform, "external_id": a.external_id} for a in accounts
                if account_profile_key(a.id, a.platform) == x_zolytech_profile
                and (a.platform, a.external_id) not in conflicts]


@router.get("/creator-metrics/progress")
def collection_progress(x_zolytech_sync: Literal["1"] = Header(), x_zolytech_profile: str = Header(default="")):
    with Session(engine) as db:
        rows = db.execute(
            select(PlatformAccount, CreatorRefresh.checked_at, FollowerRefresh.checked_at)
            .outerjoin(CreatorRefresh, and_(CreatorRefresh.account_id == PlatformAccount.id,
                                           CreatorRefresh.external_id == PlatformAccount.external_id))
            .outerjoin(FollowerRefresh, and_(FollowerRefresh.account_id == PlatformAccount.id,
                                            FollowerRefresh.external_id == PlatformAccount.external_id))
            .where(PlatformAccount.platform.in_(PLATFORM_IDS), PlatformAccount.external_id != "")
        )
        conflicts = duplicate_account_identities(db)
        return [{"works": works, "followers": followers} for account, works, followers in rows
                if account_profile_key(account.id, account.platform) == x_zolytech_profile
                and (account.platform, account.external_id) not in conflicts]


@router.post("/creator-metrics/open")
def open_creator_collectors():
    account_ids = []
    profiles = set()
    blocked = []
    with Session(engine) as db:
        accounts = db.scalars(select(PlatformAccount).where(
            PlatformAccount.platform.in_(PLATFORM_IDS), PlatformAccount.external_id != ""))
        conflicts = duplicate_account_identities(db)
        for account in accounts:
            if (account.platform, account.external_id) in conflicts:
                blocked.append(f"{account.nickname or account.label}（{account.external_id}）：账号 ID 重复登记")
            else:
                account_ids.append(account.id)
                profiles.add(account_profile_key(account.id, account.platform))
    if not profiles and not blocked:
        blocked.append("请先在账号管理登录并登记抖音、视频号、小红书或 B 站账号，再采集作品数据。")
    port = workbench_port()
    started_at = datetime.now(timezone.utc).isoformat()
    for profile in profiles:
        request_collection(port, profile)
    return {"windows": len(profiles), "blocked": blocked, "account_ids": account_ids, "started_at": started_at}


def collection_profiles_due(db: Session, cutoff: str):
    rows = db.execute(
        select(PlatformAccount, CreatorRefresh.checked_at, FollowerRefresh.checked_at)
        .outerjoin(CreatorRefresh, and_(CreatorRefresh.account_id == PlatformAccount.id,
                                       CreatorRefresh.external_id == PlatformAccount.external_id))
        .outerjoin(FollowerRefresh, and_(FollowerRefresh.account_id == PlatformAccount.id,
                                        FollowerRefresh.external_id == PlatformAccount.external_id))
        .where(PlatformAccount.platform.in_(PLATFORM_IDS), PlatformAccount.external_id != "")
    )
    result = set()
    conflicts = duplicate_account_identities(db)
    for account, works, followers in rows:
        if (account.platform, account.external_id) in conflicts:
            continue
        profile = account_profile_key(account.id, account.platform)
        if not works or not followers or min(works, followers) <= cutoff:
            result.add(profile)
    return result


@router.post("/creator-metrics/accounts/{account_id}")
def store_creator_metrics(account_id: str, body: CreatorReport, x_zolytech_sync: Literal["1"] = Header(),
                          x_zolytech_profile: str = Header(default="")):
    now = datetime.now(timezone.utc)
    day = now.astimezone(SHANGHAI).date().isoformat()
    with Session(engine) as db:
        if body.deleted_work_ids:
            lock_publish_accounts(db, [account_id])
        account = db.get(PlatformAccount, account_id)
        if not account or account.platform not in PLATFORM_IDS or account.external_id != body.external_id or (
                account_profile_key(account.id, account.platform) != x_zolytech_profile):
            raise HTTPException(409, "采集账号与工作台登记不一致")
        if account_identity_taken(db, account, account.external_id):
            raise HTTPException(409, ACCOUNT_ID_CONFLICT)
        pattern, prefix = PLATFORM_IDS[account.platform]
        if (body.status in {"ok", "partial"}) != bool(body.works):
            raise HTTPException(422, "采集状态与作品数据不一致")
        deleted_ids = {work_id for work_id in body.deleted_work_ids if re.fullmatch(pattern, work_id)}
        if deleted_ids:
            db.execute(update(CreatorWork).where(CreatorWork.platform == account.platform,
                CreatorWork.external_id == account.external_id, CreatorWork.work_id.in_(deleted_ids),
                CreatorWork.deleted_at == "").values(deleted_at=now.isoformat()))
            tasks = db.scalars(select(Task).where(Task.account_id == account.id, Task.platform == account.platform,
                Task.status.in_(("published", "submitted", "review")), Task.platform_work_id.in_(deleted_ids),
                (Task.publish_account_id == "") | (Task.publish_account_id == account.external_id),
                ~Task.batch_id.in_(select(DeletedBatch.batch_id))))
            for task in tasks:
                mark_work_deleted(db, task, "平台作品管理显示已删除。")
        written = 0
        for reading in body.works:
            if reading.work_id in deleted_ids or not re.fullmatch(pattern, reading.work_id) or all(getattr(reading, key) is None for key in METRICS):
                continue
            cover = safe_creator_cover(account.platform, reading.cover_url)
            work = insert(CreatorWork).values(id=uuid4().hex, platform=account.platform, external_id=body.external_id,
                                             work_id=reading.work_id, title=reading.title, published_at=reading.published_at,
                                             url=prefix + reading.work_id if prefix else "", cover_url=cover)
            work = work.on_conflict_do_update(
                index_elements=[CreatorWork.platform, CreatorWork.work_id],
                set_={"title": reading.title, "published_at": reading.published_at,
                      **({"cover_url": cover} if cover else {}),
                      **({"title": CreatorWork.title} if not reading.title else {}),
                      **({"published_at": CreatorWork.published_at} if not reading.published_at else {})},
                where=(CreatorWork.external_id == body.external_id) & (CreatorWork.deleted_at == ""),
            ).returning(CreatorWork.id)
            work_id = db.execute(work).scalar_one_or_none()
            if work_id is None:
                continue
            values = {key: getattr(reading, key) for key in METRICS}
            snap = insert(CreatorSnapshot).values(work_id=work_id, day=day, observed_at=now.isoformat(), **values)
            # Missing fields must not overwrite an observed value on the same day.
            db.execute(snap.on_conflict_do_update(index_elements=[CreatorSnapshot.work_id, CreatorSnapshot.day],
                set_={"observed_at": snap.excluded.observed_at,
                      **{key: func.coalesce(getattr(snap.excluded, key), getattr(CreatorSnapshot, key)) for key in METRICS}}))
            written += 1
        status = "unavailable" if body.status in {"ok", "partial"} and not written else body.status
        report = {"external_id": body.external_id, "checked_at": now.isoformat(), "status": status, "count": written}
        db.execute(insert(CreatorRefresh).values(account_id=account.id, **report).on_conflict_do_update(
            index_elements=[CreatorRefresh.account_id], set_=report))
        if written:
            reconcile_collected_publications(db, account.id)
        db.commit()
        return {"count": written}


@router.get("/creator-metrics")
def creator_metrics():
    with Session(engine) as db:
        accounts = list(db.scalars(select(PlatformAccount).where(PlatformAccount.platform.in_(PLATFORM_IDS))))
        configs = {(a.platform, a.external_id): a for a in accounts if a.external_id}
        conflicts = duplicate_account_identities(db)
        reports = {row.account_id: row for row in db.scalars(select(CreatorRefresh))}
        latest = select(CreatorSnapshot.work_id, func.max(CreatorSnapshot.day).label("day")).group_by(
            CreatorSnapshot.work_id).subquery()
        snapshots = {}
        for work, stats in db.execute(select(CreatorWork, CreatorSnapshot).join(
                latest, latest.c.work_id == CreatorWork.id).join(CreatorSnapshot,
                (CreatorSnapshot.work_id == CreatorWork.id) & (CreatorSnapshot.day == latest.c.day)).where(
                CreatorWork.deleted_at == "", ~select(Task.id).where(Task.platform == CreatorWork.platform, Task.platform_work_id == CreatorWork.work_id,
                                       Task.status == "deleted").exists())):
            identity = (work.platform, work.external_id)
            account = configs.get(identity)
            if account:
                label = f"ID {work.external_id}（重复登记）" if identity in conflicts else account.nickname or account.label
                snapshots[work.id] = dict(id=work.id, platform=work.platform, title=work.title or "未命名作品",
                    work_id=work.work_id, account_id=account.id, account_label=label, url=work.url,
                    published_at=work.published_at, cover_url=work.cover_url, observed_at=stats.observed_at,
                    **{key: getattr(stats, key) for key in METRICS})
        statuses = []
        for account in accounts:
            report = reports.get(account.id)
            conflict = (account.platform, account.external_id) in conflicts
            current = report and report.external_id == account.external_id
            statuses.append(dict(id=account.id, platform=account.platform, label=account.nickname or account.label,
                status="account" if conflict else report.status if current else "pending" if account.external_id else "unbound",
                count=report.count if current else 0, checked_at=report.checked_at if current else ""))
        return {"works": list(snapshots.values()), "accounts": statuses}


def daily_creator_metrics(db: Session, start):
    rows = db.execute(select(CreatorSnapshot, CreatorWork.platform).join(
        CreatorWork, CreatorWork.id == CreatorSnapshot.work_id).where(
        CreatorSnapshot.day >= (start - timedelta(days=1)).isoformat(),
        CreatorSnapshot.views.is_not(None),
        select(PlatformAccount.id).where(PlatformAccount.platform == CreatorWork.platform,
                                       PlatformAccount.external_id == CreatorWork.external_id).exists()
    ).order_by(CreatorSnapshot.work_id, CreatorSnapshot.day))
    return [(row.work_id, platform, row.day, (row.views, row.likes, row.comments, row.shares)) for row, platform in rows]


def published_works_in_range(db: Session, start: datetime, end: datetime):
    dates = db.scalars(select(CreatorWork.published_at).where(
        select(PlatformAccount.id).where(PlatformAccount.platform == CreatorWork.platform,
                                       PlatformAccount.external_id == CreatorWork.external_id).exists()))
    known = new = 0
    for value in dates:
        try:
            published = datetime.fromisoformat(value)
        except (ValueError, TypeError):
            continue
        if published.tzinfo is None or published > end:
            continue
        known += 1
        if start <= published:
            new += 1
    return (new if known else None), known
