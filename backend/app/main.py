import asyncio
import hashlib
import logging
import os
import re
import unicodedata
from time import monotonic, sleep
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Lock
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from fastapi import BackgroundTasks, FastAPI, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, HTMLResponse
from fastapi.staticfiles import StaticFiles
from pydantic import AwareDatetime, BaseModel, Field, field_validator
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .accounts import (ACCOUNT_ID_CONFLICT, PlatformAccount, account_identity_taken, account_profile_key,
                       duplicate_account_identities, initialize_accounts, lock_publish_accounts,
                       open_registered_account, router as accounts_router)
from .ego_accounts import PUBLISH_WORKER_REVISION, run_ego_maintenance
from .ai_settings import router as ai_settings_router
from .customer_auto import initialize_handoff_columns
from .customer_service import router as customer_service_router
from .support_ragflow import router as support_ragflow_router
from .customers import initialize_customer_columns, router as customers_router
from .lead_search import router as lead_search_router
from .inbox import router as inbox_router
from .inbox_stream import router as inbox_stream_router
from .publish_copy import router as publish_copy_router
from .leads import initialize_lead_columns, router as leads_router
from .work_metrics import SHANGHAI, router as work_metrics_router
from . import creator_metrics  # Registers account collectors and their tables.
from . import followers  # Registers follower snapshots.
from .services import (
    ACTIVE_SYNC_STATUSES, DATA, NATIVE_SCHEDULE_PLATFORMS, PENDING_SYNC_STATUSES, PLATFORMS, QUEUED_SYNC, SYNC_PLATFORMS,
    Asset, AssetUpload, Base, Batch, CoverAsset, DeletedBatch, PlatformSync, PublishSchedule, Task, batch_media_record, batch_record,
    claim_platform_sync, cover_record,
    engine, initialize_publish_modes, initialize_task_accounts, mark_work_deleted, platform_sync_status, queue_platform_sync, recover_expired_syncs, submit, task_cover_record, workbench_port,
)

MAX_VIDEO = 250 * 1024 * 1024
MAX_COVER = 10 * 1024 * 1024
AUTO_PUBLISH_PLATFORMS = frozenset({"douyin", "wechat", "xiaohongshu", "bilibili"})
NATIVE_SCHEDULE_RULES = {
    "douyin": (120, 14, 1, "2 小时"),
    "xiaohongshu": (60, 14, 1, "1 小时"),
    "bilibili": (5, 15, 5, "5 分钟"),
    "wechat": (0, None, 1, "0 分钟"),
}
SCHEDULE_UPLOAD_MINUTES = 5
logger = logging.getLogger("uvicorn.error")
SYNC_WORKERS: dict[tuple[int, str], float] = {}
PUBLISH_WORKER_RELEASES: dict[tuple[int, str], str] = {}
SYNC_WORKER_TIMEOUT = 20
ACCOUNT_CHECK_DEADLINES: dict[int, float] = {}
ACCOUNT_LOGIN_REPORTS: dict[tuple[int, str], tuple[float, dict, dict]] = {}
READBACK_REQUESTS: dict[tuple[int, str], set[str]] = {}
READBACK_LOCK = Lock()
EDITOR_COMMANDS: dict[str, dict] = {}


@asynccontextmanager
async def lifespan(app: FastAPI):
    Base.metadata.create_all(engine)
    creator_metrics.initialize_creator_columns()
    initialize_task_accounts()
    initialize_publish_modes()
    initialize_lead_columns()
    initialize_customer_columns()
    initialize_handoff_columns()
    initialize_accounts()
    with Session(engine) as db:
        recover_expired_syncs(db)
        creator_metrics.reconcile_collected_publications(db)
        db.commit()
    stop_scheduler = asyncio.Event()
    scheduler = asyncio.create_task(run_publish_scheduler(stop_scheduler))
    maintenance = asyncio.create_task(run_creator_maintenance(stop_scheduler))
    try:
        yield
    finally:
        stop_scheduler.set()
        await scheduler
        await maintenance


app = FastAPI(title="卓力格发布工作台", lifespan=lifespan)
app.include_router(accounts_router)
app.include_router(ai_settings_router)
app.include_router(customer_service_router)
app.include_router(support_ragflow_router)
app.include_router(customers_router)
app.include_router(work_metrics_router)
app.include_router(leads_router)
app.include_router(lead_search_router)
app.include_router(inbox_router)
app.include_router(inbox_stream_router)
app.include_router(publish_copy_router)

@app.get("/api/workbench-instance")
def workbench_instance():
    return {"instance": os.environ.get("WORKBENCH_INSTANCE", "")}


def normalized_publish_tags(values: list[str]) -> list[str]:
    tags = {}
    for value in values:
        tag = value.strip().lstrip("#＃").strip()
        if not tag:
            continue
        if len(tag) > 30 or re.search(r"[\s,#，＃、;；]", tag):
            raise ValueError("每个话题最多 30 字，话题内不能有空格或分隔符")
        tags.setdefault(tag.casefold(), tag)
    return list(tags.values())


class Entry(BaseModel):
    platform: str
    account_id: str | None = Field(default=None, min_length=1, max_length=64)
    title: str = Field(max_length=100)
    description: str = Field(default="", max_length=2000)
    tags: list[str] | None = Field(default=None, max_length=10)
    publish_mode: Literal["manual", "automatic"] = "manual"
    bilibili_declaration: Literal["内容无需标注", "含AI生成内容", "含虚构演绎内容", "内容含营销信息", "个人观点，仅供参考", "内容为转载"] | None = None
    cover_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    secondary_cover_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    cover_orientation: Literal["landscape", "portrait", "widescreen"] | None = None
    cover_target: Literal["wechat_profile", "wechat_share"] | None = None

    @field_validator("tags")
    @classmethod
    def normalize_tags(cls, values: list[str] | None) -> list[str] | None:
        return normalized_publish_tags(values) if values is not None else None


class PublishContent(BaseModel):
    asset_id: str
    cover_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    cover_orientation: Literal["landscape", "portrait"] | None = None
    scheduled_at: AwareDatetime | None = None
    tags: list[str] = Field(default_factory=list, max_length=10)
    entries: list[Entry] = Field(min_length=1, max_length=32)

    @field_validator("tags")
    @classmethod
    def normalize_tags(cls, values: list[str]) -> list[str]:
        return normalized_publish_tags(values)


class Submission(PublishContent):
    request_id: UUID
    queue_sync: bool = False
    allow_partial: bool = False
    current_profile: str | None = Field(default=None, pattern=r"^(?:[0-9a-f]{32})?$")


class QueueFailure(BaseModel):
    message: str = Field(min_length=1, max_length=500)


class PublishCheckRequest(BaseModel):
    task_ids: list[str] = Field(min_length=1, max_length=640)


class Result(BaseModel):
    status: str
    url: str = Field(default="", max_length=2000)


class DraftCopy(BaseModel):
    title: str = Field(max_length=100)
    description: str = Field(default="", max_length=2000)


class DraftCopyEdit(DraftCopy):
    previous: DraftCopy
    previous_scheduled_at: str | None = Field(default=None, max_length=40)
    scheduled_at: AwareDatetime | None = None


class SyncResult(BaseModel):
    attempt_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    status: Literal["syncing", "waiting_login", "ready", "cover_pending", "failed", "launch_failed", "submitted", "uncertain"]
    message: str = Field(min_length=1, max_length=500)
    work_id: str | None = Field(default=None, min_length=1, max_length=128)


class PublishDispatch(BaseModel):
    attempt_id: str = Field(pattern=r"^[0-9a-f]{32}$")
    account_id: str = Field(min_length=1, max_length=64)


WORK_LINKS = {
    "wechat": (r"[A-Za-z0-9_+/=-]{16,128}", ""),
    "douyin": (r"[1-9][0-9]{14,21}", "https://www.douyin.com/video/"),
    "xiaohongshu": (r"[0-9a-f]{24}", "https://www.xiaohongshu.com/explore/"),
    "bilibili": (r"BV[A-Za-z0-9]{10}", "https://www.bilibili.com/video/"),
}


class PublishReadback(BaseModel):
    work_id: str = Field(min_length=1, max_length=128)
    share_url: str = Field(default="", max_length=256)
    observed_at: AwareDatetime | None = None
    platform_created_at: AwareDatetime | None = None
    attempt_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    matched_by_description: bool = False
    status: Literal["review", "published", "failed", "submitted"]


@app.get("/api/platforms")
def platforms():
    return [
        {"id": key, "name": name, "studio": studio, "supports_sync": key in SYNC_PLATFORMS,
         **({"schedule": {"min_minutes": NATIVE_SCHEDULE_RULES[key][0] + SCHEDULE_UPLOAD_MINUTES,
                          "max_days": NATIVE_SCHEDULE_RULES[key][1], "step_minutes": NATIVE_SCHEDULE_RULES[key][2]}}
            if key in NATIVE_SCHEDULE_RULES else {})}
        for key, (name, studio) in PLATFORMS.items()
    ]


def video_intact(db: Session, asset: Asset | None, *, check_content: bool = True) -> bool:
    if asset is None:
        return False
    path = DATA / f"{asset.id}.mp4"
    try:
        if not path.is_file() or path.stat().st_size != asset.size:
            return False
        if check_content:
            receipt = db.scalar(select(AssetUpload).where(AssetUpload.asset_id == asset.id))
            if receipt:
                digest = hashlib.sha256()
                with path.open("rb") as source:
                    while chunk := source.read(1024 * 1024):
                        digest.update(chunk)
                return digest.hexdigest() == receipt.sha256
        return True  # Older assets have no receipt.
    except OSError:
        return False


def upload_receipt(db: Session, request_id: str):
    receipt = db.get(AssetUpload, request_id)
    if receipt is None:
        return None
    asset = db.get(Asset, receipt.asset_id)
    if not video_intact(db, asset):
        raise HTTPException(409, "已上传的视频文件丢失或内容已改变，请核对后重新选择视频")
    return {"id": asset.id, "filename": asset.filename, "size": asset.size, "sha256": receipt.sha256}


@app.get("/api/assets/by-request/{request_id}")
def get_upload_receipt(request_id: UUID):
    with Session(engine) as db:
        result = upload_receipt(db, str(request_id))
        if result is None:
            raise HTTPException(404, "尚未找到本次上传的回执")
        return result


def discard_upload(path: Path, created: os.stat_result | None):
    if created is None:
        return
    try:
        if os.path.samestat(created, path.stat(follow_symlinks=False)):
            path.unlink()
    except FileNotFoundError:
        pass


def read_video(video: UploadFile, output=None):
    size = 0
    digest = hashlib.sha256()
    while chunk := video.file.read(1024 * 1024):
        if not size and (len(chunk) < 12 or chunk[4:8] != b"ftyp"):
            raise HTTPException(400, "文件无法识别为 MP4 视频")
        size += len(chunk)
        if size > MAX_VIDEO:
            raise HTTPException(413, "本地试跑支持 250 MB 以内的视频")
        if output is not None:
            output.write(chunk)
        digest.update(chunk)
    if not size:
        raise HTTPException(400, "文件无法识别为 MP4 视频")
    return size, digest.hexdigest()


