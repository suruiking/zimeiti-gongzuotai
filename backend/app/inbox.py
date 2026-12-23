import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, Field

from .lead_search import ego_executable
from .services import DATA

router = APIRouter(prefix="/api/inbox")
sync_lock = Lock()
xiaohongshu_lock = Lock()


class Conversation(BaseModel):
    id: str | None = None
    index: int = Field(ge=0)
    name: str
    preview: str
    time: str


class SyncRequest(BaseModel):
    login: bool = False
    account: str | None = None
    conversation: Conversation | None = None


@router.post("/douyin/sync")
def sync_inbox(body: SyncRequest, response: Response):
    if body.conversation and not body.account:
        raise HTTPException(422, "读取会话需要先同步账号")
    return read_inbox(body, response, sync_lock, "douyin", "inbox_browser.mjs", "抖音")


class XiaohongshuSyncRequest(BaseModel):
    account: str | None = Field(default=None, max_length=128)
    conversation_id: str | None = Field(default=None, max_length=256)


@router.post("/xiaohongshu/sync")
def sync_xiaohongshu_inbox(body: XiaohongshuSyncRequest, response: Response):
    if body.conversation_id and not body.account:
        raise HTTPException(422, "读取会话需要先同步账号")
    return read_inbox(body, response, xiaohongshu_lock, "xiaohongshu", "inbox_xiaohongshu.mjs", "小红书")


def read_inbox(body: BaseModel, response: Response, lock, platform: str, script_file: str, label: str):
    if not lock.acquire(blocking=False):
        raise HTTPException(409, "正在同步，请稍后再试")
    try:
        executable = ego_executable()
        with TemporaryDirectory(prefix=f"{platform}-inbox-", dir=DATA) as directory:
            folder = Path(directory).resolve()
            (folder / "input.json").write_text(body.model_dump_json(), encoding="utf-8")
            uri = json.dumps(folder.as_uri() + "/")
            script = json.dumps(Path(__file__).with_name(script_file).as_uri())
            entry = f"globalThis.workbenchInboxExchange = {uri}; await import({script});"
            subprocess.run(
                [executable, "nodejs", "-e", entry], check=True, timeout=90,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            result = json.loads((folder / "output.json").read_text(encoding="utf-8"))
            response.headers["Cache-Control"] = "no-store"
            return result
    except (OSError, ValueError, subprocess.SubprocessError):
        raise HTTPException(503, f"未能读取{label}消息，请检查 ego lite 的连接并重试") from None
    finally:
        lock.release()

