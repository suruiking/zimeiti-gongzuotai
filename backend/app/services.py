import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import uuid4

from sqlalchemy import ForeignKey, JSON, String, UniqueConstraint, create_engine, inspect, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column

DATA = Path(os.environ.get("PUBLISH_DATA_DIR", Path(__file__).resolve().parents[2] / ".data"))
DATA.mkdir(parents=True, exist_ok=True)
engine = create_engine(os.environ.get("PUBLISH_DATABASE_URL", f"sqlite:///{DATA / 'workbench.db'}"))

def workbench_port():
    return int(os.environ.get("WORKBENCH_PORT", "8000"))


PLATFORMS = {
    "douyin": ("抖音", "https://creator.douyin.com/"),
    "wechat": ("微信视频号", "https://channels.weixin.qq.com/"),
    "xiaohongshu": ("小红书", "https://creator.xiaohongshu.com/"),
    "bilibili": ("B 站", "https://member.bilibili.com/"),
    "youtube": ("YouTube", "https://studio.youtube.com/"),
    "x": ("X", "https://x.com/home"),
    "instagram": ("Instagram", "https://www.instagram.com/"),
}
SYNC_PLATFORMS = frozenset(PLATFORMS)
NATIVE_SCHEDULE_PLATFORMS = frozenset({"wechat", "xiaohongshu", "douyin", "bilibili"})


class Base(DeclarativeBase):
    pass


class Asset(Base):
    __tablename__ = "assets"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    filename: Mapped[str]
    size: Mapped[int]


class AssetUpload(Base):
    """One confirmed upload per client operation. Existing assets need no migration."""
    __tablename__ = "asset_uploads"
    request_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    asset_id: Mapped[str] = mapped_column(ForeignKey("assets.id"), unique=True)
    sha256: Mapped[str] = mapped_column(String(64))


class Batch(Base):
    __tablename__ = "batches"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    request_id: Mapped[str] = mapped_column(String(36), unique=True)
    asset_id: Mapped[str] = mapped_column(ForeignKey("assets.id"))
    created_at: Mapped[str]


class CoverAsset(Base):
    __tablename__ = "cover_assets"
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    filename: Mapped[str]
    size: Mapped[int]
    media_type: Mapped[str]

    @property
    def path(self) -> Path:
        return DATA / f"{self.id}.cover"


class BatchMedia(Base):
    __tablename__ = "batch_media"
    batch_id: Mapped[str] = mapped_column(ForeignKey("batches.id"), primary_key=True)
    cover_id: Mapped[str | None] = mapped_column(ForeignKey("cover_assets.id"))
    cover_orientation: Mapped[str | None]
    tags: Mapped[list[str]] = mapped_column(JSON, default=list)


class DeletedBatch(Base):
    __tablename__ = "deleted_batches"
    batch_id: Mapped[str] = mapped_column(ForeignKey("batches.id"), primary_key=True)


class PublishSchedule(Base):
    __tablename__ = "publish_schedules"
    batch_id: Mapped[str] = mapped_column(ForeignKey("batches.id"), primary_key=True)
    scheduled_at: Mapped[str] = mapped_column(index=True)
    status: Mapped[str]
    port: Mapped[int]


class Task(Base):
    __tablename__ = "tasks"
    __table_args__ = (UniqueConstraint("batch_id", "account_id", name="uq_tasks_batch_account"),)
    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    batch_id: Mapped[str] = mapped_column(ForeignKey("batches.id"))
    platform: Mapped[str]
    account_id: Mapped[str | None]
    account_label: Mapped[str] = mapped_column(default="")
    publish_mode: Mapped[str] = mapped_column(default="manual")
    publish_account_id: Mapped[str] = mapped_column(default="")
    platform_work_id: Mapped[str] = mapped_column(default="")
    native_schedule_at: Mapped[str | None]
    bilibili_declaration: Mapped[str | None]
    cover_id: Mapped[str | None] = mapped_column(ForeignKey("cover_assets.id"))
    secondary_cover_id: Mapped[str | None] = mapped_column(ForeignKey("cover_assets.id"))
    cover_orientation: Mapped[str | None]
    cover_target: Mapped[str | None]
    title: Mapped[str]
    description: Mapped[str]
    tags: Mapped[list[str] | None] = mapped_column(JSON(none_as_null=True), nullable=True)
    status: Mapped[str]
    url: Mapped[str] = mapped_column(default="")


