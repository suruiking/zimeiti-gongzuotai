"""Connect authorized Feishu chats to the local inquiry Agent."""
import argparse
import asyncio
import json
import logging
import os
import re
from collections import OrderedDict, deque
from dataclasses import dataclass
from pathlib import Path
from queue import Empty, Full, Queue
from threading import Lock, Thread
from uuid import NAMESPACE_URL, uuid5

from lead_agent import DeepSeekError, query
from feishu_lead_schedule import InquirySchedule


LOG = logging.getLogger(__name__)
ACKNOWLEDGEMENT = "已收到，正在处理。查视频评论可能需要几分钟。"


@dataclass(frozen=True)
class InquiryMessage:
    sender_id: str
    message_id: str
    command: str
    group_id: str | None
    reply_refs: tuple[str, ...] = ()

    @property
    def conversation_id(self) -> str:
        return uuid5(NAMESPACE_URL, f"inquiry-session:{self.group_id or 'private'}:{self.sender_id}").hex


def inquiry_message(data, bot_open_id: str, accepts_followup=None) -> InquiryMessage | None:
    event = data.event
    if not event or not event.sender or not event.message:
        return None
    sender, message = event.sender, event.message
    if (sender.sender_type != "user" or not sender.sender_id or
            not sender.sender_id.open_id or
            message.chat_type not in {"p2p", "group"} or message.message_type != "text" or not message.message_id):
        return None
    sender_id = sender.sender_id.open_id
    group_id = None
    refs = ()
    mentions = set()
    if message.chat_type == "group":
        if not bot_open_id or not message.chat_id:
            return None
        mentions = {mention.key for mention in (message.mentions or [])
                    if mention.key and mention.id and mention.id.open_id == bot_open_id}
        group_id = message.chat_id
        refs = tuple(value for value in (message.root_id, message.parent_id, message.thread_id) if value)
        if not mentions and not (accepts_followup and accepts_followup(sender_id, group_id, refs)):
            return None
    try:
        body = json.loads(message.content or "{}")
    except ValueError:
        return None
    text = body.get("text") if isinstance(body, dict) else None
    if not isinstance(text, str):
        return None
    if mentions:
        text = re.sub(r"@_user_\d+\b", lambda match: "" if match[0] in mentions else match[0], text)
    command = text.strip()
    if not command and not mentions:
        return None
    return InquiryMessage(sender_id, message.message_id, command, group_id, refs)


def configured_ids(name: str) -> set[str]:
    return {value.strip() for value in os.environ.get(name, "").split(",") if value.strip()}


def reply(client, target: str, text: str, stage: str, *, recipient_type: str | None = None) -> str | None:
    from lark_oapi.api.im.v1 import (CreateMessageRequest, CreateMessageRequestBody,
                                     ReplyMessageRequest, ReplyMessageRequestBody)

    content = json.dumps({"text": text}, ensure_ascii=False)
    key = uuid5(NAMESPACE_URL, f"inquiry:{target}:{stage}").hex
    if recipient_type:
        body = (CreateMessageRequestBody.builder().receive_id(target)
                .msg_type("text").content(content).uuid(key).build())
        request = CreateMessageRequest.builder().receive_id_type(recipient_type).request_body(body).build()
        response = client.im.v1.message.create(request)
    else:
        body = ReplyMessageRequestBody.builder().msg_type("text").content(content).uuid(key).build()
        request = ReplyMessageRequest.builder().message_id(target).request_body(body).build()
        response = client.im.v1.message.reply(request)
    if not response.success():
        raise RuntimeError(f"Feishu reply error {response.code}, request ID {response.get_log_id()}")
    return response.data.message_id if response.data else None


