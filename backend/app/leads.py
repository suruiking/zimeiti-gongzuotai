import re
import unicodedata
from datetime import datetime, timezone
from hashlib import sha256
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator, model_validator
from sqlalchemy import String, UniqueConstraint, delete, inspect, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Mapped, Session, mapped_column

from .services import Base, engine

router = APIRouter(prefix="/api/leads", tags=["询盘线索"])
Source = Literal["own", "competitor", "other"]
Status = Literal["pending", "contacted", "closed"]
LeadPlatform = Literal["douyin", "wechat"]


class Lead(Base):
    __tablename__ = "inquiry_leads"
    __table_args__ = (UniqueConstraint("video_id", "comment_id"),)

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    video_id: Mapped[str]
    platform: Mapped[str] = mapped_column(String(12), default="douyin", server_default="douyin")
    video_url: Mapped[str]
    video_title: Mapped[str]
    publisher: Mapped[str]
    source: Mapped[str]
    equipment: Mapped[str]
    commenter: Mapped[str]
    commenter_profile_url: Mapped[str | None] = mapped_column(String(2000))
    commenter_avatar_url: Mapped[str | None] = mapped_column(String(2000))
    comment: Mapped[str]
    comment_time: Mapped[str]
    comment_id: Mapped[str | None]
    fingerprint: Mapped[str] = mapped_column(String(64), unique=True)
    reason: Mapped[str]
    status: Mapped[str]
    follow_up: Mapped[str]
    created_at: Mapped[str]
    updated_at: Mapped[str]

    @property
    def work_id(self) -> str | None:
        return self.video_id.removeprefix("wechat:") if self.platform == "wechat" else None


def initialize_lead_columns() -> None:
    with engine.begin() as connection:
        columns = {column["name"] for column in inspect(connection).get_columns(Lead.__tablename__)}
        if "commenter_profile_url" not in columns:
            connection.exec_driver_sql("ALTER TABLE inquiry_leads ADD COLUMN commenter_profile_url VARCHAR(2000)")
        if "commenter_avatar_url" not in columns:
            connection.exec_driver_sql("ALTER TABLE inquiry_leads ADD COLUMN commenter_avatar_url VARCHAR(2000)")
        if "platform" not in columns:
            connection.exec_driver_sql("ALTER TABLE inquiry_leads ADD COLUMN platform VARCHAR(12) NOT NULL DEFAULT 'douyin'")


def douyin_profile_url(value: str | None) -> str | None:
    if not value:
        return None
    try:
        url = urlsplit(value)
        match = re.fullmatch(r"/user/([A-Za-z0-9_-]{1,512})/?", url.path)
        if url.scheme == "https" and url.netloc.lower() in {"www.douyin.com", "douyin.com"} and match and match[1] != "self":
            return f"https://www.douyin.com/user/{match[1]}"
    except ValueError:
        pass
    return None


def safe_avatar_url(value: object) -> str | None:
    if not isinstance(value, str) or len(value) > 2000:
        return None
    try:
        url = urlsplit(value)
        return value if url.scheme == "https" and url.hostname and url.username is None and url.password is None else None
    except ValueError:
        return None


def wechat_video_url(value: str | None) -> str | None:
    if not value:
        return None
    try:
        url = urlsplit(value)
        match = re.fullmatch(r"/sph/([A-Za-z0-9_-]{1,256})/?", url.path)
        if url.scheme == "https" and url.netloc.lower() == "weixin.qq.com" and match:
            return f"https://weixin.qq.com/sph/{match[1]}"
    except ValueError:
        pass
    return None