def mark_work_deleted(db: Session, task: Task, message: str) -> None:
    task.status = "deleted"
    task.url = ""
    if sync := db.get(PlatformSync, task.id):
        sync.message = message


SYNC_TIMEOUT = timedelta(minutes=8)
SUBMIT_TIMEOUT = timedelta(minutes=2)
QUEUE_TIMEOUT = timedelta(minutes=45)
ACTIVE_SYNC_STATUSES = frozenset({"syncing", "waiting_login"})
QUEUED_SYNC = "queued"
PENDING_SYNC_STATUSES = ACTIVE_SYNC_STATUSES | {QUEUED_SYNC, "submitting", "scheduled"}


class PlatformSync(Base):
    # Preserve the original SQLite table and any existing WeChat sync records.
    __tablename__ = "wechat_syncs"
    task_id: Mapped[str] = mapped_column(ForeignKey("tasks.id"), primary_key=True)
    attempt_id: Mapped[str] = mapped_column(String(32))
    status: Mapped[str]
    message: Mapped[str]
    updated_at: Mapped[str]


def platform_sync_status(sync: PlatformSync) -> dict:
    if sync.status == QUEUED_SYNC and datetime.now(timezone.utc) >= datetime.fromisoformat(sync.updated_at) + QUEUE_TIMEOUT:
        return {"status": "launch_failed", "message": "账号窗口没有在等待时间内开始同步，可重新启动。"}
    if sync.status in ACTIVE_SYNC_STATUSES and datetime.now(timezone.utc) >= datetime.fromisoformat(sync.updated_at) + SYNC_TIMEOUT:
        return {"status": "failed", "message": "同步结果未知，请先检查平台页面，再决定是否重试。"}
    if sync.status == "submitting" and datetime.now(timezone.utc) >= datetime.fromisoformat(sync.updated_at) + SUBMIT_TIMEOUT:
        return {"status": "uncertain", "message": "平台提交结果待核实，请先核对作品管理。"}
    return {"status": sync.status, "message": sync.message}


def recover_expired_syncs(db: Session) -> None:
    now = datetime.now(timezone.utc)
    for states, timeout, target in (
        ({QUEUED_SYNC}, QUEUE_TIMEOUT, "launch_failed"),
        (ACTIVE_SYNC_STATUSES, SYNC_TIMEOUT, "failed"),
        ({"submitting"}, SUBMIT_TIMEOUT, "uncertain"),
    ):
        expired = db.execute(select(PlatformSync).join(Task, Task.id == PlatformSync.task_id).where(
            PlatformSync.status.in_(states), PlatformSync.updated_at <= (now - timeout).isoformat(),
            ~Task.batch_id.in_(select(DeletedBatch.batch_id)),
        )).scalars().all()
        for sync in expired:
            task = db.get(Task, sync.task_id)
            if not task:
                continue
            message = platform_sync_status(sync)["message"]
            updated = db.execute(update(PlatformSync).where(
                PlatformSync.task_id == sync.task_id, PlatformSync.attempt_id == sync.attempt_id,
                PlatformSync.status == sync.status, PlatformSync.updated_at == sync.updated_at,
            ).values(status=target, message=message))
            if updated.rowcount and target == "uncertain" and task.status in {"manual", "failed"}:
                task.status = "uncertain"
    db.commit()


