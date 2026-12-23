import json
import re
from time import time
from uuid import uuid4

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import ForeignKey, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from .accounts import PlatformAccount
from .ai_settings import credentials, deepseek_model
from .customer_agent import draft_reply
from .customer_auto import AutoReception, AutoReceptionHandoff, handoffs, write_setting
from .inbox_stream import connection
from .services import Base, engine

router = APIRouter(prefix="/api/customer-service", tags=["智能客服"])
starter_guides = {
    "guide-tape-edge": (
        "床垫围边机询盘接待",
        "床垫围边机、床垫包边机、围边机",
        "客户问报价或选型时，先确认是新购整机还是替换现有设备。可以询问常做的床垫厚度或现用设备。"
        "客户问试机时，先了解样品及希望验证的工序。报价、可加工范围、试机安排和交期由销售确认。",
    ),
    "guide-shuttleless": (
        "无梭机询盘接待",
        "无梭机、无梭围边机、床垫无梭围边机",
        "单说无梭机时，先确认客户是否指床垫用无梭围边设备。"
        "询问整机、配件还是维修需求。若是配件，可以请客户提供现有机型或铭牌照片。"
        "具体型号、配件兼容性和报价由销售确认。",
    ),
}


class SupportProfile(Base):
    __tablename__ = "support_profiles"

    account_id: Mapped[str] = mapped_column(ForeignKey("platform_accounts.id"), primary_key=True)
    external_id: Mapped[str]
    name: Mapped[str]
    enabled: Mapped[bool]


class SupportArticle(Base):
    __tablename__ = "support_articles"

    id: Mapped[str] = mapped_column(primary_key=True)
    title: Mapped[str]
    keywords: Mapped[str]
    content: Mapped[str]


class SupportGreeting(Base):
    __tablename__ = "support_greetings"

    account_id: Mapped[str] = mapped_column(ForeignKey("support_profiles.account_id"), primary_key=True)
    external_id: Mapped[str]
    enabled_at_ms: Mapped[int]