def match_upload(previous, filename, size, digest):
    if (previous["filename"], previous["size"], previous["sha256"]) != (filename, size, digest):
        raise HTTPException(409, "本次上传编号已对应其他视频，请重新选择文件")
    return {k: previous[k] for k in ("id", "filename", "size")}


@app.post("/api/assets", status_code=201)
def upload_asset(video: UploadFile,
                 request_id: Annotated[UUID | None, Header(alias="Idempotency-Key")] = None):
    filename = Path((video.filename or "").replace("\\", "/")).name
    if not filename.lower().endswith(".mp4"):
        raise HTTPException(400, "请选择 MP4 视频")
    if video.size is not None and video.size > MAX_VIDEO:
        raise HTTPException(413, "本地试跑支持 250 MB 以内的视频")
    key = str(request_id or uuid4())
    if request_id:
        with Session(engine) as db:
            previous = upload_receipt(db, key)
        if previous:
            return match_upload(previous, filename, *read_video(video))
    asset_id = uuid4().hex
    path = DATA / f"{asset_id}.mp4"
    created = None
    committed = False
    try:
        with path.open("xb") as output:
            created = os.fstat(output.fileno())
            size, digest = read_video(video, output)
        with Session(engine) as db:
            db.add(Asset(id=asset_id, filename=filename, size=size))
            try:
                db.flush()
                db.add(AssetUpload(request_id=key, asset_id=asset_id, sha256=digest))
                db.commit()
                committed = True
            except IntegrityError:
                # Concurrent retries race on the unique key. Only the winner owns a file.
                db.rollback()
                previous = upload_receipt(db, key) if request_id else None
                if previous is None:
                    raise
                return match_upload(previous, filename, size, digest)
    finally:
        if not committed:
            discard_upload(path, created)
    return {"id": asset_id, "filename": filename, "size": size}


@app.get("/api/assets/{asset_id}")
def get_asset(asset_id: str):
    with Session(engine) as db:
        asset = db.get(Asset, asset_id)
        if asset is None:
            raise HTTPException(404, "找不到素材")
        path = DATA / f"{asset.id}.mp4"
        if not video_intact(db, asset, check_content=False):
            raise HTTPException(404, "素材文件已不可用")
        return FileResponse(path, media_type="video/mp4")


@app.post("/api/covers", status_code=201)
def upload_cover(image: UploadFile):
    filename = Path((image.filename or "").replace("\\", "/")).name
    suffix = Path(filename).suffix.lower()
    data = image.file.read(MAX_COVER + 1)
    if len(data) > MAX_COVER:
        raise HTTPException(413, "封面不能超过 10 MB")
    if suffix == ".png" and data.startswith(b"\x89PNG\r\n\x1a\n") and data[12:16] == b"IHDR":
        media_type = "image/png"
    elif suffix in {".jpg", ".jpeg"} and data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"):
        media_type = "image/jpeg"
    else:
        raise HTTPException(422, "请选择有效的 JPG 或 PNG 封面")
    asset = CoverAsset(id=uuid4().hex, filename=filename, size=len(data), media_type=media_type)
    path = asset.path
    record = cover_record(asset)
    created = None
    try:
        with path.open("xb") as output:
            created = os.fstat(output.fileno())
            output.write(data)
        with Session(engine) as db:
            db.add(asset)
            db.commit()
            created = None
    finally:
        discard_upload(path, created)
    return record


@app.get("/api/covers/{cover_id}")
def get_cover(cover_id: str):
    with Session(engine) as db:
        cover = db.get(CoverAsset, cover_id)
        if cover is None or not cover.path.is_file():
            raise HTTPException(404, "找不到封面图片")
        return FileResponse(cover.path, media_type=cover.media_type, headers={"X-Content-Type-Options": "nosniff"})


@app.post("/api/batches", status_code=201)
def create_batch(body: Submission, request: Request, background: BackgroundTasks):
    port = 5173 if request.url.port == 5173 else 8000
    with Session(engine) as db:
        existing = db.scalar(select(Batch).where(Batch.request_id == str(body.request_id)))
        if existing:
            if db.get(DeletedBatch, existing.id) is not None:
                raise HTTPException(409, "这次提交的发布记录已删除，请重新创建任务")
            return with_current_sync_profile(db, batch_record(db, existing), body, port)
        if db.get(Asset, body.asset_id) is None:
            raise HTTPException(404, "请重新上传视频")
        lock_publish_accounts(db, [entry.account_id for entry in body.entries if entry.account_id])
        checks, entries = publishing_checks(db, body, body.queue_sync)
        partial = body.queue_sync and body.allow_partial
        if not partial:
            problems = [issue for check in checks for issue in check["issues"]]
            if problems:
                raise HTTPException(422, problems[0])
        login_states = current_account_login_states(db, port) if body.queue_sync else {}
        login_issues = {
            "needs_login": "请先登录，再确认发布。",
            "wrong_account": "请切换到正确账号，再确认发布。",
            "duplicate_account": "当前登录账号已绑定到其他发布账号，请先核对账号。",
        }
        ready, skipped = [], []
        for entry, check in zip(entries, checks, strict=True):
            issues = list(check["issues"])
            if issue := login_issues.get(login_states.get(entry["account_id"])):
                if not partial:
                    raise HTTPException(409, f'{entry["account_label"]}：{issue}')
                issues.append(issue)
            if issues:
                skipped.append({"account_id": entry["account_id"], "issues": issues})
            else:
                ready.append(entry)
        if not ready:
            raise HTTPException(422, skipped[0]["issues"][0])
        record, created = submit(db, str(body.request_id), body.asset_id, ready, body.queue_sync,
                                 cover_id=body.cover_id, cover_orientation=body.cover_orientation, tags=body.tags,
                                 scheduled_at=body.scheduled_at, port=port)
        if db.get(DeletedBatch, record["id"]) is not None:
            raise HTTPException(409, "这次提交的发布记录已删除，请重新创建任务")
        if created and body.queue_sync:
            remote_tasks = [
                task for task in record["tasks"]
                if task["platform_sync"]["status"] == QUEUED_SYNC and (
                    not uses_current_profile(task, body.current_profile) or
                    not publish_worker_current(port, account_profile_key(task["account_id"], task["platform"]))
                )
            ]
            if remote_tasks:
                background.add_task(launch_sync_windows, record["id"], remote_tasks, port)
        if created and skipped:
            record["skipped_accounts"] = skipped
        return with_current_sync_profile(db, record, body, port)


def uses_current_profile(task: dict, profile: str | None) -> bool:
    return profile is not None and bool(task.get("account_id")) and account_profile_key(task["account_id"], task["platform"]) == profile


def with_current_sync_profile(db: Session, record: dict, body: Submission, port: int) -> dict:
    if body.queue_sync and any(
        task.get("platform_sync", {}).get("status") == QUEUED_SYNC and uses_current_profile(task, body.current_profile)
        and publish_worker_current(port, body.current_profile)
        for task in record["tasks"]
    ):
        record["local_sync_profile"] = body.current_profile
    return record


def native_schedule_issue(platform: str, at: datetime | None, *, before_upload: bool = False) -> str:
    if at is None or platform not in NATIVE_SCHEDULE_RULES:
        return ""
    minimum, days, step, minimum_label = NATIVE_SCHEDULE_RULES[platform]
    name = PLATFORMS[platform][0]
    if at.second or at.microsecond or at.astimezone(SHANGHAI).minute % step:
        return f"{name}定时发布请按 {step} 分钟间隔选择时间。"
    lead = at - datetime.now(timezone.utc)
    if days is not None and lead > timedelta(days=days):
        return f"{name}定时发布请选择 {days} 天内的时间。"
    if lead <= timedelta(0) or lead < timedelta(minutes=minimum):
        return (f"{name}定时发布请选择未来的时间。" if not minimum
                else f"{name}定时发布至少要提前 {minimum_label}。")
    if before_upload and lead < timedelta(minutes=minimum + SCHEDULE_UPLOAD_MINUTES):
        return f"{name}定时发布请至少提前 {minimum + SCHEDULE_UPLOAD_MINUTES} 分钟，包含 {SCHEDULE_UPLOAD_MINUTES} 分钟上传余量。"
    return ""


