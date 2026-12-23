import json
from datetime import datetime, timezone
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import ForeignKey, JSON, String, delete, inspect, select, text
from sqlalchemy.orm import Mapped, Session, mapped_column

from .leads import Lead, douyin_profile_url, safe_avatar_url
from .services import Base, engine

router = APIRouter(prefix="/api/customers", tags=["线索中心"])
ChatPlatform = Literal["douyin", "xiaohongshu"]


class Customer(Base):
    __tablename__ = "customers"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    name: Mapped[str]
    contact: Mapped[str]
    equipment: Mapped[str]
    intent: Mapped[str]
    stage: Mapped[str]
    next_followup_at: Mapped[str | None]
    notes: Mapped[str]
    updated_at: Mapped[str]
    profile: Mapped[dict] = mapped_column(JSON, default=dict, server_default="{}")


class CustomerSource(Base):
    __tablename__ = "customer_sources"

    kind: Mapped[str] = mapped_column(primary_key=True)
    reference: Mapped[str] = mapped_column(primary_key=True)
    customer_id: Mapped[str] = mapped_column(ForeignKey("customers.id"), index=True)
    data: Mapped[dict] = mapped_column(JSON)


class VerifiedInquiryChat(Base):
    __tablename__ = "verified_inquiry_chats"

    account: Mapped[str] = mapped_column(primary_key=True)
    conversation_id: Mapped[str] = mapped_column(primary_key=True)
    profile_url: Mapped[str] = mapped_column(index=True)
    name: Mapped[str]


class ConversationCustomerInfo(Base):
    __tablename__ = "conversation_customer_info"

    reference: Mapped[str] = mapped_column(primary_key=True)
    owner: Mapped[str]
    notes: Mapped[str]


def initialize_customer_columns() -> None:
    with engine.begin() as connection:
        if "profile" not in {column["name"] for column in inspect(connection).get_columns("customers")}:
            connection.exec_driver_sql("ALTER TABLE customers ADD COLUMN profile JSON NOT NULL DEFAULT '{}'")


class InquirySource(BaseModel):
    kind: Literal["inquiry"]
    lead_id: str = Field(pattern=r"^[0-9a-f]{32}$")


class ChatSource(BaseModel):
    kind: Literal["chat"]
    platform: ChatPlatform
    account: str = Field(min_length=1, max_length=128)
    conversation_id: str = Field(min_length=1, max_length=256)
    name: str = Field(min_length=1, max_length=200)
    avatar: str = ""

    @field_validator("avatar", mode="before")
    @classmethod
    def normalize_avatar(cls, value):
        return safe_avatar_url(value) or ""


