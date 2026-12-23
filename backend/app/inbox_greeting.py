import re

GREETING = re.compile(r"(?:你好|您好|哈喽|嗨|早上好|下午好|晚上好|hello|hi|hey)[！!。．.？?\s]*", re.IGNORECASE)


def new_greeting(previous: dict, current: dict, now_ms: int) -> dict | None:
    account = current.get("account")
    if not account or account != previous.get("account") or not current.get("binding"):
        return None
    old = previous.get("history") or {}
    new = current.get("history") or {}
    conversation = new.get("conversation") or {}
    conversation_id = conversation.get("id")
    if (not conversation_id or (old.get("conversation") or {}).get("id") != conversation_id
            or any(history.get("status") != "loaded" or not history.get("model_verified") for history in (old, new))):
        return None
    before = old.get("messages") or []
    after = new.get("messages") or []
    if not after or (before and (len(after) < 2 or not before[-1].get("id")
                                 or after[-2].get("id") != before[-1]["id"])) or (not before and len(after) != 1):
        return None
    last = after[-1]
    timestamp = last.get("created_at_ms")
    if (not last.get("id") or last.get("kind") != "message" or last.get("direction") != "inbound"
            or not isinstance(timestamp, int) or not 0 <= now_ms - timestamp <= 15000
            or not GREETING.fullmatch(last.get("text", "").strip())):
        return None
    return {"account": account, "conversation_id": conversation_id, "binding": current["binding"],
            "expected_inbound_id": last["id"], "timestamp": timestamp}
