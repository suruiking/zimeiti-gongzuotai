from typing import Literal
from uuid import uuid4
from urllib.parse import urlsplit

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import delete, func, select, inspect, text, update
from sqlalchemy.orm import Mapped, Session, mapped_column

from .ego_accounts import open_ego_account
from .leads import Lead, douyin_profile_url
from .services import (PENDING_SYNC_STATUSES, PLATFORMS, Base, DeletedBatch, PlatformSync,
                       Task, engine, platform_sync_status)

router = APIRouter(prefix="/api/accounts")
ACCOUNT_ID_CONFLICT = "同一平台账号 ID 已登记在另一条账号记录中，请在账号管理检查重复账号。"


class PlatformAccount(Base):
    __tablename__ = "platform_accounts"
    id: Mapped[str] = mapped_column(primary_key=True)
    platform: Mapped[str]
    label: Mapped[str]
    external_id: Mapped[str] = mapped_column(default="")
    id_source: Mapped[str] = mapped_column(default="")
    nickname: Mapped[str] = mapped_column(default="")
    avatar_url: Mapped[str] = mapped_column(default="")


class NewAccount(BaseModel):
    platform: str
    label: str = Field(min_length=1, max_length=40)


class AccountIdentity(BaseModel):
    external_id: str = Field(pattern=r"^[A-Za-z0-9_.@-]{1,64}$")
    source: Literal["observed", "manual"]
    nickname: str | None = Field(default=None, max_length=200)
    avatar_url: str | None = Field(default=None, max_length=2048)

    @field_validator("avatar_url")
    @classmethod
    def safe_avatar(cls, value):
        if not value:
            return value
        parts = urlsplit(value)
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
            raise ValueError("头像需要有效的 HTTPS 图片地址")
        return value


def initialize_accounts():
    with engine.begin() as connection:
        columns = {column["name"] for column in inspect(connection).get_columns("platform_accounts")}
        for name in ("nickname", "avatar_url"):
            if name not in columns:
                connection.execute(text(f"ALTER TABLE platform_accounts ADD COLUMN {name} VARCHAR NOT NULL DEFAULT ''"))
    with Session(engine) as db:
        for platform in PLATFORMS:
            key = f"default-{platform}"
            if db.get(PlatformAccount, key) is None:
                db.add(PlatformAccount(id=key, platform=platform, label="默认账号"))
        db.commit()


def duplicate_account_identities(db: Session):
    return set(db.execute(select(PlatformAccount.platform, PlatformAccount.external_id)
                          .where(PlatformAccount.external_id != "")
                          .group_by(PlatformAccount.platform, PlatformAccount.external_id)
                          .having(func.count() > 1)).tuples())


def account_identity_taken(db: Session, account: PlatformAccount, external_id: str):
    return bool(external_id and db.scalar(select(PlatformAccount.id).where(
        PlatformAccount.platform == account.platform, PlatformAccount.external_id == external_id,
        PlatformAccount.id != account.id).limit(1)))


def account_info(account: PlatformAccount, identity_conflict: bool = False) -> dict:
    return {
        "id": account.id, "platform": account.platform, "label": account.label,
        "external_id": account.external_id, "id_source": account.id_source,
        "nickname": account.nickname, "avatar_url": account.avatar_url,
        "identity_conflict": identity_conflict,
    }


@router.get("")
def list_accounts():
    with Session(engine) as db:
        conflicts = duplicate_account_identities(db)
        return [account_info(account, (account.platform, account.external_id) in conflicts)
                for account in db.scalars(select(PlatformAccount))]


@router.post("", status_code=201)
def add_account(body: NewAccount):
    label = body.label.strip()
    if body.platform not in PLATFORMS or not label:
        raise HTTPException(400, "请选择平台并填写账号备注")
    with Session(engine) as db:
        account = PlatformAccount(id=uuid4().hex, platform=body.platform, label=label)
        db.add(account)
        db.commit()
        return account_info(account)


def lock_publish_accounts(db: Session, account_ids: list[str]):
    if account_ids:
        # Take the write lock before checking account availability and task state.
        db.execute(update(PlatformAccount).where(PlatformAccount.id.in_(account_ids))
                   .values(id=PlatformAccount.id))