def publishing_checks(db: Session, body: PublishContent, queue_sync: bool):
    checks, entries = [], []
    seen = set()
    identity_conflicts = duplicate_account_identities(db)
    has_video = not queue_sync or video_intact(db, db.get(Asset, body.asset_id))
    cover = db.get(CoverAsset, body.cover_id) if body.cover_id else None
    past_schedule = body.scheduled_at is not None and body.scheduled_at <= datetime.now(timezone.utc)
    for entry in body.entries:
        suffix = " ".join("#" + tag for tag in (entry.tags if entry.tags is not None else body.tags))
        issues = []
        key = (entry.platform, entry.account_id)
        title = entry.title.strip()
        account = db.get(PlatformAccount, entry.account_id) if entry.account_id else None
        if entry.platform not in PLATFORMS or key in seen:
            issues.append("请选择不同的有效发布账号")
        seen.add(key)
        if entry.account_id and (not account or account.platform != entry.platform):
            issues.append("账号已变更，请重新选择")
        if account and (account.platform, account.external_id) in identity_conflicts:
            issues.append(ACCOUNT_ID_CONFLICT)
        if queue_sync and not entry.account_id:
            issues.append("请选择发布账号")
        if queue_sync and entry.platform not in SYNC_PLATFORMS:
            issues.append("此平台暂不支持同步")
        if queue_sync and not has_video:
            issues.append("视频文件丢失或内容已改变，请检查后重新上传")
        if body.cover_id and (not cover or not cover.path.is_file()):
            issues.append("找不到封面图片，请重新上传封面")
        if entry.platform not in AUTO_PUBLISH_PLATFORMS:
            if body.scheduled_at:
                issues.append("此平台目前只支持立即同步，请在官网确认发表")
            if entry.cover_id or body.cover_id:
                issues.append("此平台请在官网选择封面")
        if entry.cover_id:
            account_cover = db.get(CoverAsset, entry.cover_id)
            if not account_cover or not account_cover.path.is_file():
                issues.append("找不到这个平台的封面，请重新上传封面")
            allowed = {"douyin": {"landscape", "portrait"}, "xiaohongshu": {"landscape", "portrait"},
                       "bilibili": {"landscape", "widescreen"}}
            if entry.platform in allowed and entry.cover_orientation not in allowed[entry.platform]:
                issues.append("请选择此平台支持的封面比例")
        if entry.secondary_cover_id:
            valid_pair = (entry.platform == "douyin" and entry.cover_orientation in {"landscape", "portrait"}) or (
                entry.platform == "wechat" and entry.cover_orientation == "portrait" and entry.cover_target == "wechat_profile")
            if not valid_pair or not entry.cover_id or entry.secondary_cover_id == entry.cover_id:
                issues.append("双封面需要分别选用横版和竖版图片")
            secondary = db.get(CoverAsset, entry.secondary_cover_id)
            if not secondary or not secondary.path.is_file():
                issues.append("找不到另一张封面，请重新上传封面")
        if entry.cover_target:
            ratio = {"wechat_profile": "portrait", "wechat_share": "landscape"}[entry.cover_target]
            if entry.platform != "wechat" or not entry.cover_id or entry.cover_orientation != ratio:
                issues.append("视频号个人主页卡片用 3:4，分享卡片用 4:3。请选择对应封面。")
        if not title:
            issues.append("请填写标题")
        elif entry.platform == "wechat" and any(
            char not in '《》〈〉“”‘’「」『』"\'：:+＋?？%％℃' and unicodedata.category(char)[0] in "PS"
            for char in title
        ):
            issues.append("视频号短标题含不支持的符号，请在视频号文案中改用空格或官网支持的符号。")
        if past_schedule:
            issues.append("定时时间已过，请重新选择")
        if schedule_issue := native_schedule_issue(entry.platform, body.scheduled_at, before_upload=True):
            issues.append(schedule_issue)
        if body.scheduled_at and not queue_sync:
            issues.append("定时发布需要确认并开始同步")
        automatic_issues = []
        if entry.platform not in AUTO_PUBLISH_PLATFORMS:
            automatic_issues.append("该平台暂不支持自动发表")
        elif not account or not account.external_id:
            automatic_issues.append("请先在账号管理登记平台账号 ID")
        elif entry.platform == "douyin" and (len(title) > 30 or len("\n".join(filter(None, (entry.description.strip(), suffix)))) > 1000):
            automatic_issues.append("自动发表要求标题不超过 30 字，简介含话题不超过 1000 字")
        if entry.bilibili_declaration and entry.platform != "bilibili":
            issues.append("创作声明仅适用于 B 站")
        if entry.publish_mode == "automatic":
            issues.extend(automatic_issues)
            if entry.platform == "bilibili" and not entry.bilibili_declaration:
                issues.append("B 站自动投稿需要先选择创作声明")
            if not queue_sync:
                issues.append("自动发表需要确认并开始同步")
        checks.append({"account_id": entry.account_id, "issues": issues, "automatic_issues": automatic_issues})
        entries.append({
            "platform": entry.platform, "account_id": entry.account_id,
            "account_label": (account.nickname or account.label) if account else "",
            "title": title, "description": entry.description.strip(),
            "tags": entry.tags,
            "publish_mode": entry.publish_mode,
            "bilibili_declaration": entry.bilibili_declaration,
            "publish_account_id": account.external_id if account else "",
            "cover_id": entry.cover_id, "cover_orientation": entry.cover_orientation if entry.cover_id else None,
            "secondary_cover_id": entry.secondary_cover_id,
            "cover_target": entry.cover_target,
        })
    return checks, entries


@app.post("/api/publish/preflight")
def preflight_publish(body: PublishContent):
    with Session(engine) as db:
        checks, _ = publishing_checks(db, body, True)
    return checks


def sync_launch_failed(db: Session, task_ids: list[str], message: str, queued_before: str | None = None):
    queued = update(PlatformSync).where(
        PlatformSync.task_id.in_(task_ids), PlatformSync.status == QUEUED_SYNC,
    )
    if queued_before is not None:
        queued = queued.where(PlatformSync.updated_at <= queued_before)
    db.execute(queued.values(status="launch_failed", message=message[:500], updated_at=datetime.now(timezone.utc).isoformat()))
    db.commit()


def sync_worker_online(port: int, profile: str) -> bool:
    return monotonic() - SYNC_WORKERS.get((port, profile), float("-inf")) < SYNC_WORKER_TIMEOUT


@app.get("/api/accounts/connections")
def account_connections(request: Request):
    port = 5173 if request.url.port == 5173 else 8000
    with Session(engine) as db:
        return {account.id: publish_worker_current(port, account_profile_key(account.id, account.platform))
                for account in db.scalars(select(PlatformAccount))}


class AccountLoginReport(BaseModel):
    accounts: dict[str, Literal["logged_in", "needs_login", "checking", "unrecognized", "last_logged_in", "no_tab"]]
    identities: dict[str, str]


@app.get("/api/accounts/login-states")
def account_login_states(request: Request):
    port = 5173 if request.url.port == 5173 else 8000
    now = monotonic()
    ACCOUNT_CHECK_DEADLINES[port] = now + 12
    with Session(engine) as db:
        return current_account_login_states(db, port)


def current_account_login_states(db: Session, port: int):
    now = monotonic()
    states = {}
    accounts = list(db.scalars(select(PlatformAccount)))
    registered = {(account.platform, account.external_id) for account in accounts if account.external_id}
    for account in accounts:
        profile = account_profile_key(account.id, account.platform)
        report = ACCOUNT_LOGIN_REPORTS.get((port, profile))
        if not report:
            continue
        checked, statuses, identities = report
        status = statuses.get(account.platform)
        seen_id = identities.get(account.platform)
        if status == "logged_in" and account.external_id and seen_id and account.external_id != seen_id:
            status = "wrong_account"
        if status == "logged_in" and not account.external_id and (account.platform, seen_id) in registered:
            status = "duplicate_account"
        if not sync_worker_online(port, profile) or now - checked > 45:
            status = "last_logged_in" if status == "logged_in" else None
        if status:
            states[account.id] = status
    return states


@app.post("/api/accounts/login-states")
def report_account_login(body: AccountLoginReport, request: Request, x_zolytech_worker: Literal["1"] = Header(),
                         x_zolytech_browser: Literal["ego"] = Header(),
                         x_zolytech_profile: str = Header(default="", pattern=r"^(?:[0-9a-f]{32})?$")):
    port = 5173 if request.url.port == 5173 else 8000
    if not sync_worker_online(port, x_zolytech_profile):
        raise HTTPException(409, "同步助手尚未连接")
    ACCOUNT_LOGIN_REPORTS[(port, x_zolytech_profile)] = (monotonic(), body.accounts, body.identities)
    return {"ok": True}


def publish_worker_current(port: int, profile: str | None) -> bool:
    return profile is not None and sync_worker_online(port, profile) and (
        PUBLISH_WORKER_RELEASES.get((port, profile)) == PUBLISH_WORKER_REVISION
    )


@app.get("/api/publish/queue-worker")
def poll_publish_queue(request: Request, x_zolytech_worker: Literal["1"] = Header(),
                       x_zolytech_profile: str = Header(default="", pattern=r"^(?:[0-9a-f]{32})?$"),
                       include_editors: bool = False, x_zolytech_browser: str = Header(default=""),
                       x_zolytech_publish_revision: str = Header(default="")):
    if x_zolytech_browser != "ego":
        raise HTTPException(409, "请使用已绑定账号的 ego lite 同步助手")
    port = 5173 if request.url.port == 5173 else 8000
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=45)).isoformat()
    SYNC_WORKERS[(port, x_zolytech_profile)] = monotonic()
    PUBLISH_WORKER_RELEASES[(port, x_zolytech_profile)] = x_zolytech_publish_revision
    with Session(engine) as db:
        queued = (
            select(Task.id, Task.platform, Task.account_id, PlatformAccount.external_id)
            .join(PlatformSync, PlatformSync.task_id == Task.id)
            .join(PlatformAccount, PlatformAccount.id == Task.account_id)
            .outerjoin(DeletedBatch, DeletedBatch.batch_id == Task.batch_id)
            .where(PlatformSync.status == QUEUED_SYNC, PlatformSync.updated_at > cutoff,
                   Task.status.in_(("manual", "failed")), DeletedBatch.batch_id.is_(None),
                   PlatformAccount.platform == Task.platform)
            .order_by(PlatformSync.updated_at)
        )
        tasks = [dict(item) for item in db.execute(queued).mappings()
                 if account_profile_key(item["account_id"], item["platform"]) == x_zolytech_profile]
    if x_zolytech_publish_revision != PUBLISH_WORKER_REVISION:
        tasks = []
    if include_editors:
        editors = [{"id": key, "task_id": command["task_id"]} for key, command in list(EDITOR_COMMANDS.items())
                   if command["port"] == port and command["profile"] == x_zolytech_profile
                   and not command["result"] and command["expires"] > monotonic()]
        return {"tasks": tasks[:32], "editors": editors,
                "check_accounts": monotonic() < ACCOUNT_CHECK_DEADLINES.get(port, 0),
                "collect_metrics": False}
    return tasks[:32]


class EditorCommandResult(BaseModel):
    ok: bool
    error: str = Field(default="", max_length=500)
    matchedByCopy: bool = False


@app.post("/api/publish/editor-worker/{command_id}")
def complete_editor_command(command_id: str, body: EditorCommandResult, request: Request,
                            x_zolytech_worker: Literal["1"] = Header(), x_zolytech_profile: str = Header(default="")):
    command = EDITOR_COMMANDS.get(command_id)
    port = 5173 if request.url.port == 5173 else 8000
    if not command or command["profile"] != x_zolytech_profile or command["port"] != port or command["expires"] <= monotonic():
        raise HTTPException(404, "打开发布页的请求已结束")
    command["result"] = body.model_dump()
    return {"ok": True}


def launch_sync_windows(batch_id: str, tasks: list[dict], port: int):
    profiles = {}
    for task in tasks:
        if task.get("account_id"):
            key = account_profile_key(task["account_id"], task["platform"])
            account_id, ids = profiles.setdefault(key, (task["account_id"], []))
            ids.append(task["id"])
    for profile, (account_id, ids) in profiles.items():
        with Session(engine) as db:
            if publish_worker_current(port, profile):
                continue
            account = db.get(PlatformAccount, account_id)
            if not account:
                sync_launch_failed(db, ids, "账号已变更，请重新选择。")
                continue
            message = "同步助手未接入新版发布队列。请在账号管理打开检查，再重试同步。"
            try:
                open_registered_account(account, port, sync_batch=batch_id)
            except HTTPException as error:
                message = str(error.detail)
            # The launcher reporting success does not prove the worker can take tasks.
            for _ in range(12):
                if publish_worker_current(port, profile):
                    break
                sleep(1)
            else:
                if not publish_worker_current(port, profile):
                    sync_launch_failed(db, ids, message)


