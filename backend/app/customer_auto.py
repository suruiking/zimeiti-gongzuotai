import re
from time import time

from fastapi import HTTPException
from sqlalchemy import inspect, select
from sqlalchemy.orm import Mapped, Session, mapped_column

from .ai_settings import credentials
from .customer_agent import draft_reply
from .services import Base, engine


class AutoReception(Base):
    __tablename__ = "auto_reception"
    account_id: Mapped[str] = mapped_column(primary_key=True)
    external_id: Mapped[str]
    enabled_at_ms: Mapped[int]


class AutoReceptionHandoff(Base):
    __tablename__ = "auto_reception_handoffs"
    account: Mapped[str] = mapped_column(primary_key=True)
    conversation: Mapped[str] = mapped_column(primary_key=True)
    reason: Mapped[str]
    task: Mapped[str] = mapped_column(server_default="")
    customer_message: Mapped[str] = mapped_column(server_default="")
    sent_reply: Mapped[str] = mapped_column(server_default="")


def initialize_handoff_columns():
    with engine.begin() as connection:
        columns = {column["name"] for column in inspect(connection).get_columns("auto_reception_handoffs")}
        for name in ("task", "customer_message", "sent_reply"):
            if name not in columns:
                connection.exec_driver_sql(f"ALTER TABLE auto_reception_handoffs ADD COLUMN {name} VARCHAR NOT NULL DEFAULT ''")


COMMERCIAL = re.compile(r"价[格钱]|多少钱|多少[元块]|报价|询价|试机|试样|交期|现货|库存|付款|下单|price|quot(?:e|ation)|how much", re.I)
MODEL_REFERENCE = re.compile(r"(?<![A-Z0-9-])(?:ZLT-)?[A-Z]{1,8}-?[0-9]+[A-Z]*(?![A-Z0-9-])", re.I | re.ASCII)
CONFIRMATION_SUFFIX = r"[，, ]*还?(?:需要|需|要|得)先?(?:由|和|跟|请|让|问(?:过)?|找)?(?:客服|销售)(?:同事)?来?(?:确认|核实)(?:一下)?[。！!]?$"
PRICE_CONFIRMATION = re.compile(r"(?:价格|报价)(?:方面|这块)?" + CONFIRMATION_SUFFIX)
TRIAL_CONFIRMATION = re.compile(r"(?:试机|试样)(?:时间|安排)?" + CONFIRMATION_SUFFIX)
UNVERIFIED = re.compile(r"核实|人工|无法确认|需要确认|不能确认|未找到")
PRICE_AMOUNT = re.compile(r"[¥￥$€£]|(?:\d|[一二三四五六七八九十百千万])\s*(?:元|块钱|美元|人民币)")


def write_setting(db, account, enabled):
    current = db.get(AutoReception, account.id)
    if enabled:
        if not current or current.external_id != account.external_id:
            db.merge(AutoReception(account_id=account.id, external_id=account.external_id,
                                   enabled_at_ms=int(time() * 1000)))
    elif current:
        db.delete(current)


def eligible(account, conversation, timestamp):
    from .accounts import PlatformAccount
    from .customer_service import SupportProfile

    with Session(engine) as db:
        if db.get(AutoReceptionHandoff, (account, conversation)):
            return False
        return db.scalar(select(AutoReception.account_id).join(
            SupportProfile, SupportProfile.account_id == AutoReception.account_id,
        ).join(PlatformAccount, PlatformAccount.id == AutoReception.account_id).where(
            AutoReception.external_id == account, AutoReception.enabled_at_ms < timestamp,
            SupportProfile.external_id == account, SupportProfile.enabled.is_(True),
            PlatformAccount.platform == "douyin", PlatformAccount.external_id == account,
        ).limit(1)) is not None


def decide(messages):
    key, _ = credentials()
    if not key:
        return "", "客服模型未配置", ""
    try:
        draft = draft_reply(messages, [], key, automatic=True)
    except HTTPException:
        return "", "客服模型或知识库暂不可用", ""
    reply = draft["reply"]
    route = draft["route"]
    if route == "handoff":
        return "", draft.get("handoff_reason") or "需要人工核对答案", draft.get("handoff_task", "")
    if route == "handoff_with_reply":
        reason = draft.get("handoff_reason", "")
        task = draft.get("handoff_task", "")
        if draft["ragflow_status"] is None:
            if PRICE_CONFIRMATION.fullmatch(reply):
                return reply, reason or "客户询价", task or "确认客户所问设备的报价"
            if TRIAL_CONFIRMATION.fullmatch(reply):
                return reply, reason or "客户咨询试机试样", task or "确认试机或试样安排"
        return "", reason or "确认语待人工核对", task
    if route == "product_review":
        reason = draft.get("handoff_reason") or "产品资料需要人工核对"
        task = draft.get("handoff_task", "")
        note = draft.get("review_reply", "")
        if not note:
            return "", reason, task
        if draft["ragflow_status"] != "matched":
            reply = ""
        return "\n".join(filter(None, (reply, note))), reason, task
    if not reply:
        return "", "需要人工核对答案", ""
    if route == "product_with_price":
        note = PRICE_CONFIRMATION.search(reply)
        if note and draft["ragflow_status"] == "matched":
            parameter_reply = reply[:note.start()].strip()
            if (parameter_reply.endswith(("。", "！", ".", "!")) and not COMMERCIAL.search(parameter_reply)
                    and not UNVERIFIED.search(parameter_reply)
                    and not PRICE_AMOUNT.search(parameter_reply)):
                return reply, draft.get("handoff_reason") or "客户询价", draft.get("handoff_task") or "确认客户所问设备的报价"
        return "", "参数或报价说明需要人工核对", draft.get("handoff_task", "")
    if COMMERCIAL.search(reply):
        return "", "需要人工核对答案", ""
    if route in ("ordinary", "clarify_model"):
        known_models = {model.upper().removeprefix("ZLT-") for message in messages
                        for model in MODEL_REFERENCE.findall(message["text"])}
        text_without_models = MODEL_REFERENCE.sub(
            lambda match: "" if match[0].upper().removeprefix("ZLT-") in known_models else match[0], reply)
        if route == "clarify_model" and (draft["ragflow_status"] is not None or not re.fullmatch(
                r"[^。！？!?\n]{1,100}[？?]", reply) or not (
                re.search(r"型号|哪[台款]", reply) or MODEL_REFERENCE.search(reply))):
            return "", "需要人工确认客户所问型号", ""
        if not re.search(r"\d|毫米|公斤|功率|库存|营业时间|地址", text_without_models):
            return reply, "", ""
    if route != "product" or draft["ragflow_status"] != "matched" or UNVERIFIED.search(reply):
        return "", "需要人工核对答案", ""
    return reply, "", ""


def hold(account, conversation, reason, *, task="", customer_message="", sent_reply=""):
    details = {"reason": reason, "task": task, "customer_message": customer_message, "sent_reply": sent_reply}
    with Session(engine) as db:
        db.merge(AutoReceptionHandoff(account=account, conversation=conversation, **details))
        db.commit()
    return details


def handoffs(account):
    with Session(engine) as db:
        return {row.conversation: {"reason": row.reason, "task": row.task,
                                   "customer_message": row.customer_message, "sent_reply": row.sent_reply} for row in db.scalars(
            select(AutoReceptionHandoff).where(AutoReceptionHandoff.account == account))}