def claim_platform_sync(db: Session, task_id: str) -> PlatformSync | None:
    values = {
        "attempt_id": uuid4().hex, "status": "syncing", "message": "正在上传视频和填写文案。",
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    existing = db.get(PlatformSync, task_id)
    if existing is None:
        sync = PlatformSync(task_id=task_id, **values)
        db.add(sync)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            return None
        return sync
    if platform_sync_status(existing)["status"] not in {"cover_pending", "failed", "copy_changed", QUEUED_SYNC}:
        return None
    result = db.execute(
        update(PlatformSync)
        .where(
            PlatformSync.task_id == task_id, PlatformSync.attempt_id == existing.attempt_id,
            PlatformSync.status == existing.status,
        )
        .values(**values)
    )
    db.commit()
    return db.get(PlatformSync, task_id) if result.rowcount else None


def batch_media_record(db: Session, batch_id: str) -> dict:
    media = db.get(BatchMedia, batch_id)
    if not media:
        return {}
    cover = db.get(CoverAsset, media.cover_id) if media.cover_id else None
    return {
        "tags": media.tags,
        **({"cover": cover_record(cover)} if cover else {}),
        **({"cover_orientation": media.cover_orientation} if cover and media.cover_orientation else {}),
    }


def cover_record(cover: CoverAsset) -> dict:
    return {"id": cover.id, "filename": cover.filename, "size": cover.size, "type": cover.media_type}


def task_cover_record(db: Session, task: Task) -> dict:
    cover = db.get(CoverAsset, task.cover_id) if task.cover_id else None
    if not cover:
        return {}
    record = {"cover": cover_record(cover), "cover_orientation": task.cover_orientation,
              **({"cover_target": task.cover_target} if task.cover_target else {})}
    if task.secondary_cover_id and (secondary := db.get(CoverAsset, task.secondary_cover_id)):
        record["secondary_cover"] = cover_record(secondary)
    return record


def batch_record(db: Session, batch: Batch) -> dict:
    asset = db.get(Asset, batch.asset_id)
    schedule = db.get(PublishSchedule, batch.id)
    tasks = db.execute(
        select(Task, PlatformSync).outerjoin(PlatformSync, PlatformSync.task_id == Task.id)
        .where(Task.batch_id == batch.id).order_by(Task.platform)
    )
    task_records = []
    for task, sync in tasks:
        record = {
            "id": task.id, "platform": task.platform, "title": task.title,
            "description": task.description, "status": task.status, "url": task.url,
        }
        if task.account_id:
            record.update(account_id=task.account_id, account_label=task.account_label)
        if task.publish_mode == "automatic":
            record["publish_mode"] = task.publish_mode
        if task.platform_work_id:
            record["platform_work_id"] = task.platform_work_id
        if task.native_schedule_at:
            record["native_schedule_at"] = task.native_schedule_at
        record.update(task_cover_record(db, task))
        if task.tags is not None:
            record["tags"] = task.tags
        if sync is not None:
            record["platform_sync"] = platform_sync_status(sync)
            if sync.status in {"uncertain", "submitted", "syncing"}:
                record["platform_sync"]["updated_at"] = sync.updated_at
            if sync.status == "retry_confirm":
                record["platform_sync"]["attempt_id"] = sync.attempt_id
            if task.platform == "wechat":
                record["wechat_sync"] = record["platform_sync"]
        task_records.append(record)
    media = batch_media_record(db, batch.id)
    if "cover" not in media:
        representative = next((record["cover"] for record in task_records if record.get("cover")), None)
        if representative is not None:
            media["cover"] = representative
    return {
        "id": batch.id,
        "asset": {"id": asset.id, "filename": asset.filename, "size": asset.size},
        "created_at": batch.created_at,
        "tasks": task_records,
        **media,
        **({"schedule": {"at": schedule.scheduled_at, "status": schedule.status}} if schedule else {}),
    }


def queue_platform_sync(db: Session, task_id: str) -> None:
    sync = db.get(PlatformSync, task_id)
    if sync is None:
        sync = PlatformSync(task_id=task_id)
        db.add(sync)
    sync.attempt_id = uuid4().hex
    sync.status = QUEUED_SYNC
    sync.message = "等待在对应账号窗口同步。"
    sync.updated_at = datetime.now(timezone.utc).isoformat()


def initialize_task_accounts() -> None:
    with engine.connect() as connection:
        if "account_id" in {column["name"] for column in inspect(connection).get_columns("tasks")}:
            return
        if connection.dialect.name != "sqlite":
            constraints = inspect(connection).get_unique_constraints("tasks")
            connection.exec_driver_sql("ALTER TABLE tasks ADD COLUMN account_id VARCHAR")
            connection.exec_driver_sql("ALTER TABLE tasks ADD COLUMN account_label VARCHAR NOT NULL DEFAULT ''")
            for constraint in constraints:
                if set(constraint["column_names"]) == {"batch_id", "platform"}:
                    name = connection.dialect.identifier_preparer.quote(constraint["name"])
                    connection.exec_driver_sql(f"ALTER TABLE tasks DROP CONSTRAINT {name}")
            connection.exec_driver_sql("ALTER TABLE tasks ADD CONSTRAINT uq_tasks_batch_account UNIQUE (batch_id, account_id)")
            connection.commit()
            return
        foreign_keys = connection.exec_driver_sql("PRAGMA foreign_keys").scalar()
        connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
        connection.commit()
        try:
            connection.exec_driver_sql("BEGIN IMMEDIATE")
            if "account_id" in {column["name"] for column in inspect(connection).get_columns("tasks")}:
                connection.commit()
                return
            # Replacing the table preserves IDs and the foreign keys declared by dependent tables.
            connection.exec_driver_sql("""
                CREATE TABLE tasks_account_migration (
                    id VARCHAR(32) PRIMARY KEY NOT NULL, batch_id VARCHAR(32) NOT NULL REFERENCES batches(id),
                    platform VARCHAR NOT NULL, title VARCHAR NOT NULL, description VARCHAR NOT NULL,
                    status VARCHAR NOT NULL, url VARCHAR NOT NULL, account_id VARCHAR, account_label VARCHAR NOT NULL,
                    CONSTRAINT uq_tasks_batch_account UNIQUE (batch_id, account_id)
                )
            """)
            connection.exec_driver_sql("""
                INSERT INTO tasks_account_migration (id, batch_id, platform, title, description, status, url, account_label)
                SELECT id, batch_id, platform, title, description, status, url, '' FROM tasks
            """)
            connection.exec_driver_sql("DROP TABLE tasks")
            connection.exec_driver_sql("ALTER TABLE tasks_account_migration RENAME TO tasks")
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            if foreign_keys:
                connection.exec_driver_sql("PRAGMA foreign_keys=ON")
                connection.commit()


def initialize_publish_modes() -> None:
    with engine.begin() as connection:
        columns = {column["name"] for column in inspect(connection).get_columns("tasks")}
        for name, default in (("publish_mode", "manual"), ("publish_account_id", ""), ("platform_work_id", "")):
            if name not in columns:
                connection.exec_driver_sql(f"ALTER TABLE tasks ADD COLUMN {name} VARCHAR NOT NULL DEFAULT '{default}'")
        for name in ("native_schedule_at", "bilibili_declaration", "cover_id", "cover_orientation", "cover_target", "secondary_cover_id"):
            if name not in columns:
                connection.exec_driver_sql(f"ALTER TABLE tasks ADD COLUMN {name} VARCHAR")
        if "tags" not in columns:
            connection.exec_driver_sql("ALTER TABLE tasks ADD COLUMN tags JSON")
        media_columns = {column["name"] for column in inspect(connection).get_columns("batch_media")}
        if "cover_orientation" not in media_columns:
            connection.exec_driver_sql("ALTER TABLE batch_media ADD COLUMN cover_orientation VARCHAR")


def submit(db: Session, request_id: str, asset_id: str, entries: list[dict], queue_sync=False, *,
           cover_id: str | None = None, tags: list[str] | None = None,
           cover_orientation: str | None = None,
           scheduled_at: datetime | None = None, port: int = 8000) -> tuple[dict, bool]:
    batch = db.scalar(select(Batch).where(Batch.request_id == request_id))
    if batch is not None:
        return batch_record(db, batch), False

    batch = Batch(
        id=uuid4().hex, request_id=request_id, asset_id=asset_id,
        created_at=datetime.now(timezone.utc).isoformat(),
    )
    db.add(batch)
    try:
        db.flush()
        if cover_id or tags:
            db.add(BatchMedia(batch_id=batch.id, cover_id=cover_id, cover_orientation=cover_orientation if cover_id else None,
                              tags=tags or []))
        schedule_time = scheduled_at.astimezone(timezone.utc).isoformat() if scheduled_at else None
        tasks = [
            Task(id=uuid4().hex, batch_id=batch.id, status="manual",
                 native_schedule_at=schedule_time if entry["platform"] in NATIVE_SCHEDULE_PLATFORMS and queue_sync else None, **entry)
            for entry in entries
        ]
        db.add_all(tasks)
        local_tasks = [task for task in tasks if not task.native_schedule_at] if schedule_time else []
        if local_tasks:
            db.add(PublishSchedule(batch_id=batch.id, scheduled_at=schedule_time, status="pending", port=port))
            db.flush()
            db.add_all(PlatformSync(task_id=task.id, attempt_id=uuid4().hex, status="scheduled",
                                    message="等待定时时间，到时将打开账号窗口同步。", updated_at=batch.created_at)
                       for task in local_tasks)
        if queue_sync:
            db.flush()
            for task in tasks:
                if task.native_schedule_at or not schedule_time:
                    queue_platform_sync(db, task.id)
        db.commit()
    except IntegrityError:
        db.rollback()
        existing = db.scalar(select(Batch).where(Batch.request_id == request_id))
        if existing is None:
            raise
        return batch_record(db, existing), False
    return batch_record(db, batch), True
