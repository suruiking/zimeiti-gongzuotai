import ctypes
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .services import DATA

router = APIRouter(prefix="/api/ai/settings", tags=["AI 设置"])


class KeyInput(BaseModel):
    api_key: object = None


def deepseek_model() -> str:
    return os.environ.get("DEEPSEEK_MODEL", "").strip() or "deepseek-flash"


def deepseek_completion(payload: dict, api_key: str, timeout: float) -> dict:
    request = Request(
        "https://api.deepseek.com/chat/completions",
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
        method="POST",
    )
    with urlopen(request, timeout=timeout) as response:
        return json.load(response)


def windows_user_data(data: bytes, protect: bool) -> bytes:
    class DataBlob(ctypes.Structure):
        _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.POINTER(ctypes.c_ubyte))]

    buffer = (ctypes.c_ubyte * len(data)).from_buffer_copy(data)
    source = DataBlob(len(data), buffer)
    destination = DataBlob()
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    transform = crypt.CryptProtectData if protect else crypt.CryptUnprotectData
    ui_forbidden = 1
    if not transform(ctypes.byref(source), None, None, None, None, ui_forbidden, ctypes.byref(destination)):
        raise ctypes.WinError(ctypes.get_last_error())
    free = ctypes.WinDLL("kernel32").LocalFree
    free.argtypes = [ctypes.c_void_p]
    free.restype = ctypes.c_void_p
    try:
        return ctypes.string_at(destination.data, destination.size)
    finally:
        free(destination.data)


def key_path() -> Path:
    return DATA / "deepseek.key"


def credentials() -> tuple[str, str | None]:
    try:
        contents = key_path().read_bytes()
        key = (windows_user_data(contents, protect=False) if os.name == "nt" else contents).decode("ascii").strip()
        if key:
            return key, "workbench"
    except (OSError, ValueError):
        pass
    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    return key, "environment" if key else None


def save_key(api_key: str) -> None:
    key = api_key.encode("ascii")
    contents = windows_user_data(key, protect=True) if os.name == "nt" else key
    with NamedTemporaryFile(dir=DATA, prefix=".deepseek-", delete=False) as file:
        temp = Path(file.name)
        try:
            file.write(contents)
            file.close()
            temp.replace(key_path())
        finally:
            temp.unlink(missing_ok=True)


@router.get("")
def ai_settings():
    _, source = credentials()
    return {"configured": source is not None, "source": source, "model": deepseek_model()}


@router.put("")
def bind_deepseek(body: KeyInput):
    key = body.api_key.strip() if isinstance(body.api_key, str) else ""
    if not 1 <= len(key) <= 512 or any(not 33 <= ord(char) <= 126 for char in key):
        raise HTTPException(422, "请输入有效的 DeepSeek API Key。")
    try:
        result = deepseek_completion({
            "model": deepseek_model(), "thinking": {"type": "disabled"},
            "messages": [{"role": "user", "content": "Reply with OK only."}], "max_tokens": 8,
        }, key, timeout=12)
        if not result.get("choices"):
            raise ValueError("Empty DeepSeek response")
    except HTTPError as error:
        if error.code in (401, 403):
            raise HTTPException(422, "DeepSeek 未接受这个 API Key，请检查后重试。") from None
        if error.code == 402:
            raise HTTPException(422, "DeepSeek 账户余额不足，请充值后重试。") from None
        raise HTTPException(502, "DeepSeek 暂时无法调用当前模型，请稍后重试。") from None
    except (URLError, OSError, ValueError, AttributeError):
        raise HTTPException(502, "无法验证 DeepSeek API，请检查网络后重试。") from None
    try:
        save_key(key)
    except OSError:
        raise HTTPException(500, "无法将 API Key 保存到本机，请检查工作台的数据目录。") from None
    return ai_settings()


@router.delete("")
def unbind_deepseek():
    try:
        key_path().unlink(missing_ok=True)
    except OSError:
        raise HTTPException(500, "无法删除本机保存的 API Key。") from None
    return ai_settings()
