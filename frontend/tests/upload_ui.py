"""Offline browser smoke test. Build the frontend and install Python Playwright first."""
import json
import os
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID
from playwright.sync_api import expect, sync_playwright

DIST = Path(__file__).resolve().parents[1] / "dist"
ORIGIN = "http://127.0.0.1:5173"
calls, errors, blocked, receipts = [], [], [], {}
clips = [{"name": name + ".mp4", "mimeType": "video/mp4", "buffer": b"0000ftypisom" + name.encode()}
         for name in ("A", "B", "C", "D", "E", "F", "recovered")]


def respond(route):
    req = route.request
    path = urlsplit(req.url).path
    if not req.url.startswith(ORIGIN + "/"):
        blocked.append(req.url)
        return route.abort()
    if path == "/api/assets" and req.method == "POST":
        key = req.headers.get("idempotency-key")
        clip = next(c for c in clips if c["name"].encode() in req.post_data_buffer)
        name = clip["name"]
        calls.append((name, key))
        if name == "recovered.mp4":
            receipts[key] = {"id": "7" * 32, "filename": name, "size": len(clip["buffer"]), "sha256": "8" * 64}
            return route.abort("connectionreset")
        if name in ("B.mp4", "D.mp4") and sum(n == name for n, _ in calls) == 1:
            return route.abort("connectionreset")
        return route.fulfill(status=201, json={"id": name[0].lower() * 32, "filename": name, "size": len(clip["buffer"])})
    if req.method != "GET":
        blocked.append(req.method + " " + path)
        return route.abort()
    if path.startswith("/api/assets/by-request/") and path.rsplit("/", 1)[-1] in receipts:
        return route.fulfill(json=receipts[path.rsplit("/", 1)[-1]])
    if path.startswith("/api/assets/"):
        return route.fulfill(status=404, json={"detail": "离线测试"})
    if path.startswith("/api/"):
        return route.fulfill(json=[])
    asset = DIST / (path.lstrip("/") or "index.html")
    if asset.is_file() and asset.resolve().is_relative_to(DIST):
        return route.fulfill(path=asset, content_type={".js": "application/javascript", ".css": "text/css",
                                                      ".html": "text/html"}.get(asset.suffix, "image/png"))
    return route.fulfill(status=404, body="")


def run():
    assert (DIST / "index.html").is_file(), "请先运行 npm run build"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("MELLOW_BROWSER") or None, headless=True)
        try:
            page = browser.new_page(service_workers="block", viewport={"width": 1280, "height": 820})
            page.route("**/*", respond)
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.goto(ORIGIN + "/#compose")
            add = page.locator('input[accept*="mp4"][multiple]')
            replace = page.locator('input[accept*="mp4"]:not([multiple])')
            queue = page.get_by_role("group", name="待发布视频")
            retry = page.get_by_role("button", name="仅重试失败的 1 条")
            add.set_input_files(clips[:3])
            expect(queue.locator("button")).to_have_count(2)
            expect(retry).to_be_visible()
            assert [n for n, _ in calls] == ["A.mp4", "B.mp4", "C.mp4"]
            retry.click()
            expect(queue.locator("button")).to_have_count(3)
            assert calls[3] == calls[1] and len({UUID(key) for _, key in calls}) == 3
            expect(retry).to_have_count(0)

            replace.set_input_files(clips[3])
            expect(retry).to_be_visible()
            queue.get_by_text("C.mp4").click()
            expect(page.locator(".file-info strong")).to_have_text("C.mp4")
            retry.click()
            expect(queue.locator("button")).to_have_count(4)
            expect(page.locator(".file-info strong")).to_have_text("C.mp4")
            assert calls[4] == calls[5]
            expect(queue.get_by_text("A.mp4")).to_be_visible()

            page.evaluate("""() => {
              window.saveItem = Storage.prototype.setItem
              Storage.prototype.setItem = () => { throw new Error('quota') }
            }""")
            add.set_input_files(clips[4])
            expect(page.get_by_text("草稿暂未保存在浏览器", exact=False)).to_be_visible()
            expect(queue.locator("button")).to_have_count(5)
            expect(retry).to_have_count(0)
            page.evaluate("() => { Storage.prototype.setItem = window.saveItem }")
            page.get_by_role("button", name="重新保存草稿").click()
            assert len(json.loads(page.evaluate("localStorage.getItem('publish-draft')"))["otherVideos"]) == 4
            page.reload()
            expect(queue.locator("button")).to_have_count(5)
            replace.set_input_files(clips[5])
            expect(page.locator(".file-info strong")).to_have_text("F.mp4")
            expect(page.get_by_text("已更换视频", exact=False)).to_be_visible()
            assert len(calls) == 8 and not blocked and not errors, (calls, blocked, errors)
            add.set_input_files({"name": "empty.mp4", "buffer": b"", "mimeType": "video/mp4"})
            expect(page.get_by_text("有效 MP4 视频", exact=False)).to_be_visible()
            expect(retry).to_have_count(0)
            assert len(calls) == 8
            add.set_input_files(clips[6])
            expect(retry).to_be_visible()
            page.reload()
            recover = page.get_by_role("button", name="查找上次上传的 1 条视频")
            expect(recover).to_be_visible()
            recover.click()
            expect(queue.get_by_text("recovered.mp4")).to_be_visible()
            expect(queue.locator("button")).to_have_count(6)
            page.reload()
            expect(recover).to_have_count(0)
            expect(queue.locator("button")).to_have_count(6)
            assert len(calls) == 9 and not blocked and not errors, (calls, blocked, errors)
            print("upload UI passed: selective retry, switched draft, storage failure, reload, replacement, invalid file, lost receipt")
        finally:
            browser.close()


if __name__ == "__main__":
    run()