class LeadInput(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    platform: LeadPlatform = "douyin"
    work_id: str | None = Field(default=None, pattern=r"^(?:export/)?[A-Za-z0-9_-]{1,512}$")
    video_url: str = Field(default="", max_length=2000)
    video_title: str = Field(default="", max_length=300)
    publisher: str = Field(default="", max_length=100)
    source: Source
    equipment: str = Field(min_length=1, max_length=100)
    commenter: str = Field(min_length=1, max_length=100)
    commenter_profile_url: str | None = Field(default=None, max_length=2000)
    commenter_avatar_url: str | None = None
    comment: str = Field(min_length=1, max_length=2000)
    comment_time: str = Field(default="", max_length=100)
    comment_id: str | None = Field(default=None, min_length=1, max_length=120)
    reason: str = Field(default="", max_length=1000)

    @field_validator("video_url")
    @classmethod
    def normalize_video_url(cls, value: str, info: ValidationInfo) -> str:
        if not value:
            return ""
        if info.data.get("platform") == "wechat":
            share_url = wechat_video_url(value)
            if share_url:
                return share_url
            raise ValueError("请输入从微信视频号「分享 → 复制链接」取得的作品链接")
        try:
            url = urlsplit(value)
            match = re.fullmatch(r"/video/([0-9]{10,24})/?", url.path)
            if url.scheme == "https" and url.netloc.lower() in {"www.douyin.com", "douyin.com"} and match:
                return f"https://www.douyin.com/video/{match[1]}"
        except ValueError:
            pass
        raise ValueError("请输入抖音视频的完整作品链接，短链接请先在浏览器打开")

    @field_validator("commenter_avatar_url", mode="before")
    @classmethod
    def normalize_avatar(cls, value):
        return safe_avatar_url(value)

    @field_validator("commenter_profile_url")
    @classmethod
    def normalize_commenter_profile(cls, value: str | None) -> str | None:
        if not value:
            return None
        profile = douyin_profile_url(value)
        if not profile:
            raise ValueError("请输入有效的抖音用户主页链接")
        return profile

    @model_validator(mode="after")
    def validate_work(self):
        if self.platform == "wechat":
            if not self.work_id or self.commenter_profile_url:
                raise ValueError("微信视频号线索需要有效的作品标识")
        elif not self.video_url or self.work_id is not None:
            raise ValueError("请输入抖音视频的完整作品链接")
        return self

    def stored_video_id(self) -> str:
        if self.platform == "wechat":
            return f"wechat:{self.work_id}"
        return self.video_url.rsplit("/", 1)[-1]


class LeadImport(BaseModel):
    leads: list[LeadInput] = Field(min_length=1, max_length=200)


class FollowUp(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    source: Source | None = None
    status: Status
    follow_up: str = Field(max_length=3000)


class LeadRecord(LeadInput):
    model_config = ConfigDict(from_attributes=True)

    id: str
    status: Status
    follow_up: str
    created_at: str
    updated_at: str


def comment_fingerprint(video_id: str, commenter: str, comment: str) -> str:
    def normalize(value: str) -> str:
        return " ".join(unicodedata.normalize("NFC", value).split())

    account = normalize(commenter).lstrip("@＠").strip().casefold()
    return sha256(f"{video_id}\0{account}\0{normalize(comment)}".encode()).hexdigest()


def fill_saved_avatar(db: Session, item: LeadInput, fingerprint: str) -> int:
    if not item.commenter_avatar_url:
        return 0
    identities = []
    if item.comment_id:
        identities.append(Lead.comment_id == item.comment_id)
    if item.commenter_profile_url:
        identities.append((Lead.fingerprint == fingerprint) & (Lead.commenter_profile_url == item.commenter_profile_url)
                          & Lead.comment_id.is_(None))
    if not identities:
        return 0
    result = db.execute(update(Lead).where(
        Lead.platform == item.platform, Lead.video_id == item.stored_video_id(), or_(*identities),
        Lead.commenter_avatar_url.is_(None),
    ).values(commenter_avatar_url=item.commenter_avatar_url))
    return result.rowcount


@router.get("", response_model=list[LeadRecord])
def list_leads():
    with Session(engine) as db:
        return db.scalars(select(Lead).order_by(Lead.created_at.desc(), Lead.id)).all()


@router.post("/import")
def import_leads(body: LeadImport):
    added = 0
    updated_links = 0
    updated_avatars = 0
    now = datetime.now(timezone.utc).isoformat()
    with Session(engine) as db:
        if engine.dialect.name == "sqlite":
            # Keep the first savepoint inside the batch transaction in SQLite's legacy transaction mode.
            db.connection().exec_driver_sql("BEGIN")
        for item in body.leads:
            video_id = item.stored_video_id()
            fingerprint = comment_fingerprint(video_id, item.commenter, item.comment)
            lead = Lead(
                **item.model_dump(exclude={"work_id"}), id=uuid4().hex, video_id=video_id, fingerprint=fingerprint,
                status="pending", follow_up="", created_at=now, updated_at=now,
            )
            try:
                with db.begin_nested():
                    db.add(lead)
                    db.flush()
            except IntegrityError:
                same_comment = Lead.fingerprint == fingerprint
                if item.comment_id:
                    same_comment = or_(
                        same_comment, (Lead.video_id == video_id) & (Lead.comment_id == item.comment_id)
                    )
                if db.scalar(select(Lead.id).where(same_comment)) is None:
                    raise
                updated_avatars += fill_saved_avatar(db, item, fingerprint)
                if item.platform == "wechat" and item.video_url:
                    result = db.execute(update(Lead).where(
                        Lead.fingerprint == fingerprint, Lead.platform == "wechat", Lead.video_url == "",
                    ).values(video_url=item.video_url))
                    updated_links += result.rowcount
            else:
                added += 1
        db.commit()
    return {"added": added, "duplicates": len(body.leads) - added - updated_links,
            "updated_links": updated_links, "updated_avatars": updated_avatars}


@router.patch("/{lead_id}", response_model=LeadRecord)
def update_lead(lead_id: str, body: FollowUp):
    with Session(engine) as db:
        lead = db.get(Lead, lead_id)
        if lead is None:
            raise HTTPException(404, "找不到这条询盘线索")
        if body.source is not None:
            lead.source = body.source
        lead.status = body.status
        lead.follow_up = body.follow_up
        lead.updated_at = datetime.now(timezone.utc).isoformat()
        db.commit()
        return LeadRecord.model_validate(lead)


@router.delete("/{lead_id}")
def delete_lead(lead_id: str):
    with Session(engine) as db:
        deleted = db.execute(delete(Lead).where(Lead.id == lead_id))
        if not deleted.rowcount:
            raise HTTPException(404, "找不到这条询盘线索")
        db.commit()
    return {"ok": True}