class InquiryBot:
    def __init__(self, client, allowed_open_ids: set[str], *, bot_open_id: str = "",
                 allowed_group_ids: set[str] | None = None, schedule: InquirySchedule | None = None,
                 group_member_access: bool = False, thread_followups: bool = False) -> None:
        self.client = client
        self.allowed_open_ids = allowed_open_ids
        self.bot_open_id = bot_open_id
        self.allowed_group_ids = allowed_group_ids or set()
        self.group_member_access = group_member_access
        self.thread_followups = thread_followups
        self.schedule = schedule
        self.pending: Queue[InquiryMessage] = Queue(maxsize=4)
        self.recent: deque[str] = deque(maxlen=512)
        self.active_threads: OrderedDict[tuple[str, str], deque[str]] = OrderedDict()
        self.thread_lock = Lock()

    def accepts_followup(self, sender_id: str, group_id: str, refs: tuple[str, ...]) -> bool:
        if not refs or not self.is_authorized(sender_id, group_id):
            return False
        with self.thread_lock:
            active = self.active_threads.get((group_id, sender_id), ())
            return any(ref in active for ref in refs)

    def receive(self, data) -> None:
        event = inquiry_message(data, self.bot_open_id, self.accepts_followup if self.thread_followups else None)
        if (not event or event.message_id in self.recent or
                not self.is_authorized(event.sender_id, event.group_id)):
            return
        with self.thread_lock:
            try:
                self.pending.put_nowait(event)
            except Full:
                LOG.warning("Inquiry queue is full; a message was not accepted.")
                return
            if self.thread_followups and event.group_id:
                key = (event.group_id, event.sender_id)
                active = self.active_threads.get(key, ())
                if not any(ref in active for ref in event.reply_refs):
                    active = deque(maxlen=32)
                active.extend((*event.reply_refs, event.message_id))
                self.active_threads[key] = active
                self.active_threads.move_to_end(key)
                if len(self.active_threads) > 256:
                    self.active_threads.popitem(last=False)
        self.recent.append(event.message_id)
        LOG.info("Feishu %s message accepted.", "group" if event.group_id else "private")

    def is_authorized(self, sender_id: str, group_id: str | None) -> bool:
        if group_id is not None and self.group_member_access:
            return group_id in self.allowed_group_ids
        return self.can_schedule(sender_id, group_id)

    def can_schedule(self, sender_id: str, group_id: str | None) -> bool:
        return sender_id in self.allowed_open_ids and (group_id is None or group_id in self.allowed_group_ids)

    def send(self, target: str, text: str, stage: str, *, recipient_type: str | None = None,
             event: InquiryMessage | None = None) -> bool:
        try:
            response_id = reply(self.client, target, text, stage, recipient_type=recipient_type)
            if event and event.group_id and isinstance(response_id, str):
                with self.thread_lock:
                    active = self.active_threads.get((event.group_id, event.sender_id), ())
                    if event.message_id in active:
                        active.append(response_id)
            LOG.info("Feishu reply delivered (%s).", stage)
            return True
        except RuntimeError as error:
            LOG.error("%s", error)
        except Exception as error:
            LOG.error("Feishu reply failed (%s).", type(error).__name__)
        return False

    def handle(self, event: InquiryMessage) -> None:
        if not event.command or event.command == "帮助":
            self.send(event.message_id, "我在。你可以问我「查微信视频号最近 30 天的床垫围边机询盘」。", "result", event=event)
            return
        if event.command in {"测试", "ping"}:
            self.send(event.message_id, "询盘助手已连通。可以发「查微信视频号最近 30 天的床垫围边机询盘」。", "result", event=event)
            return
        self.send(event.message_id, ACKNOWLEDGEMENT, "received", event=event)
        try:
            origin = (event.message_id, event.sender_id, event.group_id)
            schedule = self.schedule if self.can_schedule(event.sender_id, event.group_id) else None
            once_tool = schedule.tool(*origin) if schedule else None
            daily_tool = schedule.tool(*origin, daily=True) if schedule else None
            fixed_tool = schedule.tool(*origin, fixed=True) if schedule else None
            cancel_tool = schedule.cancel_tool(event.sender_id, event.group_id) if schedule else None
            edit_tool = schedule.edit_tool(*origin) if schedule else None
            answer, _ = asyncio.run(query(event.command, conversation_id=event.conversation_id,
                                         schedule_tool=once_tool, daily_tool=daily_tool, fixed_tool=fixed_tool,
                                         cancel_tool=cancel_tool, edit_tool=edit_tool))
        except (DeepSeekError, ValueError) as error:
            answer = f"本轮查询未完成。{error}"
        except Exception as error:
            LOG.error("Inquiry Agent failed (%s).", type(error).__name__)
            answer = "本轮查询未完成，请检查本机 Agent 和工作台。"
        self.send(event.message_id, answer, "result", event=event)

    def work(self) -> None:
        while True:
            if self.schedule:
                try:
                    self.schedule.dispatch_one(self.send, self.can_schedule)
                except Exception as error:
                    LOG.error("Scheduled inquiry failed (%s).", type(error).__name__)
            try:
                event = self.pending.get(timeout=1 if self.schedule else None)
            except Empty:
                continue
            try:
                self.handle(event)
            finally:
                self.pending.task_done()