def fail_disconnected_publish_queue(db: Session):
    cutoff = (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()
    waiting = db.execute(select(Task.id, Task.account_id, Task.platform).join(PlatformSync).where(
        Task.account_id.is_not(None), PlatformSync.status == QUEUED_SYNC, PlatformSync.updated_at <= cutoff,
    ))
    offline = [task_id for task_id, account_id, platform in waiting
               if not any(publish_worker_current(port, account_profile_key(account_id, platform)) for port in (5173, 8000))]
    if offline:
        sync_launch_failed(db, offline, "同步助手离线或版本不匹配。请在账号管理打开检查，再重试同步。", cutoff)


def dispatch_due_publish_schedules():
    now = datetime.now(timezone.utc).isoformat()
    with Session(engine) as db:
        recover_expired_syncs(db)
        fail_disconnected_publish_queue(db)
        due = db.execute(
            select(PublishSchedule.batch_id, PublishSchedule.port)
            .where(PublishSchedule.status == "pending", PublishSchedule.scheduled_at <= now)
            .order_by(PublishSchedule.scheduled_at)
        ).all()
    for batch_id, port in due:
        with Session(engine) as db:
            claimed = db.execute(update(PublishSchedule).where(
                PublishSchedule.batch_id == batch_id, PublishSchedule.status == "pending",
            ).values(status="dispatched"))
            if not claimed.rowcount:
                continue
            tasks = db.execute(
                select(Task.id, Task.account_id, Task.platform).join(PlatformSync)
                .where(Task.batch_id == batch_id, PlatformSync.status == "scheduled")
            ).mappings().all()
            db.execute(update(PlatformSync).where(PlatformSync.task_id.in_([task["id"] for task in tasks]))
                       .values(status=QUEUED_SYNC, message="已到定时时间，等待账号窗口同步。", updated_at=now))
            db.commit()
        launch_sync_windows(batch_id, tasks, port)


async def run_publish_scheduler(stop: asyncio.Event):
    while not stop.is_set():
        try:
            await asyncio.to_thread(dispatch_due_publish_schedules)
        except Exception:
            logger.exception("Scheduled publish dispatch failed")
        try:
            await asyncio.wait_for(stop.wait(), timeout=5)
        except TimeoutError:
            pass


@app.post("/api/batches/{batch_id}/cancel-schedule")
def cancel_publish_schedule(batch_id: str):
    with Session(engine) as db:
        batch = db.get(Batch, batch_id)
        if batch is None or db.get(DeletedBatch, batch_id):
            raise HTTPException(404, "找不到发布批次")
        changed = db.execute(update(PublishSchedule).where(
            PublishSchedule.batch_id == batch_id, PublishSchedule.status == "pending",
        ).values(status="cancelled"))
        if not changed.rowcount:
            schedule = db.get(PublishSchedule, batch_id)
            if schedule and schedule.status == "cancelled":
                return batch_record(db, batch)
            raise HTTPException(409, "定时任务已开始或已变更，请刷新列表")
        db.execute(update(PlatformSync).where(
            PlatformSync.task_id.in_(select(Task.id).where(Task.batch_id == batch_id)),
            PlatformSync.status == "scheduled",
        ).values(status="cancelled", message="定时发布已取消。", updated_at=datetime.now(timezone.utc).isoformat()))
        db.commit()
        return batch_record(db, batch)


@app.get("/api/batches")
def list_batches():
    with Session(engine) as db:
        visible = select(Batch).outerjoin(DeletedBatch).where(DeletedBatch.batch_id.is_(None))
        scheduled = select(PublishSchedule.batch_id).where(PublishSchedule.status == "pending")
        active = select(Task.batch_id).join(PlatformSync, PlatformSync.task_id == Task.id).where(
            (PlatformSync.status.in_(PENDING_SYNC_STATUSES | {"retry_check", "retry_confirm"})) |
            (Task.status.in_({"submitted", "review", "uncertain"})))
        pending = db.scalars(visible.where(or_(Batch.id.in_(scheduled), Batch.id.in_(active))).order_by(Batch.created_at.desc())).all()
        recent = db.scalars(visible.where(Batch.id.not_in(scheduled), Batch.id.not_in(active)).order_by(Batch.created_at.desc()).limit(30)).all()
        batches = sorted([*pending, *recent], key=lambda batch: batch.created_at, reverse=True)
        return [batch_record(db, batch) for batch in batches]


@app.get("/api/publish-records")
def list_publish_records(page: int = Query(default=1, ge=1), page_size: int = Query(default=20, ge=1, le=100),
                         platform: str = "", status: str = "", search: str = Query(default="", max_length=500)):
    with Session(engine) as db:
        matching = select(Task.id).where(Task.batch_id == Batch.id)
        if platform:
            matching = matching.where(Task.platform == platform)
        if status == "history":
            matching = matching.where(Task.status.in_(("published", "deleted")))
        elif status:
            matching = matching.where(Task.status == status)
        if value := search.strip().lower():
            matching = matching.where(or_(*(func.lower(column).contains(value, autoescape=True) for column in
                (Task.title, Task.description, Task.account_label, Asset.filename))))
        visible = select(Batch).join(Asset, Asset.id == Batch.asset_id).where(
            ~Batch.id.in_(select(DeletedBatch.batch_id)), matching.correlate(Batch, Asset).exists())
        total = db.scalar(select(func.count()).select_from(visible.subquery())) or 0
        page = min(page, max(1, (total + page_size - 1) // page_size))
        rows = db.scalars(visible.order_by(Batch.created_at.desc(), Batch.id.desc())
                          .offset((page - 1) * page_size).limit(page_size)).all()
        return {"items": [batch_record(db, batch) for batch in rows], "total": total, "page": page, "page_size": page_size}


@app.get("/api/batches/{batch_id}")
def get_batch(batch_id: str):
    with Session(engine) as db:
        batch = db.get(Batch, batch_id)
        if batch is None or db.get(DeletedBatch, batch_id) is not None:
            raise HTTPException(404, "找不到发布批次")
        return batch_record(db, batch)


@app.delete("/api/batches/{batch_id}")
def delete_batch(batch_id: str, cancel_sync: bool = False):
    with Session(engine) as db:
        if db.get(Batch, batch_id) is None:
            raise HTTPException(404, "找不到发布记录")
        if db.get(DeletedBatch, batch_id) is not None:
            return {"ok": True}
        try:
            db.add(DeletedBatch(batch_id=batch_id))
            # Serialize cancellation with the scheduler and the extension's publish claim.
            db.flush()
            schedule = db.get(PublishSchedule, batch_id)
            if schedule and schedule.status == "pending":
                raise HTTPException(409, "请先取消定时发布，再删除这批记录")
            syncs = db.scalars(select(PlatformSync).join(Task).where(Task.batch_id == batch_id)).all()
            states = {platform_sync_status(sync)["status"] for sync in syncs}
            if "submitting" in states:
                raise HTTPException(409, "正在向平台提交，请稍后刷新并核对发布结果。")
            if states & PENDING_SYNC_STATUSES and not cancel_sync:
                raise HTTPException(409, "此批次仍在同步。可选择取消工作台任务并删除。")
            for sync in syncs:
                if sync.status in ACTIVE_SYNC_STATUSES | {QUEUED_SYNC}:
                    sync.status = "cancelled"
                    sync.message = "工作台同步任务已取消。"
                    sync.updated_at = datetime.now(timezone.utc).isoformat()
            db.commit()
        except IntegrityError:
            db.rollback()
            if db.get(DeletedBatch, batch_id) is None:
                raise
    return {"ok": True}


@app.post("/api/tasks/{task_id}/wechat-sync")
def start_wechat_sync(task_id: str, x_zolytech_sync: Literal["1"] = Header()):
    return start_sync(task_id, {"wechat"})


@app.post("/api/tasks/{task_id}/queue-sync")
def retry_bound_sync(
    task_id: str, request: Request, background: BackgroundTasks,
    current_profile: str | None = None, resync: bool = False, confirm_retry: str | None = None,
):
    with Session(engine) as db:
        recover_expired_syncs(db)
        task = db.get(Task, task_id)
        if not task or not task.account_id or db.get(DeletedBatch, task.batch_id):
            raise HTTPException(404, "找不到已绑定账号的同步任务")
        lock_publish_accounts(db, [task.account_id])
        db.refresh(task)
        sync = db.get(PlatformSync, task.id)
        state = platform_sync_status(sync)["status"] if sync else None
        if task.platform in WORK_LINKS and task.platform_work_id:
            raise HTTPException(409, "此任务已关联平台作品，请先查看该作品")
        manual_ready = resync and task.status == "manual" and state == "ready"
        domestic = task.platform in WORK_LINKS
        retry_review = domestic and not task.platform_work_id and state in {"failed", "cover_pending", "ready", "copy_changed", "uncertain", "retry_check", "retry_confirm"}
        confirmed = retry_review and state == "retry_confirm" and confirm_retry == sync.attempt_id
        if confirm_retry and not confirmed:
            raise HTTPException(409, "重试核对已失效，请刷新记录后重新核对")
        allowed = manual_ready or state in {None, "cover_pending", "failed", "launch_failed", "copy_changed", QUEUED_SYNC}
        if not retry_review and (task.status not in {"manual", "failed"} or not allowed):
            raise HTTPException(409, "该任务暂不能重新启动同步")
        if retry_review and task.status not in {"manual", "failed", "uncertain"}:
            raise HTTPException(409, "该任务暂不能重新启动同步")
        if not (account := db.get(PlatformAccount, task.account_id)) or account.platform != task.platform:
            raise HTTPException(409, "发布账号已变更，请重新选择账号")
        bound_profile = account_profile_key(task.account_id, task.platform)
        port = 5173 if request.url.port == 5173 else 8000
        if retry_review and not confirmed:
            bound_readback_task(db, task.id, bound_profile)
            if state != "retry_check":
                sync.status = "retry_check"
                sync.message = "重试前正在核对平台作品，避免重复发布。"
            db.commit()
            with READBACK_LOCK:
                READBACK_REQUESTS.setdefault((workbench_port(), bound_profile), set()).add(task.id)
            return {"ok": True, "checking": True}
        if account_identity_taken(db, account, account.external_id):
            raise HTTPException(409, ACCOUNT_ID_CONFLICT)
        if task.native_schedule_at and (issue := native_schedule_issue(task.platform, datetime.fromisoformat(task.native_schedule_at), before_upload=True)):
            if not confirmed:
                raise HTTPException(409, issue)
            task.status = "manual"
            sync.status = "copy_changed"
            sync.message = "已确认尚未提交。" + issue + " 请修改任务后重新同步。"
            db.commit()
            return {"ok": True, "needs_edit": True}
        if confirmed:
            task.status = "manual"
        if sync and state != QUEUED_SYNC:
            updated = db.execute(update(PlatformSync).where(
                PlatformSync.task_id == task.id, PlatformSync.attempt_id == sync.attempt_id,
                PlatformSync.status == sync.status, PlatformSync.updated_at == sync.updated_at,
            ).values(
                attempt_id=uuid4().hex, status=QUEUED_SYNC, message="等待在对应账号窗口同步。",
                updated_at=datetime.now(timezone.utc).isoformat(),
            ))
            if not updated.rowcount:
                raise HTTPException(409, "该任务正在同步")
        elif not sync:
            queue_platform_sync(db, task.id)
        try:
            db.commit()
        except IntegrityError:
            raise HTTPException(409, "该任务正在同步") from None
        if current_profile == bound_profile and publish_worker_current(port, bound_profile):
            return {"ok": True, "local_sync_profile": current_profile, "batch_id": task.batch_id}
        background.add_task(launch_sync_windows, task.batch_id, [
            {"id": task.id, "account_id": task.account_id, "platform": task.platform},
        ], 5173 if request.url.port == 5173 else 8000)
    return {"ok": True}


@app.patch("/api/tasks/{task_id}/queue-sync")
def report_launch_failure(task_id: str, body: QueueFailure, x_zolytech_sync: Literal["1"] = Header()):
    with Session(engine) as db:
        sync_launch_failed(db, [task_id], body.message)
    logger.info("Sync launch failed for %s: %s", task_id, body.message)
    return {"ok": True}


@app.post("/api/tasks/{task_id}/extension-sync")
def start_extension_sync(
    task_id: str, x_zolytech_sync: Literal["1"] = Header(), x_zolytech_profile: str = Header(default=""),
    x_zolytech_auto_publish: str = Header(default=""), x_zolytech_platform: str = Header(default=""),
    x_zolytech_media: str = Header(default=""),
    x_zolytech_xhs_topics: str = Header(default=""),
    x_zolytech_douyin_topics: str = Header(default=""),
    x_zolytech_douyin_landscape_cover: str = Header(default=""),
    x_zolytech_douyin_schedule: str = Header(default=""),
    x_zolytech_native_schedule: str = Header(default=""),
    x_zolytech_manual_schedule: str = Header(default=""),
    x_zolytech_bilibili_manual_declaration: str = Header(default=""),
    x_zolytech_platform_covers: str = Header(default=""),
    x_zolytech_wechat_cover_target: str = Header(default=""),
    x_zolytech_xhs_cover_verify: str = Header(default=""),
    x_zolytech_saved_cover_verify: str = Header(default=""),
    x_zolytech_douyin_dual_cover: str = Header(default=""),
    x_zolytech_wechat_cover_verify: str = Header(default=""),
):
    return start_sync(task_id, SYNC_PLATFORMS, x_zolytech_profile, x_zolytech_auto_publish,
                      x_zolytech_platform, media_supported=x_zolytech_media == "1",
                      xhs_topics=x_zolytech_xhs_topics == "1", douyin_topics=x_zolytech_douyin_topics == "1",
                      douyin_landscape_cover=x_zolytech_douyin_landscape_cover == "1",
                      native_schedule=x_zolytech_native_schedule.split(","),
                      manual_schedule=x_zolytech_manual_schedule == "1",
                      bilibili_manual_declaration=x_zolytech_bilibili_manual_declaration == "1",
                      legacy_douyin_schedule=x_zolytech_douyin_schedule == "1",
                      platform_covers=x_zolytech_platform_covers == "1",
                      wechat_cover_target=x_zolytech_wechat_cover_target == "1", xhs_cover_verify=x_zolytech_xhs_cover_verify == "1",
                      saved_cover_verify=x_zolytech_saved_cover_verify == "1",
                      douyin_dual_cover=x_zolytech_douyin_dual_cover == "1",
                      wechat_cover_verify=x_zolytech_wechat_cover_verify == "1")


def start_sync(
    task_id: str, supported_platforms: set[str] | frozenset[str], profile_key: str = "",
    auto_supported: str = "", platform: str = "", *, media_supported: bool = False, xhs_topics: bool = False,
    douyin_topics: bool = False, douyin_landscape_cover: bool = False, native_schedule: tuple[str, ...] | list[str] = (),
    legacy_douyin_schedule: bool = False, platform_covers: bool = False, wechat_cover_target: bool = False,
    xhs_cover_verify: bool = False, saved_cover_verify: bool = False, douyin_dual_cover: bool = False,
    wechat_cover_verify: bool = False, manual_schedule: bool = False, bilibili_manual_declaration: bool = False,
):
    with Session(engine) as db:
        task = db.get(Task, task_id)
        if task is None or task.platform not in supported_platforms or db.get(DeletedBatch, task.batch_id) is not None:
            raise HTTPException(404, "找不到可由扩展同步的任务")
        if platform and task.platform != platform:
            raise HTTPException(409, "同步请求的平台与任务不匹配")
        if task.account_id:
            lock_publish_accounts(db, [task.account_id])
            db.refresh(task)
            account = db.get(PlatformAccount, task.account_id)
            if not account or account.platform != task.platform or profile_key != account_profile_key(task.account_id, task.platform):
                raise HTTPException(409, "请在此任务绑定的账号窗口同步")
            if account_identity_taken(db, account, account.external_id):
                raise HTTPException(409, ACCOUNT_ID_CONFLICT)
        elif profile_key:
            lock_publish_accounts(db, [profile_key])
            account = db.get(PlatformAccount, profile_key)
            if account is None or account.platform != task.platform:
                raise HTTPException(409, "当前是另一个平台的账号窗口，请切换到对应账号再同步")
        if task.status not in {"manual", "failed"}:
            raise HTTPException(409, "此任务已提交或发表")
        previous_sync = db.get(PlatformSync, task.id)
        if task.account_id and task.platform in WORK_LINKS and previous_sync and platform_sync_status(previous_sync)["status"] != QUEUED_SYNC:
            raise HTTPException(409, "重试前请先在工作台核对平台作品状态")
        if task.native_schedule_at:
            if task.publish_mode == "manual" and not manual_schedule:
                raise HTTPException(409, "请重新加载新版同步助手后重试，才能同步预约设置供手动确认。")
            if task.platform not in native_schedule and not (task.platform == "douyin" and legacy_douyin_schedule):
                raise HTTPException(409, "请重新加载新版同步助手后重试，才能提交平台定时预约。")
            if issue := native_schedule_issue(task.platform, datetime.fromisoformat(task.native_schedule_at)):
                raise HTTPException(409, issue)
        if task.bilibili_declaration:
            supported = bilibili_manual_declaration if task.publish_mode == "manual" else manual_schedule
            if not supported:
                raise HTTPException(409, "请重新加载新版同步助手后重试，才能同步 B 站创作声明。")
        if task.publish_mode == "automatic":
            advertised = {"douyin"} if auto_supported == "1" else set(auto_supported.split(","))
            if task.platform not in advertised:
                raise HTTPException(409, "请重新加载卓力格工作台同步助手，启用自动发表。")
            bound_automatic_task(db, task_id, profile_key)
        batch = db.get(Batch, task.batch_id)
        asset = db.get(Asset, batch.asset_id)
        if not video_intact(db, asset):
            raise HTTPException(404, "任务的视频文件丢失或内容已改变")
        media = batch_media_record(db, batch.id)
        if task.tags is not None:
            if task.tags or media.get("cover"):
                media["tags"] = task.tags
            else:
                media.pop("tags", None)
        if task.cover_id:
            if not platform_covers and task.platform == "bilibili":
                raise HTTPException(409, "请重新加载新版同步助手后重试，才能同步此平台的封面比例。")
            if task.cover_target and not wechat_cover_target:
                raise HTTPException(409, "请重新加载新版同步助手后重试，才能同步到视频号对应的封面卡片。")
            if not (custom_cover := task_cover_record(db, task)):
                raise HTTPException(404, "找不到此平台的封面，请重新上传")
            media.update(custom_cover)
        if task.secondary_cover_id:
            dual_cover = {"douyin": douyin_dual_cover, "wechat": wechat_cover_verify}
            if not dual_cover.get(task.platform):
                raise HTTPException(409, "请重新加载新版同步助手后重试，才能同步双封面。")
            secondary = media.get("secondary_cover")
            if not secondary or not (DATA / f'{secondary["id"]}.cover').is_file():
                raise HTTPException(404, "找不到另一张封面")
        if media and not media_supported:
            raise HTTPException(409, "这条任务包含封面或话题，请重新加载新版同步助手后重试。")
        if task.platform == "xiaohongshu" and media.get("tags") and not xhs_topics:
            raise HTTPException(409, "请重新加载新版同步助手后重试，才能核对小红书官网话题。")
        if task.platform == "xiaohongshu" and task.publish_mode == "automatic" and media.get("cover") and not xhs_cover_verify:
            raise HTTPException(409, "请重新加载新版同步助手后重试，才能核验小红书官网封面。")
        if task.platform in {"douyin", "bilibili", "wechat"} and task.publish_mode == "automatic" and media.get("cover") and not saved_cover_verify:
            raise HTTPException(409, "请重新加载新版同步助手后重试，才能核验官网封面。")
        if task.platform == "wechat" and task.publish_mode == "automatic" and media.get("cover") and not wechat_cover_verify:
            raise HTTPException(409, "请重新加载新版同步助手后重试，才能自动发表视频号自定义封面。")
        if task.platform == "douyin" and media.get("tags") and not douyin_topics:
            raise HTTPException(409, "请重新加载新版同步助手后重试，才能核对抖音官网话题。")
        if task.platform == "douyin" and media.get("cover_orientation") == "landscape" and not douyin_landscape_cover:
            raise HTTPException(409, "请重新加载新版同步助手后重试，才能同步抖音横版封面。")
        if media.get("cover") and not (DATA / f'{media["cover"]["id"]}.cover').is_file():
            raise HTTPException(404, "找不到任务的封面图片")
        attempt = claim_platform_sync(db, task_id)
        if attempt is None:
            raise HTTPException(409, "这条任务正在同步或已填好，请检查平台页面")
        return {
            "attempt_id": attempt.attempt_id, "platform": task.platform,
            "title": task.title, "description": task.description,
            "publish_mode": task.publish_mode, "publish_account_id": task.publish_account_id,
            **({"native_schedule_at": task.native_schedule_at} if task.native_schedule_at else {}),
            **({"bilibili_declaration": task.bilibili_declaration} if task.bilibili_declaration else {}),
            "asset": {"id": asset.id, "filename": asset.filename, "size": asset.size},
            **media,
        }


@app.patch("/api/tasks/{task_id}/wechat-sync")
def finish_wechat_sync(task_id: str, body: SyncResult):
    return finish_sync(task_id, body, {"wechat"})


@app.patch("/api/tasks/{task_id}/extension-sync")
def finish_extension_sync(task_id: str, body: SyncResult, x_zolytech_profile: str = Header(default="")):
    return finish_sync(task_id, body, SYNC_PLATFORMS, x_zolytech_profile)


def finish_sync(task_id: str, body: SyncResult, supported_platforms: set[str] | frozenset[str], profile_key: str = ""):
    with Session(engine) as db:
        task = db.get(Task, task_id)
        if not task or task.platform not in supported_platforms or db.get(DeletedBatch, task.batch_id) is not None:
            raise HTTPException(404, "找不到同步任务")
        if task.account_id and body.status in {"submitted", "uncertain"}:
            lock_publish_accounts(db, [task.account_id])
            db.refresh(task)
        phase = ACTIVE_SYNC_STATUSES
        if body.status == "launch_failed" and task.account_id:
            if profile_key != account_profile_key(task.account_id, task.platform):
                raise HTTPException(409, "请在此任务绑定的账号窗口操作")
        if body.status in {"ready", "cover_pending"} and task.publish_mode == "automatic":
            bound_automatic_task(db, task_id, profile_key)
            phase = ACTIVE_SYNC_STATUSES | {"submitting"}
        if body.status == "failed" and task.native_schedule_at and task.publish_mode == "automatic":
            bound_automatic_task(db, task_id, profile_key)
            phase = ACTIVE_SYNC_STATUSES | {"submitting"}
        if body.status in {"submitted", "uncertain"}:
            bound_automatic_task(db, task_id, profile_key)
            if task.platform == "douyin" and (body.status == "submitted") != bool(body.work_id):
                raise HTTPException(422, "已提交状态需要有效的抖音作品编号")
            receipt_id_allowed = body.status == "submitted" or task.platform == "bilibili"
            if body.work_id and (not receipt_id_allowed or not re.fullmatch(WORK_LINKS[task.platform][0], body.work_id)):
                raise HTTPException(422, "提交回执的作品编号格式有误")
            phase = {"submitting", "uncertain", "retry_check", "retry_confirm"} if body.status == "submitted" and task.status == "uncertain" else {"submitting"}
            if body.work_id and db.scalar(select(Task.id).where(
                Task.platform == task.platform, Task.platform_work_id == body.work_id, Task.id != task.id,
            ).limit(1)):
                body = body.model_copy(update={"status": "uncertain", "work_id": None, "message": "平台返回的作品已关联其他任务，请先核对平台作品。"})
        result = db.execute(
            update(PlatformSync)
            .where(
                PlatformSync.task_id == task_id, PlatformSync.attempt_id == body.attempt_id,
                PlatformSync.status.in_(phase),
            )
            .values(status=body.status, message=body.message, updated_at=datetime.now(timezone.utc).isoformat())
        )
        if not result.rowcount:
            raise HTTPException(409, "同步任务已结束或已被替换")
        if body.status in {"submitted", "uncertain"}:
            task.status = body.status
            task.platform_work_id = body.work_id or ""
        db.commit()
    if body.status in {"failed", "uncertain"}:
        logger.info("Sync finished with %s for %s: %s", body.status, task_id, body.message)
    return {"ok": True}


def bound_automatic_task(db: Session, task_id: str, profile_key: str) -> Task:
    task = db.get(Task, task_id)
    if not task or task.platform not in AUTO_PUBLISH_PLATFORMS or task.publish_mode != "automatic" or db.get(DeletedBatch, task.batch_id):
        raise HTTPException(404, "找不到自动发表任务")
    account = db.get(PlatformAccount, task.account_id) if task.account_id else None
    if not account or account.platform != task.platform or not task.publish_account_id or account.external_id != task.publish_account_id:
        raise HTTPException(409, "任务绑定的发布账号已变更")
    if profile_key != account_profile_key(account.id, account.platform):
        raise HTTPException(409, "请在此任务绑定的账号窗口操作")
    return task


@app.post("/api/tasks/{task_id}/extension-sync/dispatch")
def claim_publish_dispatch(task_id: str, body: PublishDispatch, x_zolytech_sync: Literal["1"] = Header(),
                           x_zolytech_profile: str = Header(default="")):
    with Session(engine) as db:
        task = bound_automatic_task(db, task_id, x_zolytech_profile)
        lock_publish_accounts(db, [task.account_id])
        db.refresh(task)
        bound_automatic_task(db, task_id, x_zolytech_profile)
        account = db.get(PlatformAccount, task.account_id)
        if account_identity_taken(db, account, account.external_id):
            raise HTTPException(409, ACCOUNT_ID_CONFLICT)
        if task.status not in {"manual", "failed"} or body.account_id != task.publish_account_id:
            raise HTTPException(409, "发布任务与已登录账号不一致")
        if task.native_schedule_at and (issue := native_schedule_issue(task.platform, datetime.fromisoformat(task.native_schedule_at))):
            raise HTTPException(409, issue)
        sync = db.get(PlatformSync, task_id)
        if not sync or platform_sync_status(sync)["status"] != "syncing":
            raise HTTPException(409, "当前同步已经结束，请先核对官网")
        updated = db.execute(update(PlatformSync).where(
            PlatformSync.task_id == task_id, PlatformSync.attempt_id == body.attempt_id,
            PlatformSync.status == "syncing", PlatformSync.updated_at == sync.updated_at,
        ).values(status="submitting", message="已核对账号和发布表单，正在向平台提交。",
                 updated_at=datetime.now(timezone.utc).isoformat()))
        if not updated.rowcount:
            raise HTTPException(409, "本次提交正在处理或已结束")
        db.commit()
    return {"ok": True}


def readback_context(db: Session, task: Task):
    sync = db.get(PlatformSync, task.id)
    if task.platform not in WORK_LINKS:
        raise HTTPException(409, "此平台暂未接入作品回查")
    retry_states = {"retry_check", "retry_confirm"}
    awaiting_manual = task.status in {"manual", "failed"} and sync and sync.status in ({"ready", "cover_pending", "failed"} | retry_states)
    recover_schedule = bool(awaiting_manual and task.native_schedule_at)
    submitted = task.status in {"submitted", "review", "uncertain"} and sync and sync.status in ({"submitted", "uncertain"} | retry_states)
    if not (awaiting_manual or submitted):
        raise HTTPException(409, "当前任务无需回查")
    account = db.get(PlatformAccount, task.account_id) if task.account_id else None
    if not account or not account.external_id:
        raise HTTPException(409, "请先登记并核对发布账号 ID")
    manual = bool(awaiting_manual or task.publish_mode != "automatic")
    batch = db.get(Batch, task.batch_id) if manual else None
    return dict(platform=task.platform, account_id=task.publish_account_id or account.external_id, work_id=task.platform_work_id,
                title=task.title, description=task.description, tags=task.tags if task.tags is not None else batch_media_record(db, task.batch_id).get("tags", []), submitted_at=sync.updated_at,
                scheduled_at=task.native_schedule_at, manual=manual, recover_schedule=recover_schedule, attempt_id=sync.attempt_id,
                retry_check=sync.status in retry_states or task.status == "uncertain",
                created_at=batch.created_at if batch else sync.updated_at)


def bound_readback_task(db: Session, task_id: str, profile_key: str) -> Task:
    task = db.get(Task, task_id)
    if not task or task.platform not in WORK_LINKS or db.get(DeletedBatch, task.batch_id):
        raise HTTPException(404, "找不到可回查的发表任务")
    if task.publish_mode == "automatic":
        return bound_automatic_task(db, task_id, profile_key)
    account = db.get(PlatformAccount, task.account_id) if task.account_id else None
    if not account or account.platform != task.platform or not account.external_id:
        raise HTTPException(409, "请先登记并核对发布账号 ID")
    if task.publish_account_id and task.publish_account_id != account.external_id:
        raise HTTPException(409, "任务绑定的发布账号已变更")
    if profile_key != account_profile_key(account.id, account.platform):
        raise HTTPException(409, "请在此任务绑定的账号窗口操作")
    return task


def readback_match_priority(context: dict, observed: datetime | None, status: str, platform_created: datetime | None = None) -> int:
    if not observed:
        return 0
    now = datetime.now(timezone.utc)
    earliest = datetime.fromisoformat(context["created_at"]) - timedelta(minutes=1)
    latest = now + timedelta(minutes=5)
    scheduled = datetime.fromisoformat(context["scheduled_at"]) if context["scheduled_at"] else None
    created_matches = platform_created is not None and earliest <= platform_created <= latest
    if status == "submitted":
        if scheduled and abs(observed - scheduled) < timedelta(minutes=1):
            return 3
        return 2 if context["manual"] and created_matches and observed >= platform_created else 0
    if scheduled and abs(observed - scheduled) <= timedelta(minutes=5) and observed <= latest:
        return 3
    if context["manual"]:
        return (2 if created_matches else 1) if earliest <= observed <= latest else 0
    references = [context["submitted_at"], context["scheduled_at"]]
    return 1 if any(value and abs(observed - datetime.fromisoformat(value)) <= timedelta(minutes=5)
                    for value in references) else 0


def get_publish_readback(task_id: str, x_zolytech_sync: Literal["1"] = Header(),
                         x_zolytech_profile: str = Header(default="")):
    with Session(engine) as db:
        recover_expired_syncs(db)
        task = bound_readback_task(db, task_id, x_zolytech_profile)
        return readback_context(db, task)


@app.get("/api/tasks/{task_id}/extension-publish-status")
def get_background_publish_readback(task_id: str, x_zolytech_sync: Literal["1"] = Header(),
                                    x_zolytech_profile: str = Header(default=""),
                                    x_zolytech_maintenance: Literal["1"] = Header()):
    return get_publish_readback(task_id, x_zolytech_sync, x_zolytech_profile)


@app.get("/api/publish/readback-worker")
def stop_legacy_readback_worker(x_zolytech_worker: Literal["1"] = Header()):
    return []


def readback_candidates(db: Session, requested: set[str]):
    cutoff = (datetime.now(timezone.utc) - timedelta(days=7)).isoformat()
    return db.scalars(select(Task).join(PlatformSync, PlatformSync.task_id == Task.id)
        .where(Task.platform.in_(tuple(WORK_LINKS)), Task.account_id.is_not(None),
               Task.status.in_(("manual", "failed", "submitted", "review", "uncertain")),
               PlatformSync.status.in_(("ready", "cover_pending", "submitted", "uncertain", "failed", "retry_check", "retry_confirm")),
               (PlatformSync.updated_at >= cutoff) | (Task.native_schedule_at >= cutoff) | Task.id.in_(requested) | (PlatformSync.status == "retry_check"),
               ~Task.batch_id.in_(select(DeletedBatch.batch_id)))
        .order_by(PlatformSync.updated_at.desc())).all()


def poll_publish_readbacks(request: Request, x_zolytech_worker="1", x_zolytech_profile=""):
    port = 5173 if request.url.port == 5173 else 8000
    with READBACK_LOCK:
        requested = READBACK_REQUESTS.pop((port, x_zolytech_profile), set())
    with Session(engine) as db:
        recover_expired_syncs(db)
        candidates = readback_candidates(db, requested)
        result = []
        for task in candidates:
            if account_profile_key(task.account_id, task.platform) != x_zolytech_profile:
                continue
            try:
                bound_readback_task(db, task.id, x_zolytech_profile)
                context = readback_context(db, task)
            except HTTPException:
                continue
            if (task.id not in requested and task.native_schedule_at and datetime.fromisoformat(task.native_schedule_at) > datetime.now(timezone.utc)
                    and not context["manual"] and task.status != "uncertain"):
                continue
            result.append({"id": task.id, "platform": task.platform, "requested": task.id in requested,
                           "submitted_at": context["submitted_at"]})
        return sorted(result, key=lambda item: not item["requested"])


@app.get("/maintenance-space", response_class=HTMLResponse)
def maintenance_page():
    return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>工作台后台采集</title><body>正在核对平台作品与数据</body></html>'


def publishing_platforms_by_profile(db, now):
    running = db.execute(select(Task.account_id, Task.platform).join(PlatformSync, PlatformSync.task_id == Task.id)
        .where(Task.account_id.is_not(None), PlatformSync.status.in_(("queued", "syncing", "waiting_login", "submitting")),
               PlatformSync.updated_at > (now - timedelta(minutes=8)).isoformat()))
    profiles = {}
    for account_id, platform in running:
        profiles.setdefault(account_profile_key(account_id, platform), set()).add(platform)
    return profiles


def readback_window(task, sync, now):
    updated = datetime.fromisoformat(sync.updated_at)
    planned = datetime.fromisoformat(task.native_schedule_at) if task.native_schedule_at else None
    # The first check after publication time must not inherit a reservation's backoff.
    if task.status in {"submitted", "review", "uncertain"}:
        if planned and now >= planned:
            return "due", planned + timedelta(seconds=15)
        if planned and task.status != "uncertain":
            return "reserved", planned + timedelta(seconds=15)
        if task.status == "uncertain":
            return "receipt", updated + timedelta(seconds=10)
        return "processing", updated + timedelta(seconds=30)
    return "manual", updated + timedelta(seconds=30)


def readback_delay(phase, rounds):
    delays = (20, 45, 120, 600, 3600) if phase in {"receipt", "due"} else (120, 600, 3600)
    return delays[min(rounds, len(delays) - 1)]


def plan_creator_maintenance(port, busy, next_collection, next_check):
    now = datetime.now(timezone.utc)
    tick = monotonic()
    with READBACK_LOCK:
        requests = {profile: ids.copy() for (job_port, profile), ids in READBACK_REQUESTS.items() if job_port == port}
    requested_ids = set().union(*requests.values())
    jobs = {}
    with Session(engine) as db:
        publishing = publishing_platforms_by_profile(db, now)
        profiles = {account_profile_key(account.id, account.platform)
                    for account in db.scalars(select(PlatformAccount).where(PlatformAccount.external_id != ""))}
        due = creator_metrics.collection_profiles_due(db, (now - timedelta(hours=6)).isoformat())
        priorities = {}
        for profile in sorted(profiles - busy):
            requested_collection = profile not in publishing and creator_metrics.collection_requested(port, profile)
            priorities[profile] = 0 if requested_collection else 4
            collect = profile not in publishing and (requested_collection or (
                profile in due and tick >= next_collection.get(profile, 0)))
            jobs[profile] = (collect, [])
        candidates = readback_candidates(db, requested_ids)
        active_keys = set()
        ranked = []
        for task in candidates:
            profile = account_profile_key(task.account_id, task.platform)
            sync = db.get(PlatformSync, task.id)
            phase, earliest = readback_window(task, sync, now)
            recent = now - earliest < timedelta(minutes=15)
            # Avoid a burst of frequent retries for historical records after a restart.
            cadence = phase if recent else "historical"
            key = (task.id, sync.attempt_id, sync.status, task.status, cadence)
            active_keys.add(key)
            requested = task.id in requests.get(profile, ())
            if not requested and (now < earliest or tick < next_check.get(key, (0, 0))[1]):
                continue
            priority = 0 if requested else {"receipt": 1, "due": 1, "processing": 2}.get(cadence, 3)
            ranked.append((priority, task, profile, key))
        for priority, task, profile, key in sorted(ranked, key=lambda item: item[0]):
            entry = jobs.get(profile)
            if not entry or task.platform in publishing.get(profile, ()) or len(entry[1]) >= (1 if entry[0] else 3):
                continue
            try:
                bound_readback_task(db, task.id, profile)
                readback_context(db, task)
            except HTTPException:
                continue
            if entry[0] and priorities[profile] == 0 and priority > 1:
                continue
            entry[1].append(key)
            priorities[profile] = min(priorities[profile], priority)
    for key in next_check.keys() - active_keys:
        del next_check[key]
    with READBACK_LOCK:
        for profile, ids in requests.items():
            pending = READBACK_REQUESTS.get((port, profile))
            if pending is not None:
                pending.difference_update(ids - {key[0] for key in active_keys})
    # The worker takes only two profiles. Historical checks must yield to a user request.
    pending_jobs = [(profile, collect, keys) for profile, (collect, keys) in jobs.items() if collect or keys]
    return sorted(pending_jobs, key=lambda job: priorities[job[0]])


async def run_creator_maintenance(stop: asyncio.Event):
    port = workbench_port()
    running = {}
    next_collection = {}
    next_check = {}

    def run(profile, collect, keys):
        try:
            with Session(engine) as db:
                active = publishing_platforms_by_profile(db, datetime.now(timezone.utc))
            run_ego_maintenance(profile, port, collect, [key[0] for key in keys], allow_reload=profile not in active)
        except Exception as error:
            logger.info("后台作品检查未完成：%s", getattr(error, "detail", str(error)))
            for task_id, attempt_id, *_ in keys:
                try:
                    save_readback_note(task_id, ReadbackNote(attempt_id=attempt_id,
                        message="后台 Space 未能完成核对，请在账号管理检查登录和同步助手。"), "1", profile)
                except HTTPException:
                    pass

    while not stop.is_set():
        for profile, job in list(running.items()):
            if job.done():
                del running[profile]
                try:
                    job.result()
                except Exception:
                    logger.exception("后台作品任务异常")
        try:
            if len(running) < 2:
                jobs = await asyncio.to_thread(plan_creator_maintenance, port, set(running), next_collection, next_check)
                for profile, collect, keys in jobs[:2 - len(running)]:
                    if collect:
                        creator_metrics.take_collection(port, profile)
                        next_collection[profile] = monotonic() + 300
                    with READBACK_LOCK:
                        READBACK_REQUESTS.get((port, profile), set()).difference_update(key[0] for key in keys)
                    for key in keys:
                        rounds = next_check.get(key, (0, 0))[0]
                        next_check[key] = (rounds + 1, monotonic() + readback_delay(key[-1], rounds))
                    running[profile] = asyncio.create_task(asyncio.to_thread(run, profile, collect, keys))
        except Exception:
            logger.exception("无法安排后台作品任务")
        try:
            await asyncio.wait_for(stop.wait(), timeout=5)
        except TimeoutError:
            pass
    if running:
        await asyncio.gather(*running.values(), return_exceptions=True)


@app.post("/api/tasks/{task_id}/check-publish")
def open_publish_check(task_id: str, request: Request):
    with Session(engine) as db:
        recover_expired_syncs(db)
        task = db.get(Task, task_id)
        if not task or not task.account_id:
            raise HTTPException(404, "找不到已绑定账号的发表任务")
        profile = account_profile_key(task.account_id, task.platform)
        bound_readback_task(db, task_id, profile)
        readback_context(db, task)
        with READBACK_LOCK:
            READBACK_REQUESTS.setdefault((workbench_port(), profile), set()).add(task.id)
    return {"ok": True}


@app.post("/api/publish/checks")
def check_publish_tasks(body: PublishCheckRequest):
    checks = {}
    port = workbench_port()
    with Session(engine) as db:
        recover_expired_syncs(db)
        tasks = db.scalars(select(Task).where(Task.id.in_(set(body.task_ids)), Task.account_id.is_not(None))).all()
        for task in tasks:
            profile = account_profile_key(task.account_id, task.platform)
            try:
                bound_readback_task(db, task.id, profile)
                readback_context(db, task)
            except HTTPException:
                continue
            checks.setdefault(profile, set()).add(task.id)
    with READBACK_LOCK:
        for profile, ids in checks.items():
            READBACK_REQUESTS.setdefault((port, profile), set()).update(ids)
    return {"queued": sum(map(len, checks.values()))}


@app.patch("/api/tasks/{task_id}/extension-publish-status")
def save_publish_readback(task_id: str, body: PublishReadback, x_zolytech_sync: Literal["1"] = Header(),
                          x_zolytech_profile: str = Header(default="")):
    with Session(engine) as db:
        task = bound_readback_task(db, task_id, x_zolytech_profile)
        lock_publish_accounts(db, [task.account_id])
        db.refresh(task)
        context = readback_context(db, task)
        if body.attempt_id and body.attempt_id != context["attempt_id"]:
            raise HTTPException(409, "同步任务已更新，请重新核对官网结果")
        pattern, prefix = WORK_LINKS[task.platform]
        if not re.fullmatch(pattern, body.work_id):
            raise HTTPException(422, "平台作品编号格式有误")
        if task.platform_work_id and task.platform_work_id != body.work_id:
            raise HTTPException(409, "作品编号不匹配")
        now = datetime.now(timezone.utc)
        if body.status == "submitted" and (not body.observed_at or body.observed_at > now + timedelta(days=31)):
            raise HTTPException(409, "官网预约时间无效")
        if task.platform == "bilibili" and task.status == "uncertain" and task.publish_mode == "automatic" and task.native_schedule_at:
            planned = datetime.fromisoformat(task.native_schedule_at)
            if body.status == "submitted" and abs(body.observed_at - planned) >= timedelta(minutes=1):
                raise HTTPException(409, "B 站返回的预约时间与任务不一致，请核对原稿件")
            if body.status in {"published", "review"} and (not body.observed_at or body.observed_at < planned - timedelta(minutes=1)):
                raise HTTPException(409, "B 站稿件时间早于原预约时间，请核对原稿件")
        if body.status == "published":
            if (not body.observed_at and context["scheduled_at"]) or (body.observed_at and body.observed_at > now + timedelta(minutes=5)):
                raise HTTPException(409, "官网发表时间未确认")
            if task.native_schedule_at and datetime.fromisoformat(task.native_schedule_at) > now and not (context["manual"] or task.platform_work_id):
                raise HTTPException(409, "尚未到预约时间，请核对平台")
        if task.status == "review" and body.status == "submitted" and body.observed_at <= now:
            raise HTTPException(409, "作品已进入审核，请等待官网更新")
        if not task.platform_work_id:
            rank = readback_match_priority(context, body.observed_at, body.status, body.platform_created_at)
            if not rank:
                raise HTTPException(409, "作品时间不匹配")
            same_copy = Task.title == task.title
            if task.platform == "wechat" and body.matched_by_description and task.description.strip():
                same_copy = same_copy | (Task.description == task.description)
            peers = db.execute(select(Task, PlatformSync).join(PlatformSync, PlatformSync.task_id == Task.id).where(
                Task.id != task.id, Task.platform == task.platform, Task.account_id == task.account_id,
                same_copy, Task.status.in_(["manual", "uncertain", "submitted", "review"]),
                Task.platform_work_id == "", ~Task.batch_id.in_(select(DeletedBatch.batch_id)),
            ))
            for other, _ in peers:
                try:
                    other_context = readback_context(db, other)
                except HTTPException:
                    continue
                if readback_match_priority(other_context, body.observed_at, body.status, body.platform_created_at) >= rank:
                    raise HTTPException(409, "同一账号有多条相近时间的同名任务，请人工核对")
        if body.share_url and (task.platform != "wechat" or not re.fullmatch(
                r"https://(?:weixin[.]qq[.]com/sph|channels[.]weixin[.]qq[.]com/s)/[a-zA-Z0-9_-]+", body.share_url)):
            raise HTTPException(422, "无效的视频号分享链接")
        url = prefix + body.work_id if prefix else body.share_url
        claimed = select(Task.id).where(Task.platform == task.platform, Task.platform_work_id == body.work_id,
                                        Task.id != task.id).exists()
        actual_schedule = task.native_schedule_at
        if body.status == "submitted":
            actual_schedule = body.observed_at.astimezone(timezone.utc).isoformat()
        elif body.status in {"published", "review"} and actual_schedule and body.observed_at and body.observed_at < datetime.fromisoformat(actual_schedule) - timedelta(minutes=1):
            actual_schedule = None
        updated = db.execute(update(Task).where(
            Task.id == task.id, Task.platform_work_id == task.platform_work_id, Task.status == task.status,
            ~claimed,
        ).values(status=body.status, platform_work_id=body.work_id, native_schedule_at=actual_schedule,
                 url=url if body.status == "published" else "").execution_options(synchronize_session=False))
        if not updated.rowcount:
            raise HTTPException(409, "任务已变更或作品已关联其他任务")
        sync = db.get(PlatformSync, task.id)
        if sync.status in {"uncertain", "ready", "cover_pending", "failed", "retry_check", "retry_confirm"}:
            sync.status = "submitted"
        sync.message = {"submitted": "已在平台作品管理核实预约成功，到点由平台发布。", "review": "平台作品管理显示审核中。", "published": "已在平台作品管理核实发布成功。",
                        "failed": "平台作品管理显示该作品未通过。"}[body.status]
        if body.status == "published" and not url:
            sync.message += "未读取到公开链接，可在视频号助手查看。"
        db.commit()
    return {"ok": True}


class ReadbackNote(BaseModel):
    message: str = Field(min_length=1, max_length=240)
    attempt_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    completed: bool = False


@app.patch("/api/tasks/{task_id}/readback-note")
def save_readback_note(task_id: str, body: ReadbackNote, x_zolytech_sync: Literal["1"] = Header(),
                       x_zolytech_profile: str = Header(default="")):
    with Session(engine) as db:
        task = bound_readback_task(db, task_id, x_zolytech_profile)
        lock_publish_accounts(db, [task.account_id])
        db.refresh(task)
        readback_context(db, task)
        sync = db.get(PlatformSync, task.id)
        if body.attempt_id and body.attempt_id != sync.attempt_id:
            raise HTTPException(409, "同步任务已更新")
        if body.completed and body.attempt_id and sync.status == "retry_check":
            sync.status = "retry_confirm"
            sync.message = ("未核实到唯一匹配的作品。请检查原发布页和平台作品管理，确认没有发布或预约后再重试。｜作品回查：" + body.message)[:500]
            db.commit()
            return {"ok": True}
        original = sync.message.split("｜作品回查：", 1)[0]
        message = (original + "｜作品回查：" + body.message)[:500]
        if message != sync.message:
            sync.message = message
            db.commit()
    return {"ok": True}


@app.post("/api/tasks/{task_id}/mark-platform-deleted")
def mark_platform_deleted(task_id: str):
    with Session(engine) as db:
        task = db.get(Task, task_id)
        if not task or db.get(DeletedBatch, task.batch_id):
            raise HTTPException(404, "找不到发布任务")
        lock_publish_accounts(db, [task.account_id] if task.account_id else [])
        db.refresh(task)
        if db.get(DeletedBatch, task.batch_id):
            raise HTTPException(404, "找不到发布任务")
        reservation = task.status == "submitted" and task.native_schedule_at and task.platform_work_id
        if task.status not in {"published", "deleted"} and not reservation:
            raise HTTPException(409, "仅支持标记已发布的作品或已确认的预约")
        if task.status != "deleted":
            mark_work_deleted(db, task, "已确认作品在平台删除。")
            db.commit()
        return batch_record(db, db.get(Batch, task.batch_id))


@app.patch("/api/tasks/{task_id}")
def record_result(task_id: str, body: Result):
    if body.status not in {"manual", "review", "published", "failed", "submitted", "uncertain"}:
        raise HTTPException(400, "无效的发布状态")
    url = body.url.strip()
    if url:
        try:
            parsed = urlsplit(url)
            valid_url = parsed.scheme == "https" and bool(parsed.hostname) and not parsed.username
        except ValueError:
            valid_url = False
        if not valid_url:
            raise HTTPException(400, "请输入有效的 HTTPS 作品链接")
    with Session(engine) as db:
        task = db.get(Task, task_id)
        if task is None or db.get(DeletedBatch, task.batch_id) is not None:
            raise HTTPException(404, "找不到发布任务")
        if task.status == "deleted":
            raise HTTPException(409, "作品已标记为平台删除")
        sync = db.get(PlatformSync, task_id)
        if task.publish_mode == "automatic" and sync and platform_sync_status(sync)["status"] in PENDING_SYNC_STATUSES:
            raise HTTPException(409, "自动发表任务仍在执行，请稍后登记结果")
        task.status = body.status
        task.url = url
        batch = db.get(Batch, task.batch_id)
        db.commit()
        return batch_record(db, batch)


@app.get("/api/tasks/{task_id}/official-editor")
def get_official_editor(task_id: str, x_zolytech_sync: Literal["1"] = Header(), x_zolytech_profile: str = Header(default="")):
    with Session(engine) as db:
        task = db.get(Task, task_id)
        if not task or db.get(DeletedBatch, task.batch_id):
            raise HTTPException(404, "找不到发布任务")
        profile = account_profile_key(task.account_id, task.platform) if task.account_id else ""
        if profile != x_zolytech_profile:
            raise HTTPException(409, "请在这条任务绑定的账号窗口打开发布页")
        sync = db.get(PlatformSync, task_id)
        if task.status != "manual" or not sync or sync.status not in {"ready", "cover_pending"}:
            raise HTTPException(409, "这条任务没有待手动发表的页面")
        tags = task.tags if task.tags is not None else batch_media_record(db, task.batch_id).get("tags", [])
        description = task.description
        if tags and task.platform != "bilibili":
            description = "\n".join(filter(None, (description, " ".join("#" + tag for tag in tags))))
        return {"platform": task.platform, "title": task.title, "description": description, "attempt_id": sync.attempt_id}


@app.post("/api/tasks/{task_id}/open-editor")
def request_official_editor(task_id: str, request: Request):
    port = 5173 if request.url.port == 5173 else 8000
    command_id = uuid4().hex
    with Session(engine) as db:
        task = db.get(Task, task_id)
        account = db.get(PlatformAccount, task.account_id) if task and task.account_id else None
        if not account or account.platform != task.platform:
            raise HTTPException(404, "找不到任务绑定的发布账号")
        profile = account_profile_key(account.id, account.platform)
        get_official_editor(task_id, "1", profile)
        command = {"task_id": task_id, "profile": profile, "port": port,
                   "expires": monotonic() + 25, "result": None}
        EDITOR_COMMANDS[command_id] = command
        try:
            if not sync_worker_online(port, profile):
                open_registered_account(account, port, open_editor=task_id)
        except Exception:
            EDITOR_COMMANDS.pop(command_id, None)
            raise
    try:
        while monotonic() < command["expires"]:
            if command["result"] is not None:
                result = command["result"]
                if not result["ok"]:
                    raise HTTPException(409, result["error"] or "未能打开官方发布页")
                return result
            sleep(0.2)
        raise HTTPException(504, "账号窗口暂未响应，请确认新版同步助手已连接")
    finally:
        EDITOR_COMMANDS.pop(command_id, None)


@app.patch("/api/tasks/{task_id}/copy")
def edit_draft_copy(task_id: str, body: DraftCopyEdit):
    title = body.title.strip()
    description = body.description.strip()
    if not title:
        raise HTTPException(422, "请输入发布标题")
    with Session(engine) as db:
        task = db.get(Task, task_id)
        if not task or db.get(DeletedBatch, task.batch_id):
            raise HTTPException(404, "找不到发布任务")
        if task.account_id:
            lock_publish_accounts(db, [task.account_id])
            db.refresh(task)
            if db.get(DeletedBatch, task.batch_id):
                raise HTTPException(404, "找不到发布任务")
        sync = db.get(PlatformSync, task_id)
        manual_copy = task.publish_mode == "manual" and (not sync or sync.status in {"ready", "cover_pending", "failed", "copy_changed"})
        failed_automatic = task.publish_mode == "automatic" and sync and sync.status in {"ready", "cover_pending", "failed", "copy_changed"}
        if task.status != "manual" or task.platform_work_id or not (manual_copy or failed_automatic):
            raise HTTPException(409, "只能修改未提交且未在同步的发布任务。结果待核实的任务请先检查平台。")
        if (task.title, task.description, task.native_schedule_at) != (
            body.previous.title, body.previous.description, body.previous_scheduled_at
        ):
            raise HTTPException(409, "这条任务已更新，请刷新记录后再修改")
        new_schedule = task.native_schedule_at
        if task.native_schedule_at:
            if body.scheduled_at is None:
                raise HTTPException(422, "请选择新的预约时间")
            if issue := native_schedule_issue(task.platform, body.scheduled_at, before_upload=True):
                raise HTTPException(422, issue)
            new_schedule = body.scheduled_at.astimezone(timezone.utc).isoformat()
        elif body.scheduled_at is not None:
            raise HTTPException(422, "这条任务没有平台预约时间")
        batch = db.get(Batch, task.batch_id)
        if (title, description, new_schedule) == (task.title, task.description, task.native_schedule_at):
            return batch_record(db, batch)
        editable = update(Task).where(
            Task.id == task_id, Task.status == "manual", Task.title == body.previous.title,
            Task.description == body.previous.description,
            Task.native_schedule_at == body.previous_scheduled_at, Task.platform_work_id == "",
            ~Task.batch_id.in_(select(DeletedBatch.batch_id)),
        )
        if sync:
            updated = db.execute(update(PlatformSync).where(
                PlatformSync.task_id == task_id, PlatformSync.attempt_id == sync.attempt_id,
                PlatformSync.status == sync.status, PlatformSync.updated_at == sync.updated_at,
            ).values(
                status="copy_changed", message="任务已修改，请重新同步预约时间。" if new_schedule
                else "文案已修改，请重新同步到平台发布页。",
                updated_at=datetime.now(timezone.utc).isoformat(),
            ))
            if not updated.rowcount:
                raise HTTPException(409, "任务状态已变化，请刷新记录后再修改")
        else:
            editable = editable.where(~select(PlatformSync.task_id).where(PlatformSync.task_id == task_id).exists())
        updated = db.execute(editable.values(title=title, description=description, native_schedule_at=new_schedule))
        if not updated.rowcount:
            raise HTTPException(409, "任务状态已变化，请刷新记录后再修改")
        db.commit()
        return batch_record(db, batch)


dist = Path(__file__).resolve().parents[2] / "frontend" / "dist"
if dist.is_dir():
    app.mount("/", StaticFiles(directory=dist, html=True), name="workbench")
