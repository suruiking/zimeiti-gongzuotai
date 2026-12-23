import asyncio
import json
import logging
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4
from time import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .inbox import Conversation, sync_lock, xiaohongshu_lock
from .inbox_greeting import new_greeting
from .accounts import save_inbox_account_profile
from .customers import VerifiedInquiryChat, remember_chat_avatars, remember_verified_chat
from .leads import Lead, douyin_profile_url
from .lead_search import ego_executable
from .services import DATA, engine

router = APIRouter(prefix="/api/inbox")


class Command(BaseModel):
    client_sent_at: int | None = None
    client_build: str = Field(default="", max_length=80)
    action: str
    conversation: Conversation | None = None
    conversation_id: str | None = Field(default=None, max_length=256)
    expected_inbound_id: str | None = Field(default=None, max_length=128)
    expected_owner_id: str | None = Field(default=None, max_length=128)
    lead_id: str | None = Field(default=None, pattern=r"^[0-9a-f]{32}$")
    account: str | None = Field(default=None, max_length=128)
    binding: str = ""
    text: str = Field(default="", max_length=2000)


class InboxConnection:
    def __init__(self, lock, worker):
        self.lock = lock
        self.worker = worker
        self.task = None
        self.folder = None
        self.session = ""
        self.snapshot = None
        self.incoming_diagnostic = None
        self.auto_task = None
        self.auto_attempts = {}
        self.auto_command = None
        self.login_event = None
        self.pending = None
        self.listeners = set()
        self.stopping = False
        self.send_timings = []
        self.saved_profile = None

    def publish(self, event):
        if event.get("type") == "incoming-diagnostic":
            self.incoming_diagnostic = event
            return
        if event.get("type") == "login-required":
            self.login_event = event
        elif event.get("type") in ("snapshot", "error"):
            self.login_event = None
        profile = event.get("account_profile")
        if event.get("type") == "snapshot" and profile and profile != self.saved_profile:
            try:
                save_inbox_account_profile(profile)
                self.saved_profile = profile
            except (ValueError, TypeError):
                logging.getLogger(__name__).warning("Invalid inbox account profile")
        if event.get("type") == "ack" and event.get("action") == "send":
            self.send_timings.append({"status": event.get("status"), "timing": event.get("timing"),
                "client_build": event.get("client_build"), "recorded_at": int(time() * 1000)})
            self.send_timings = self.send_timings[-8:]
        if event.get("type") == "snapshot":
            if self.worker == "inbox_browser.mjs" and (account := event.get("account")):
                previous = self.snapshot or {}
                old_avatars = ({row["id"]: row.get("avatar") for row in previous.get("conversations", []) if row.get("id")}
                               if previous.get("account") == account else {})
                changed_avatars = {row["id"]: row["avatar"] for row in event.get("conversations", [])
                                   if row.get("id") and row.get("avatar") and old_avatars.get(row["id"]) != row["avatar"]}
                try:
                    remember_chat_avatars("douyin", account, changed_avatars)
                except Exception:
                    logging.getLogger(__name__).exception("Unable to refresh customer avatars")
            self.snapshot = event
        if event.get("type") == "ack" and event.get("id") == self.pending:
            if self.auto_command and self.auto_command[0] == self.pending:
                _, account, conversation, reason, task, customer_message, reply = self.auto_command
                self.auto_command = None
                if event.get("status") != "sent":
                    self.mark_auto_handoff(account, conversation, "自动回复未确认，请核对原会话",
                                           task=task, customer_message=customer_message)
                elif reason:
                    self.mark_auto_handoff(account, conversation, reason, task=task,
                                           customer_message=customer_message, sent_reply=reply)
            if event.get("action") == "open-lead" and event.get("status") == "selected":
                try:
                    remember_verified_chat(event["lead_id"], event["account"], event["conversation_id"],
                                           event["conversation_name"], event.get("conversation_avatar", ""))
                except Exception:
                    logging.getLogger(__name__).exception("Unable to persist verified inquiry conversation")
            self.pending = None
        for queue in tuple(self.listeners):
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(event)

    def subscribe(self):
        if self.stopping:
            raise HTTPException(409, "账号连接正在释放，请稍后重试")
        if self.task is None or self.task.done():
            if not self.lock.acquire(blocking=False):
                raise HTTPException(409, "账号正在检查登录，请稍后连接")
            try:
                executable = ego_executable()
                self.session = str(uuid4())
                self.snapshot = None
                self.incoming_diagnostic = None
                self.login_event = None
                self.pending = None
                self.task = asyncio.create_task(self.run(executable))
            except Exception:
                self.lock.release()
                raise
        queue = asyncio.Queue(maxsize=32)
        self.listeners.add(queue)
        queue.put_nowait({"type": "connected", "session": self.session})
        if self.snapshot:
            queue.put_nowait(self.snapshot)
        elif self.login_event:
            queue.put_nowait(self.login_event)
        return queue

    async def run(self, executable):
        process = None
        try:
            with TemporaryDirectory(prefix="inbox-live-", dir=DATA) as directory:
                folder = Path(directory).resolve()
                self.folder = folder
                (folder / "input.json").write_text(json.dumps({"live": True, "session": self.session}), encoding="utf-8")
                (folder / "lease").touch()
                entry = f"globalThis.workbenchInboxExchange = {json.dumps(folder.as_uri() + '/')}; await import({json.dumps(Path(__file__).with_name(self.worker).as_uri())});"
                process = subprocess.Popen([executable, "nodejs", "-e", entry], stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                try:
                    offset = 0
                    attempted_greetings = {}
                    idle_since = None
                    startup_deadline = asyncio.get_running_loop().time() + (
                        35 if self.worker == "inbox_browser.mjs" else 20
                    )
                    while not self.stopping:
                        (folder / "lease").touch()
                        event_file = folder / "events"
                        if event_file.exists():
                            with event_file.open(encoding="utf-8") as stream:
                                stream.seek(offset)
                                while line := stream.readline():
                                    if not line.endswith("\n"):
                                        break
                                    offset = stream.tell()
                                    event = json.loads(line)
                                    if event.get("type") == "auto-inbound":
                                        if self.listeners and not self.stopping:
                                            try:
                                                self.start_auto_reception(event)
                                            except Exception:
                                                logging.getLogger(__name__).exception("Unable to start automatic reception")
                                        continue
                                    previous = self.snapshot
                                    self.publish(event)
                                    if (previous and event.get("type") == "snapshot" and self.worker == "inbox_browser.mjs"
                                            and self.listeners and not self.pending and not self.stopping):
                                        self.maybe_reply_to_greeting(previous, event, attempted_greetings)
                        if (exit_code := process.poll()) is not None:
                            output = folder / "output.json"
                            diagnostic = json.loads(output.read_text(encoding="utf-8")) if output.exists() else {}
                            if diagnostic.get("error"):
                                logging.getLogger(__name__).warning("Inbox worker stopped: %s", diagnostic["error"])
                            logging.getLogger(__name__).warning("Inbox worker %s exited with code %s", self.worker, exit_code)
                            fallback = "disconnected" if self.snapshot else "ego-start-failed"
                            self.publish({"type": "error", "state": diagnostic.get("state") or fallback})
                            break
                        if self.snapshot is None and asyncio.get_running_loop().time() >= startup_deadline and (
                            not self.login_event or asyncio.get_running_loop().time() >= startup_deadline + 195
                        ):
                            logging.getLogger(__name__).warning("Inbox worker %s produced no initial snapshot", self.worker)
                            self.publish({"type": "error", "state": "ego-start-timeout"})
                            break
                        if self.listeners:
                            idle_since = None
                        elif idle_since is None:
                            idle_since = asyncio.get_running_loop().time()
                        elif asyncio.get_running_loop().time() - idle_since > 10:
                            break
                        await asyncio.sleep(0.03)
                finally:
                    self.folder = None
                    (folder / "stop").touch()
                    try:
                        await asyncio.to_thread(process.wait, 8)
                    except subprocess.TimeoutExpired:
                        process.terminate()
                        await asyncio.to_thread(process.wait)
        except asyncio.CancelledError:
            raise
        except Exception:
            logging.getLogger(__name__).exception("Inbox connection failed")
            self.publish({"type": "error", "state": "disconnected"})
        finally:
            if self.auto_command:
                _, account, conversation, _, task, customer_message, _ = self.auto_command
                self.auto_command = None
                self.mark_auto_handoff(account, conversation, "连接中断，请核对自动回复结果",
                                       task=task, customer_message=customer_message)
            self.folder = None
            self.snapshot = None
            self.pending = None
            self.lock.release()

    def mark_auto_handoff(self, account, conversation, reason, **details):
        from .customer_auto import hold
        try:
            handoff = hold(account, conversation, reason, **details)
            self.publish({"type": "auto-handoff", "account": account, "conversation_id": conversation, **handoff})
        except Exception:
            logging.getLogger(__name__).exception("Unable to save auto reception handoff")

    def start_auto_reception(self, event):
        from .customer_auto import eligible

        now = int(time() * 1000)
        at = event["at"]
        if not 0 <= now - at <= 15000:
            return
        account, conversation = event["account"], event["conversation_id"]
        key = (account, event["message_id"])
        self.auto_attempts = {k: expiry for k, expiry in self.auto_attempts.items() if expiry >= now}
        if key in self.auto_attempts or not eligible(account, conversation, at):
            return
        self.auto_attempts[key] = now + 60000
        if self.auto_task and not self.auto_task.done():
            self.mark_auto_handoff(account, conversation, "接待并发，请人工查看最新消息")
            return
        self.auto_task = asyncio.create_task(self.run_auto_reception(event, self.session))

    async def run_auto_reception(self, event, session):
        from .customer_auto import decide, eligible
        from .customer_service import conversation_text

        account, conversation = event["account"], event["conversation_id"]
        customer_message = ""
        try:
            raw_messages = event["messages"]
            inbound = next((message for message in reversed(raw_messages) if message.get("id") == event["message_id"]), {})
            if isinstance(inbound.get("text"), str):
                customer_message = inbound["text"].strip()[:2000]
            messages = conversation_text(raw_messages)
            reply, reason, task = await asyncio.to_thread(decide, messages) if messages else ("", "消息需要人工查看", "")
            if self.session != session or not self.folder or self.stopping or not self.listeners:
                return
            if not eligible(account, conversation, event["at"]):
                return
            if not reply or self.pending:
                self.mark_auto_handoff(account, conversation, reason or "会话正在操作，请人工查看",
                                       task=task, customer_message=customer_message)
                return
            result = enqueue(self, session, Command(action="auto-send", account=account,
                conversation_id=conversation, expected_inbound_id=event["message_id"],
                expected_owner_id=event["owner_id"], text=reply, client_build="auto-reception"), automatic=True)
            self.auto_command = (result["id"], account, conversation, reason, task, customer_message, reply)
        except Exception:
            logging.getLogger(__name__).exception("Automatic reception failed")
            if self.session == session and self.folder:
                self.mark_auto_handoff(account, conversation, "自动接待异常，请人工查看", customer_message=customer_message)

    def maybe_reply_to_greeting(self, previous, event, attempted):
        from .customer_service import auto_greeting_enabled

        if self.auto_task and not self.auto_task.done():
            return
        now_ms = int(time() * 1000)
        for key, expiry in tuple(attempted.items()):
            if expiry < now_ms:
                del attempted[key]
        candidate = new_greeting(previous, event, now_ms)
        if not candidate:
            return
        timestamp = candidate.pop("timestamp")
        key = (candidate["account"], candidate["conversation_id"], candidate["expected_inbound_id"])
        if key in attempted:
            return
        try:
            if auto_greeting_enabled(candidate["account"], timestamp):
                attempted[key] = timestamp + 15000
                self.auto_task = asyncio.create_task(self.run_auto_greeting(
                    candidate, timestamp, event["history"]["messages"], self.session))
        except Exception:
            logging.getLogger(__name__).exception("Unable to start automatic greeting")

    async def run_auto_greeting(self, candidate, timestamp, raw_messages, session):
        from .customer_auto import decide
        from .customer_service import auto_greeting_enabled, conversation_text

        try:
            messages = conversation_text(raw_messages)
            if not messages:
                return
            reply, reason, _ = await asyncio.to_thread(decide, messages)
            if reason or not reply or self.session != session or not self.folder or self.stopping or not self.listeners or self.pending:
                return
            snapshot = self.snapshot or {}
            current_messages = (snapshot.get("history") or {}).get("messages") or []
            if (snapshot.get("account") != candidate["account"] or snapshot.get("binding") != candidate["binding"]
                    or not current_messages or current_messages[-1].get("id") != candidate["expected_inbound_id"]
                    or not auto_greeting_enabled(candidate["account"], timestamp)):
                return
            enqueue(self, session, Command(action="send", text=reply, client_build="auto-greeting", **candidate))
        except Exception:
            logging.getLogger(__name__).exception("Unable to queue an automatic greeting")


connection = InboxConnection(sync_lock, "inbox_browser.mjs")
xiaohongshu_connection = InboxConnection(xiaohongshu_lock, "inbox_xiaohongshu.mjs")


@router.get("/douyin/diagnostics")
async def diagnostics():
    snapshot = connection.snapshot or {}
    return {"subscribers": len(connection.listeners), "sends": connection.send_timings,
            "update_mode": snapshot.get("update_mode"), "has_open_conversation": bool(snapshot.get("history")),
            "incoming": connection.incoming_diagnostic}


@router.post("/douyin/prepare-login")
async def prepare_login():
    if connection.pending:
        raise HTTPException(409, "会话操作正在处理，请完成后再管理登录")
    connection.stopping = True
    try:
        connection.publish({"type": "error", "state": "login"})
        if connection.task and not connection.task.done():
            await asyncio.shield(connection.task)
    finally:
        connection.stopping = False
    return {"state": "ready"}


@router.post("/douyin/live/{session}/command")
async def command(session: str, body: Command):
    if body.action == "select" and not body.conversation:
        raise HTTPException(422, "请选择会话")
    if body.action == "open-lead":
        if not body.account or body.account != (connection.snapshot or {}).get("account"):
            raise HTTPException(409, "抖音登录账号已变化，请重新打开这条询盘。")
        with Session(engine) as db:
            lead = db.get(Lead, body.lead_id) if body.lead_id else None
            profile_url = douyin_profile_url(lead.commenter_profile_url) if lead and lead.platform == "douyin" else None
            if not profile_url:
                raise HTTPException(422, "这条询盘没有可核对的抖音用户主页。")
            verified = db.scalars(select(VerifiedInquiryChat.conversation_id).where(
                VerifiedInquiryChat.account == body.account, VerifiedInquiryChat.profile_url == profile_url,
            ).limit(2)).all()
        return enqueue(connection, session, body, profile_url=profile_url,
                       verified_conversation_id=verified[0] if len(verified) == 1 else "")
    return enqueue(connection, session, body)


@router.post("/xiaohongshu/live/{session}/command")
async def xiaohongshu_command(session: str, body: Command):
    if not body.account or not body.conversation_id:
        raise HTTPException(422, "请选择已登录账号的会话")
    return enqueue(xiaohongshu_connection, session, body)


def enqueue(connection: InboxConnection, session: str, body: Command, *, profile_url: str = "",
            verified_conversation_id: str = "", automatic: bool = False):
    folder = connection.folder
    if session != connection.session or folder is None:
        raise HTTPException(409, "连接已结束，请重新连接")
    if (body.action not in ("select", "send") and not (body.action == "open-lead" and profile_url)
            and not (body.action == "auto-send" and automatic)):
        raise HTTPException(422, "未知操作")
    if body.action == "send" and (not body.binding or not body.text.strip()):
        raise HTTPException(422, "请选择会话并填写消息")
    if connection.pending:
        raise HTTPException(409, "正在处理另一个页面的操作，请稍后再试")
    identifier = str(uuid4())
    temporary = folder / "command.tmp"
    temporary.write_text(json.dumps({**body.model_dump(), "profile_url": profile_url,
        "verified_conversation_id": verified_conversation_id,
        "id": identifier, "text": body.text.strip(), "enqueued_at": int(time() * 1000)}), encoding="utf-8")
    temporary.replace(folder / "command.json")
    connection.pending = identifier
    return {"id": identifier}


@router.get("/douyin/live")
async def live(request: Request):
    return stream_events(request, connection)


@router.get("/xiaohongshu/live")
async def xiaohongshu_live(request: Request):
    return stream_events(request, xiaohongshu_connection)


def stream_events(request: Request, connection: InboxConnection):
    queue = connection.subscribe()

    async def events():
        try:
            while not await request.is_disconnected():
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=5)
                except asyncio.TimeoutError:
                    yield ": heartbeat\n\n"
                    continue
                yield "data: " + json.dumps(event) + "\n\n"
                if event.get("type") == "error":
                    break
        finally:
            connection.listeners.discard(queue)

    return StreamingResponse(events(), media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