class FeishuConnectionLog(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        if message.startswith("connected to "):
            record.msg, record.args = "飞书长连接已建立。", ()
            return True
        if record.levelno < logging.WARNING:
            return False
        if "wss://" in message:
            record.msg, record.args = "飞书长连接发生错误，请检查连接状态。", ()
        return True


def main() -> int:
    parser = argparse.ArgumentParser(description="在本机接收飞书询盘查询")
    parser.add_argument("--discover-open-id", action="store_true", help="查看测试消息的发送者和群 ID")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    app_id = os.environ.get("FEISHU_APP_ID", "").strip()
    app_secret = os.environ.get("FEISHU_APP_SECRET", "").strip()
    allowed_open_ids = configured_ids("FEISHU_ALLOWED_OPEN_IDS")
    allowed_group_ids = configured_ids("FEISHU_ALLOWED_GROUP_IDS")
    group_member_access = os.environ.get("FEISHU_GROUP_MEMBER_ACCESS") == "1"
    thread_followups = os.environ.get("FEISHU_GROUP_THREAD_REPLIES") == "1"
    bot_open_id = os.environ.get("FEISHU_BOT_OPEN_ID", "").strip()
    if not (app_id and app_secret):
        LOG.error("请配置 FEISHU_APP_ID 和 FEISHU_APP_SECRET。")
        return 1
    if not (args.discover_open_id or allowed_open_ids or (group_member_access and allowed_group_ids)):
        LOG.error("请配置 FEISHU_ALLOWED_OPEN_IDS，或先用 --discover-open-id 查看自己的 Open ID。")
        return 1
    if allowed_group_ids and not bot_open_id:
        LOG.error("启用群聊时需要配置 FEISHU_BOT_OPEN_ID。")
        return 1

    import lark_oapi as lark

    sdk_log = logging.getLogger("Lark")
    sdk_log.addFilter(FeishuConnectionLog())
    sdk_log.propagate = False

    def show_sender(data) -> None:
        event = inquiry_message(data, bot_open_id)
        if event and event.command in {"测试", "ping"}:
            group = f"，群 ID：{event.group_id}" if event.group_id else ""
            print(f"收到测试消息，发送者 Open ID：{event.sender_id}{group}", flush=True)

    on_message = show_sender
    if not args.discover_open_id:
        client = (lark.Client.builder().app_id(app_id).app_secret(app_secret)
                  .log_level(lark.LogLevel.WARNING).build())
        schedule_id = uuid5(NAMESPACE_URL, f"feishu-inquiry-schedule:{app_id}").hex
        data = Path(__file__).resolve().parents[1] / ".data"
        data.mkdir(exist_ok=True)
        schedule = InquirySchedule(data / f"feishu-inquiry-{schedule_id}.db")
        bot = InquiryBot(client, allowed_open_ids, bot_open_id=bot_open_id,
                         allowed_group_ids=allowed_group_ids, schedule=schedule,
                         group_member_access=group_member_access, thread_followups=thread_followups)
        Thread(target=bot.work, name="inquiry-worker", daemon=True).start()
        on_message = bot.receive
    handler = (lark.EventDispatcherHandler.builder("", "")
               .register_p2_im_message_receive_v1(on_message).build())
    lark.ws.Client(app_id, app_secret, event_handler=handler, log_level=lark.LogLevel.INFO).start()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