@router.delete("/{account_id}")
def remove_account(account_id: str, x_zolytech_account: Literal["1"] = Header()):
    from .creator_metrics import CreatorRefresh
    from .customer_auto import AutoReception
    from .customer_service import SupportGreeting, SupportProfile
    from .followers import FollowerRefresh

    with Session(engine) as db:
        lock_publish_accounts(db, [account_id])
        account = db.get(PlatformAccount, account_id)
        if account is None:
            return {"ok": True}
        if not account_profile_key(account.id, account.platform):
            raise HTTPException(409, "平台默认账号是固定入口，无法删除。")
        syncs = db.scalars(select(PlatformSync).join(Task).outerjoin(DeletedBatch, DeletedBatch.batch_id == Task.batch_id)
                           .where(Task.account_id == account_id, DeletedBatch.batch_id.is_(None),
                                  PlatformSync.status.in_(PENDING_SYNC_STATUSES)))
        if any(platform_sync_status(sync)["status"] in PENDING_SYNC_STATUSES for sync in syncs):
            raise HTTPException(409, "此账号还有同步或定时任务，请在发布工作台处理后再删除。")
        for model in (SupportGreeting, AutoReception, SupportProfile, CreatorRefresh, FollowerRefresh):
            db.execute(delete(model).where(model.account_id == account_id))
        db.delete(account)
        db.commit()
    return {"ok": True}


@router.patch("/{account_id}/identity")
def set_account_identity(account_id: str, body: AccountIdentity):
    with Session(engine) as db:
        lock_publish_accounts(db, [account_id])
        account = db.get(PlatformAccount, account_id)
        if account is None:
            raise HTTPException(404, "找不到这个账号")
        if body.source == "observed" and account.external_id not in {"", body.external_id}:
            raise HTTPException(409, "当前登录的账号 ID 与登记的 ID 不一致")
        if account_identity_taken(db, account, body.external_id):
            raise HTTPException(409, ACCOUNT_ID_CONFLICT)
        if account.external_id != body.external_id:
            account.nickname = ""
            account.avatar_url = ""
        if body.source == "observed":
            if body.nickname and body.nickname.strip():
                account.nickname = body.nickname.strip()
            if body.avatar_url:
                account.avatar_url = body.avatar_url
        account.external_id = body.external_id
        account.id_source = body.source
        db.commit()
        return account_info(account)


def save_inbox_account_profile(profile: dict):
    body = AccountIdentity(**profile, source="observed")
    with Session(engine) as db:
        matches = list(db.scalars(select(PlatformAccount).where(
            PlatformAccount.platform == "douyin", PlatformAccount.external_id == body.external_id)))
        if len(matches) != 1:
            return
        account = matches[0]
        if body.nickname:
            account.nickname = body.nickname.strip()
        if body.avatar_url:
            account.avatar_url = body.avatar_url
        account.id_source = "observed"
        db.commit()


@router.post("/{account_id}/open")
def open_account_window(
    account_id: str, request: Request, x_zolytech_account: Literal["1"] = Header(), lead_id: str | None = None,
):
    with Session(engine) as db:
        account = db.get(PlatformAccount, account_id)
        if account is None:
            raise HTTPException(404, "找不到这个账号")
        contact_url = ""
        if lead_id is not None:
            lead = db.get(Lead, lead_id)
            if lead is None:
                raise HTTPException(404, "找不到这条询盘")
            if account.platform != "douyin" or lead.platform != "douyin":
                raise HTTPException(422, "请选择抖音账号联系这条询盘")
            contact_url = douyin_profile_url(lead.commenter_profile_url)
            if not contact_url:
                raise HTTPException(422, "这条询盘缺少可用的留言人主页，请到原作品查看")
        foreground = open_registered_account(account, 5173 if request.url.port == 5173 else 8000, contact_url)
    return {"ok": True, "foreground": foreground}


def account_profile_key(account_id: str, platform: str) -> str:
    return "" if account_id == f"default-{platform}" else account_id


def open_registered_account(account: PlatformAccount, port: int, contact_url: str = "", sync_batch: str = "",
                            open_editor: str = ""):
    profile_key = account_profile_key(account.id, account.platform)
    destination = f"http://127.0.0.1:{port}/#accounts"
    background = bool(sync_batch or open_editor)
    studio = PLATFORMS[account.platform][1] if not (background or contact_url) else ""
    return open_ego_account(profile_key, port, destination, studio, contact_url, background)