class ProfileInput(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    enabled: bool = True
    auto_greeting: bool | None = None
    auto_reception: bool | None = None


class ArticleInput(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    keywords: str = Field(default="", max_length=200)
    content: str = Field(min_length=1, max_length=3000)


class DraftInput(BaseModel):
    account: str = Field(min_length=1, max_length=64)
    conversation_id: str = Field(min_length=1, max_length=512)
    last_message_id: str = Field(min_length=1, max_length=64)


def article_info(article: SupportArticle) -> dict:
    return {key: getattr(article, key) for key in ("id", "title", "keywords", "content")}


@router.get("")
def support_settings():
    snapshot = connection.snapshot or {}
    with Session(engine) as db:
        profiles = []
        accounts = list(db.scalars(select(PlatformAccount).where(PlatformAccount.platform == "douyin")))
        matched = [account.id for account in accounts if account.external_id and account.external_id == snapshot.get("account")]
        for profile in db.scalars(select(SupportProfile).order_by(SupportProfile.name)):
            account = db.get(PlatformAccount, profile.account_id)
            greeting = db.get(SupportGreeting, profile.account_id)
            reception = db.get(AutoReception, profile.account_id)
            profiles.append({
                "account_id": profile.account_id, "external_id": profile.external_id,
                "name": profile.name, "enabled": profile.enabled,
                "auto_greeting": bool(greeting and greeting.external_id == profile.external_id and profile.enabled),
                "auto_reception": bool(reception and reception.external_id == profile.external_id and profile.enabled),
                "needs_rebind": account is None or profile.external_id != account.external_id,
            })
        return {
            "profiles": profiles,
            "accounts": [{"id": item.id, "name": item.nickname or item.label, "external_id": item.external_id}
                         for item in accounts if item.external_id],
            "active_account_id": matched[0] if len(matched) == 1 else None,
            "model": deepseek_model(), "model_configured": bool(credentials()[0]),
            "articles": [article_info(article) for article in db.scalars(select(SupportArticle).order_by(SupportArticle.title))],
        }


@router.put("/profiles/{account_id}")
def save_profile(account_id: str, body: ProfileInput):
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "请填写客服名称。")
    with Session(engine) as db:
        account = db.get(PlatformAccount, account_id)
        if not account or account.platform != "douyin" or not account.external_id:
            raise HTTPException(422, "请选择已登记抖音号的账号。")
        if body.enabled and db.scalar(select(SupportProfile.account_id).where(
            SupportProfile.account_id != account_id, SupportProfile.external_id == account.external_id,
            SupportProfile.enabled.is_(True),
        )):
            raise HTTPException(409, "这个抖音号已关联另一条启用的客服配置。")
        db.merge(SupportProfile(account_id=account.id, external_id=account.external_id, name=name, enabled=body.enabled))
        if not body.enabled or body.auto_reception is not None:
            write_setting(db, account, body.enabled and body.auto_reception is True)
        if body.enabled and body.auto_greeting is True and not body.auto_reception:
            db.merge(SupportGreeting(account_id=account.id, external_id=account.external_id,
                                     enabled_at_ms=int(time() * 1000)))
        elif not body.enabled or body.auto_greeting is False or body.auto_reception:
            greeting = db.get(SupportGreeting, account.id)
            if greeting:
                db.delete(greeting)
        db.commit()
    return {"ok": True}


@router.get("/handoffs")
def current_handoffs():
    account = (connection.snapshot or {}).get("account")
    return handoffs(account) if account else {}


@router.delete("/handoffs/{conversation}")
def resume_reception(conversation: str):
    account = (connection.snapshot or {}).get("account")
    if not account:
        raise HTTPException(409, "请先连接抖音消息。")
    with Session(engine) as db:
        item = db.get(AutoReceptionHandoff, (account, conversation))
        if item:
            db.delete(item)
            db.commit()
    return {"ok": True}


def auto_greeting_enabled(external_id: str, message_ms: int) -> bool:
    with Session(engine) as db:
        return db.scalar(select(SupportGreeting.account_id).join(
            SupportProfile, SupportProfile.account_id == SupportGreeting.account_id,
        ).join(PlatformAccount, PlatformAccount.id == SupportGreeting.account_id).where(
            SupportGreeting.external_id == external_id, SupportProfile.external_id == external_id,
            SupportGreeting.enabled_at_ms < message_ms,
            SupportProfile.enabled.is_(True), PlatformAccount.platform == "douyin",
            PlatformAccount.external_id == external_id,
        ).limit(1)) is not None


@router.put("/article/{article_id}")
def save_article(article_id: str, body: ArticleInput):
    data = {key: value.strip() for key, value in body.model_dump().items()}
    if not data["title"] or not data["content"]:
        raise HTTPException(422, "请填写资料标题和内容。")
    with Session(engine) as db:
        if article_id == "new":
            article_id = uuid4().hex
        elif not db.get(SupportArticle, article_id):
            raise HTTPException(404, "这条资料已不存在。")
        db.merge(SupportArticle(id=article_id, **data))
        db.commit()
    return {"id": article_id}


@router.post("/starter-guides")
def add_starter_guides():
    with Session(engine) as db:
        for key, (title, keywords, content) in starter_guides.items():
            if not db.get(SupportArticle, key):
                db.add(SupportArticle(id=key, title=title, keywords=keywords, content=content))
        db.commit()
    return {"ok": True}


@router.delete("/article/{article_id}")
def delete_article(article_id: str):
    with Session(engine) as db:
        article = db.get(SupportArticle, article_id)
        if not article:
            raise HTTPException(404, "这条资料已不存在。")
        db.delete(article)
        db.commit()
    return {"ok": True}


def match_terms(text: str) -> set[str]:
    words = set(re.findall(r"[a-z0-9_-]{2,}", text.lower()))
    for phrase in re.findall(r"[\u4e00-\u9fff]+", text):
        words.update(phrase[index:index + 2] for index in range(len(phrase) - 1))
    return words


def relevant_articles(articles, messages):
    latest_text = messages[-1]["text"].lower()
    context_text = " ".join(item["text"].lower() for item in messages)
    latest = match_terms(latest_text)
    context = match_terms(context_text)
    ranked = []
    for article in articles:
        phrases = [term.strip().lower() for term in re.split(r"[，、,；;\n]+", article.keywords) if len(term.strip()) > 1]
        priority = 2 if any(term in latest_text for term in phrases) else 1 if any(term in context_text for term in phrases) else 0
        topics = match_terms(article.title + " " + article.keywords)
        body = match_terms(article.content)
        score = 6 * len(latest & topics) + 2 * len(context & topics) + min(4, len(latest & body))
        if priority or (latest | context) & topics and score >= 4:
            ranked.append((priority, score, article))
    ranked.sort(key=lambda item: (-item[0], -item[1], item[2].title, item[2].id))
    best_priority = ranked[0][0] if ranked else None
    matched = [article for priority, _, article in ranked if priority == best_priority]
    return [article_info(article) for article in matched[:4]]


def conversation_text(messages):
    result = []
    remaining = 4800
    for message in reversed(messages):
        direction = message.get("direction")
        text = message.get("text")
        if message.get("kind") != "message" or direction not in ("inbound", "outbound") or not isinstance(text, str):
            continue
        if direction == "outbound" and message.get("status") != "sent":
            continue
        limit = min(800, remaining)
        if not limit or len(result) >= 12:
            break
        message_text = text.strip()[:limit]
        if message_text:
            remaining -= len(message_text)
            result.append({"speaker": "客户" if direction == "inbound" else "销售", "text": message_text})
    return result[::-1]


@router.post("/draft")
def suggest_reply(body: DraftInput):
    snapshot = connection.snapshot or {}
    history = snapshot.get("history") or {}
    conversation = history.get("conversation") or {}
    if (connection.stopping or snapshot.get("account") != body.account or history.get("status") != "loaded"
            or body.conversation_id not in (conversation.get("id"), history.get("conversation_id"))):
        raise HTTPException(409, "当前聊天尚未同步，请重新打开该会话。")

    raw_messages = history.get("messages") or []
    if not raw_messages or raw_messages[-1].get("id") != body.last_message_id:
        raise HTTPException(409, "聊天记录刚更新，请根据最新消息重新生成。")
    messages = conversation_text(raw_messages)
    if not messages:
        raise HTTPException(422, "当前会话没有可用于生成回复的文字消息。")
    with Session(engine) as db:
        profiles = list(db.scalars(select(SupportProfile).join(PlatformAccount).where(
            PlatformAccount.platform == "douyin", PlatformAccount.external_id == body.account,
            SupportProfile.external_id == body.account, SupportProfile.enabled.is_(True),
        )))
        if len(profiles) != 1:
            raise HTTPException(409, "请在「智能客服」为这个抖音账号绑定并启用一个客服。")
        articles = relevant_articles(db.scalars(select(SupportArticle)), messages)
    api_key, _ = credentials()
    if not api_key:
        raise HTTPException(503, "请先在「AI 设置」绑定 DeepSeek API Key。")
    return draft_reply(messages, articles, api_key)
