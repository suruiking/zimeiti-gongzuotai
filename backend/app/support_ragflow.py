import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from .ai_settings import windows_user_data
from .services import DATA

router = APIRouter(prefix="/api/customer-service/ragflow")


class ConnectionInput(BaseModel):
    address: str = Field(max_length=500)
    api_key: str = Field(default="", max_length=500)


class SelectionInput(ConnectionInput):
    dataset_id: str = Field(max_length=128)


class TestInput(BaseModel):
    question: str = Field(min_length=1, max_length=500)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def config_path() -> Path:
    return DATA / "support-ragflow.key"


def read_config():
    try:
        raw = config_path().read_bytes()
        return json.loads(windows_user_data(raw, protect=False) if os.name == "nt" else raw)
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        raise HTTPException(503, "无法读取 RAGFlow 配置，请用保存配置的 Windows 账号启动工作台。") from None


def connection(body):
    address = body.address.strip().rstrip("/")
    try:
        url = urlsplit(address)
        if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None
                or url.query or url.fragment or any(char.isspace() for char in address)):
            raise ValueError()
        url.port
    except ValueError:
        raise HTTPException(422, "请输入有效的 RAGFlow 服务地址，例如 http://127.0.0.1:9380。") from None
    key = body.api_key.strip()
    if not key:
        current = read_config() if config_path().exists() else {}
        if current.get("address") == address:
            key = current.get("api_key", "")
    if not key or not key.isascii() or any(char.isspace() or not char.isprintable() for char in key):
        raise HTTPException(422, "请输入有效的 RAGFlow API Key。")
    return {"address": address, "api_key": key}


def request_ragflow(config, path, payload=None):
    request = Request(config["address"] + path, headers={
        "Authorization": f"Bearer {config['api_key']}", "Content-Type": "application/json",
    }, data=json.dumps(payload, ensure_ascii=False).encode() if payload is not None else None)
    try:
        with build_opener(NoRedirect()).open(request, timeout=6) as response:
            raw = response.read(4_000_001)
        if len(raw) > 4_000_000:
            raise ValueError()
        data = json.loads(raw)
        if not isinstance(data, dict):
            raise ValueError()
        if data.get("code") != 0:
            message = data.get("message")
            if isinstance(message, str) and (
                "402 payment required" in message.lower() or "account balance is insufficient" in message.lower()
            ):
                raise HTTPException(502, "RAGFlow 的向量模型服务余额不足，请在模型服务商后台检查余额。")
            raise ValueError()
        return data["data"]
    except HTTPError as error:
        message = "RAGFlow 未接受此 API Key，请检查权限。" if error.code in (401, 403) else "RAGFlow 接口请求失败，请核对服务地址。"
        raise HTTPException(502, message) from None
    except (OSError, URLError, ValueError, KeyError):
        raise HTTPException(502, "无法读取 RAGFlow 返回的数据，请检查服务地址、API Key 和知识库权限。") from None


def fetch_datasets(config, dataset_id=None):
    result = []
    for page in range(1, 21):
        params = {"page": page, "page_size": 100}
        if dataset_id:
            params["id"] = dataset_id
        rows = request_ragflow(config, "/api/v1/datasets?" + urlencode(params))
        if not isinstance(rows, list):
            raise HTTPException(502, "RAGFlow 返回的知识库列表格式不正确。")
        result.extend({"id": row["id"], "name": row["name"]} for row in rows
                      if isinstance(row, dict) and isinstance(row.get("id"), str) and isinstance(row.get("name"), str))
        if len(rows) < 100 or dataset_id:
            break
    return result


def retrieve(config, question, *, page_size=3):
    data = request_ragflow(config, "/api/v1/retrieval", {
        "question": question, "dataset_ids": [config["dataset_id"]], "page_size": page_size,
    })
    chunks = data.get("chunks") if isinstance(data, dict) else None
    if not isinstance(chunks, list):
        raise HTTPException(502, "RAGFlow 返回的检索结果格式不正确。")
    return [
        {"id": "ragflow:" + str(chunk.get("id", index)), "title": str(chunk.get("document_keyword") or "RAGFlow 产品资料")[:200],
         "content": chunk["content"].strip()[:1000]}
        for index, chunk in enumerate(chunks[:page_size])
        if isinstance(chunk, dict) and isinstance(chunk.get("content"), str) and chunk["content"].strip()
    ]


@router.get("")
def settings():
    return {key: value for key, value in read_config().items() if key in ("address", "dataset_id", "dataset_name")}


@router.post("/datasets")
def datasets(body: ConnectionInput):
    return fetch_datasets(connection(body))


@router.put("")
def save(body: SelectionInput):
    config = connection(body)
    selected = next((item for item in fetch_datasets(config, body.dataset_id) if item["id"] == body.dataset_id), None)
    if selected is None:
        raise HTTPException(422, "请选择当前 API Key 可访问的产品知识库。")
    config.update(dataset_id=selected["id"], dataset_name=selected["name"])
    raw = json.dumps(config, ensure_ascii=False).encode()
    if os.name == "nt":
        raw = windows_user_data(raw, protect=True)
    with NamedTemporaryFile(dir=DATA, prefix=".ragflow-", delete=False) as file:
        path = Path(file.name)
        try:
            file.write(raw)
            file.close()
            path.replace(config_path())
        finally:
            path.unlink(missing_ok=True)
    return settings()


@router.delete("")
def disconnect():
    config_path().unlink(missing_ok=True)
    return {}


@router.post("/test")
def test(body: TestInput):
    return search_product_knowledge(body.question)


def search_product_knowledge(question: str):
    question = question.strip()
    if not question or len(question) > 500:
        raise HTTPException(422, "请输入 1–500 字的产品检索问题。")
    config = read_config()
    if not config.get("dataset_id"):
        raise HTTPException(422, "请先保存 RAGFlow 知识库。")
    return retrieve(config, question)
