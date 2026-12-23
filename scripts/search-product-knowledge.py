"""Query the same read-only product tool from an external agent."""

import json
import sys
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener


def main():
    try:
        payload = json.loads(sys.stdin.buffer.read(4096))
        query = payload.get("query") if isinstance(payload, dict) else None
        if not isinstance(query, str) or not 1 <= len(query.strip()) <= 500:
            raise ValueError
    except ValueError:
        print(json.dumps({"status": "error", "message": "Expected JSON with a nonempty query of at most 500 characters."}))
        return 2

    request = Request(
        "http://127.0.0.1:8000/api/customer-service/ragflow/test",
        data=json.dumps({"question": query.strip()}).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with build_opener(ProxyHandler({})).open(request, timeout=12) as response:
            sources = json.load(response)
    except HTTPError as error:
        print(json.dumps({"status": "error", "message": f"Workbench rejected retrieval (HTTP {error.code})."}))
        return 1
    except (URLError, OSError, ValueError):
        print(json.dumps({"status": "error", "message": "Cannot read retrieval results from Workbench."}))
        return 1
    print(json.dumps({"status": "matched" if sources else "no_match", "sources": sources}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