class CustomerProfile(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    phone: str = Field(default="", max_length=80)
    wechat: str = Field(default="", max_length=100)
    email: str = Field(default="", max_length=254)
    company: str = Field(default="", max_length=200)
    country: str = Field(default="", max_length=100)
    website: str = Field(default="", max_length=500)
    source_platform: Literal["", "manual", "douyin", "xiaohongshu", "wechat", "other"] = ""
    source_account: str = Field(default="", max_length=128)
    owner: str = Field(default="", max_length=100)
    source_note: str = Field(default="", max_length=300)
    tags: str = Field(default="", max_length=300)
    ad_account: str = Field(default="", max_length=160)
    ad_lead_id: str = Field(default="", max_length=160)


class ConversationDetails(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, from_attributes=True)

    owner: str = Field(default="", max_length=100)
    notes: str = Field(default="", max_length=3000)


class SaveConversationDetails(ConversationDetails):
    source: ChatSource


class CustomerDetails(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid", from_attributes=True)

    name: str = Field(min_length=1, max_length=200)
    contact: str = Field(default="", max_length=200)
    equipment: str = Field(default="", max_length=200)
    intent: Literal["unrated", "low", "medium", "high"] = "unrated"
    stage: Literal["new", "contacted", "quoted", "trial", "won", "closed"] = "new"
    next_followup_at: AwareDatetime | None = None
    notes: str = Field(default="", max_length=3000)
    profile: CustomerProfile = Field(default_factory=CustomerProfile)


class CustomerRecord(CustomerDetails):
    id: str
    updated_at: str
    sources: list[dict]
    avatar: str = ""


class LinkRequest(BaseModel):
    source: InquirySource | ChatSource = Field(discriminator="kind")
    customer_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    name: str | None = Field(default=None, max_length=200)
    details: CustomerDetails | None = None


def chat_reference(source: ChatSource) -> str:
    return json.dumps([source.platform, source.account, source.conversation_id], ensure_ascii=False)


def remember_chat_avatars(platform: ChatPlatform, account: str, avatars: dict[str, str]) -> None:
    references = {json.dumps([platform, account, identifier], ensure_ascii=False): avatar
                  for identifier, value in avatars.items() if (avatar := safe_avatar_url(value))}
    if not references:
        return
    with Session(engine) as db:
        db.execute(text("BEGIN IMMEDIATE"))
        for origin in db.scalars(select(CustomerSource).where(
            CustomerSource.kind == "chat", CustomerSource.reference.in_(references)
        )):
            avatar = references[origin.reference]
            if origin.data.get("avatar") != avatar:
                origin.data = {**origin.data, "avatar": avatar}
        db.commit()


def remember_verified_chat(lead_id: str, account: str, conversation_id: str, name: str, avatar: str = "") -> None:
    chat = ChatSource(kind="chat", platform="douyin", account=account, conversation_id=conversation_id, name=name, avatar=avatar)
    with Session(engine) as db:
        db.execute(text("BEGIN IMMEDIATE"))
        lead = db.get(Lead, lead_id)
        profile_url = douyin_profile_url(lead.commenter_profile_url) if lead and lead.platform == "douyin" else None
        if not profile_url:
            return
        previous = db.get(VerifiedInquiryChat, (chat.account, chat.conversation_id))
        if previous and previous.profile_url != profile_url:
            raise ValueError("会话的留言人身份发生变化")
        if previous:
            previous.name = chat.name
        else:
            db.add(VerifiedInquiryChat(account=chat.account, conversation_id=chat.conversation_id, profile_url=profile_url, name=chat.name))
        db.flush()
        sources = resolve_sources(db, chat)
        linked = {origin.customer_id for key in sources if (origin := db.get(CustomerSource, key))}
        if len(linked) == 1:
            attach_sources(db, db.get(Customer, next(iter(linked))), sources, datetime.now(timezone.utc).isoformat())
        db.commit()


def resolve_sources(db: Session, source: InquirySource | ChatSource) -> dict[tuple[str, str], dict]:
    sources: dict[tuple[str, str], dict] = {}
    profile_url = None
    if isinstance(source, InquirySource):
        lead = db.get(Lead, source.lead_id)
        if lead is None:
            raise HTTPException(404, "找不到这条询盘")
        profile_url = douyin_profile_url(lead.commenter_profile_url) if lead.platform == "douyin" else None
        inquiries = [lead] if not profile_url else db.scalars(
            select(Lead).where(Lead.platform == "douyin", Lead.commenter_profile_url == profile_url)
        ).all()
    else:
        sources[("chat", chat_reference(source))] = source.model_dump()
        verified = db.get(VerifiedInquiryChat, (source.account, source.conversation_id)) if source.platform == "douyin" else None
        profile_url = verified.profile_url if verified else None
        inquiries = db.scalars(select(Lead).where(
            Lead.platform == "douyin", Lead.commenter_profile_url == profile_url
        )).all() if profile_url else []
    for lead in inquiries:
        sources[("inquiry", lead.id)] = {
            "kind": "inquiry", "lead_id": lead.id, "platform": lead.platform, "name": lead.commenter,
            "commenter": lead.commenter, "comment": lead.comment, "video_url": lead.video_url,
            "commenter_profile_url": lead.commenter_profile_url, "equipment": lead.equipment, "comment_time": lead.comment_time,
            "avatar": lead.commenter_avatar_url,
        }
    if profile_url:
        for verified in db.scalars(select(VerifiedInquiryChat).where(VerifiedInquiryChat.profile_url == profile_url)):
            chat = ChatSource(kind="chat", platform="douyin", account=verified.account,
                              conversation_id=verified.conversation_id, name=verified.name)
            sources.setdefault(("chat", chat_reference(chat)), chat.model_dump())
    return sources


def linked_customer_id(db: Session, sources: dict[tuple[str, str], dict]) -> str | None:
    linked = {origin.customer_id for key in sources if (origin := db.get(CustomerSource, key))}
    if len(linked) > 1:
        raise HTTPException(409, "这些来源已经关联到不同的档案，请在线索中心核对")
    return next(iter(linked), None)


def customer_sources(db: Session, customer_id: str) -> list[dict]:
    return list(db.scalars(select(CustomerSource.data).where(CustomerSource.customer_id == customer_id)
                           .order_by(CustomerSource.kind, CustomerSource.reference)))


def as_record(db: Session, customer: Customer) -> dict:
    sources = customer_sources(db, customer.id)
    return {**CustomerDetails.model_validate(customer).model_dump(), "id": customer.id,
            "updated_at": customer.updated_at, "sources": sources,
            "avatar": next((avatar for source in sources if (avatar := safe_avatar_url(source.get("avatar")))), "")}


def attach_sources(db: Session, customer: Customer, sources: dict[tuple[str, str], dict], now: str) -> None:
    for (kind, reference), source in sources.items():
        origin = db.get(CustomerSource, (kind, reference))
        if origin is None:
            db.add(CustomerSource(kind=kind, reference=reference, data=source, customer_id=customer.id))
            customer.updated_at = now
        elif source.get("avatar") and source["avatar"] != origin.data.get("avatar"):
            origin.data = {**origin.data, "avatar": source["avatar"]}


@router.get("", response_model=list[CustomerRecord])
def list_customers():
    with Session(engine) as db:
        return [as_record(db, customer) for customer in db.scalars(select(Customer).order_by(Customer.updated_at.desc(), Customer.id))]


@router.post("/resolve", response_model=CustomerRecord | None)
def resolve_customer(body: LinkRequest):
    with Session(engine) as db:
        identifier = linked_customer_id(db, resolve_sources(db, body.source))
        return as_record(db, db.get(Customer, identifier)) if identifier else None


@router.post("", response_model=CustomerRecord, status_code=201)
def create_customer(body: CustomerDetails):
    values = body.model_dump(mode="json")
    values["profile"]["source_platform"] = body.profile.source_platform or "manual"
    customer = Customer(id=uuid4().hex, **values, updated_at=datetime.now(timezone.utc).isoformat())
    with Session(engine) as db:
        db.add(customer)
        db.commit()
        return as_record(db, customer)


@router.post("/conversation-info", response_model=ConversationDetails)
def get_conversation_info(source: ChatSource):
    with Session(engine) as db:
        return db.get(ConversationCustomerInfo, chat_reference(source)) or ConversationDetails()


@router.put("/conversation-info", response_model=ConversationDetails)
def save_conversation_info(body: SaveConversationDetails):
    with Session(engine) as db:
        db.execute(text("BEGIN IMMEDIATE"))
        info = db.merge(ConversationCustomerInfo(reference=chat_reference(body.source), owner=body.owner, notes=body.notes))
        db.commit()
        return ConversationDetails.model_validate(info)


@router.post("/link", response_model=CustomerRecord)
def link_customer(body: LinkRequest):
    with Session(engine) as db:
        db.execute(text("BEGIN IMMEDIATE"))
        sources = resolve_sources(db, body.source)
        identifier = linked_customer_id(db, sources)
        if identifier and body.customer_id and identifier != body.customer_id:
            raise HTTPException(409, "这个来源已有客户档案")
        target = identifier or body.customer_id
        customer = db.get(Customer, target) if target else None
        if target and customer is None:
            raise HTTPException(404, "找不到选中的客户档案")
        now = datetime.now(timezone.utc).isoformat()
        if customer is None:
            default = sources[("inquiry", body.source.lead_id)] if isinstance(body.source, InquirySource) else body.source.model_dump()
            details = body.details or CustomerDetails(name=body.name.strip() if body.name and body.name.strip() else default["name"],
                equipment=next((item["equipment"] for item in sources.values() if item.get("equipment")), ""))
            values = details.model_dump(mode="json")
            if not values["equipment"]:
                values["equipment"] = next((item["equipment"] for item in sources.values() if item.get("equipment")), "")
            values["profile"]["source_platform"] = default["platform"]
            if isinstance(body.source, ChatSource):
                values["profile"]["source_account"] = body.source.account
            customer = Customer(id=uuid4().hex, **values, updated_at=now)
            db.add(customer)
        attach_sources(db, customer, sources, now)
        db.commit()
        return as_record(db, customer)


@router.patch("/{customer_id}", response_model=CustomerRecord)
def update_customer(customer_id: str, body: CustomerDetails):
    with Session(engine) as db:
        customer = db.get(Customer, customer_id)
        if customer is None:
            raise HTTPException(404, "找不到客户档案")
        values = body.model_dump(mode="json", exclude_unset=True)
        if "profile" in values:
            values["profile"] = {**customer.profile, **values["profile"]}
        for key, value in values.items():
            setattr(customer, key, value)
        customer.updated_at = datetime.now(timezone.utc).isoformat()
        db.commit()
        return as_record(db, customer)


@router.delete("/{customer_id}")
def delete_customer(customer_id: str):
    with Session(engine) as db:
        db.execute(text("BEGIN IMMEDIATE"))
        customer = db.get(Customer, customer_id)
        if customer is None:
            raise HTTPException(404, "找不到客户档案")
        db.execute(delete(CustomerSource).where(CustomerSource.customer_id == customer_id))
        db.delete(customer)
        db.commit()
        return {"ok": True}
