import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  checkWorkbenchPublishStatus, coverMediaType, coverPreviewUrl, getWorkbenchChunk, hasWorkbenchSync, reportWorkbenchProgress, startWorkbenchSync,
} from "../extension/workbench-sync.js";
import { readWechatCreatorAccount, verifyPublisherAccount, withTabEditRetry } from "../extension/workbench-accounts.js";

test("a tab being dragged can recover without retrying other errors", async t => {
  t.mock.method(globalThis, "setTimeout", callback => queueMicrotask(callback));
  let calls = 0;
  assert.equal(await withTabEditRetry(async () => {
    if (++calls < 3) throw new Error("Tabs cannot be edited right now (user may be dragging a tab).");
    return "ready";
  }), "ready");
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(withTabEditRetry(async () => { calls++; throw new Error("No tab with id"); }), /No tab/);
  assert.equal(calls, 1);
});

test("a generic CDN response must have a supported image signature", () => {
  assert.equal(coverMediaType("\xFF\xD8\xFF" + "image"), "image/jpeg");
  assert.equal(coverMediaType("RIFFsizeWEBP"), "image/webp");
  assert.equal(coverMediaType("<html>access denied</html>"), "");
});

test("Douyin can read an upgraded CDN cover URL without allowing unrelated hosts", () => {
  assert.equal(coverPreviewUrl("douyin", "http://p3.douyinpic.com/cover.jpeg").href,
    "https://p3.douyinpic.com/cover.jpeg");
  assert.equal(coverPreviewUrl("douyin", "https://sf3-cdn-tos.douyinstatic.com/cover.jpeg").hostname,
    "sf3-cdn-tos.douyinstatic.com");
  assert.equal(coverPreviewUrl("douyin", "https://p0-creator-media-private.douyin.com/cover.jpeg").hostname,
    "p0-creator-media-private.douyin.com");
  assert.throws(() => coverPreviewUrl("douyin", "https://other.douyin.com/cover.jpeg"), /无法核验/);
  assert.throws(() => coverPreviewUrl("douyin", "https://douyinstatic.com.example.test/cover.jpeg"), /无法核验/);
  assert.throws(() => coverPreviewUrl("douyin", "https://127.0.0.1/cover.jpeg"), /无法核验/);
});

test("WeChat reads only the selected sidebar account and refuses conflicting IDs", t => {
  const origin = "https://channels.weixin.qq.com";
  globalThis.location = new URL(origin);
  const account = id => ({ getClientRects: () => [1], __vue__: { $parent: { $props: {
    finder: { uniqId: id, nickname: "当前账号" },
    finderList: [{ uniqId: "sphother123" }],
  } } } });
  const nodes = [account("sphowner123")];
  globalThis.document = { querySelectorAll: selector => {
    assert.equal(selector, ".common-menu-item.account-info");
    return nodes;
  } };
  t.after(() => { delete globalThis.location; delete globalThis.document; });
  assert.equal(readWechatCreatorAccount(origin)?.id, "sphowner123");
  nodes.push(account("sphother123"));
  assert.equal(readWechatCreatorAccount(origin), null);
});

test("WeChat verifies on the management page when the uploader does not show account ID", async t => {
  let checkedId = "owner";
  const origin = "https://channels.weixin.qq.com";
  const removed = [];
  globalThis.chrome = {
    tabs: {
      get: async id => ({ id, windowId: 3, status: "complete", url: origin + (id === 1 ? "/platform/post/create" : "/platform/post/list") }),
      create: async options => {
        assert.deepEqual(options, { url: origin + "/platform/post/list", active: false, windowId: 3 });
        return { id: 2 };
      },
      remove: async id => { removed.push(id); },
    },
    scripting: { executeScript: async ({ target }) => [{ result: {
      status: "logged_in", id: target.tabId === 2 ? checkedId : "",
    } }] },
  };
  t.after(() => { delete globalThis.chrome; });
  assert.equal(await verifyPublisherAccount(1, "wechat", "owner"), true);
  checkedId = "other";
  assert.equal(await verifyPublisherAccount(1, "wechat", "owner"), false);
  assert.deepEqual(removed, [2, 2]);
});

test("retry readback distinguishes missing work from a failed account check and never dispatches", async (t) => {
  const taskId = "a".repeat(32);
  const attemptId = "b".repeat(32);
  const submittedAt = new Date().toISOString();
  const page = { url: "http://127.0.0.1:8000/maintenance-space", frameId: 0, tab: { windowId: 7 } };
  const patches = [];
  let identity = "owner";
  let rows = [];
  let removed = 0;
  globalThis.chrome = {
    storage: { local: { get: async () => ({}) } },
    tabs: {
      create: async ({ windowId, active }) => {
        assert.equal(windowId, 7);
        assert.equal(active, false);
        return { id: 10 };
      },
      get: async () => ({ id: 10, status: "complete", url: "https://member.bilibili.com/platform/upload-manager/article" }),
      remove: async () => { removed++; },
    },
    scripting: { executeScript: async ({ func }) => [{ result: func.name === "inspectCreatorPage"
      ? { status: "logged_in", id: identity } : rows }] },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (!options.method) return Response.json({ platform: "bilibili", account_id: "owner", title: "test",
      submitted_at: submittedAt, attempt_id: attemptId });
    assert.equal(options.method, "PATCH");
    patches.push({ url, body: JSON.parse(options.body) });
    return Response.json({ ok: true });
  });

  assert.equal((await checkWorkbenchPublishStatus(taskId, page)).pending, true);
  assert.equal(patches.at(-1).body.completed, true);
  assert.equal(patches.at(-1).body.attempt_id, attemptId);
  identity = "wrong-account";
  await assert.rejects(checkWorkbenchPublishStatus(taskId, page), /未能核对绑定账号/);
  assert.equal(patches.at(-1).body.completed, false);
  identity = "owner";
  rows = [{ title: "test", id: "BV1234567890", status: "published", time: Date.parse(submittedAt) }];
  assert.equal((await checkWorkbenchPublishStatus(taskId, page)).pending, false);
  assert.match(patches.at(-1).url, /extension-publish-status$/);
  assert.equal(patches.at(-1).body.work_id, "BV1234567890");
  assert.equal(removed, 3);
});

test("Douyin and WeChat synchronize independently in one account window", async (t) => {
  const douyinId = "a".repeat(32);
  const wechatId = "b".repeat(32);
  const asset = { id: "c".repeat(32), filename: "video.mp4", size: 100 };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const taskId = url.split("/").at(-2);
    if (options.method === "POST") {
      const platform = taskId === douyinId ? "douyin" : "wechat";
      assert.equal(options.headers["X-Zolytech-Platform"], platform);
      assert.equal(options.headers["X-Zolytech-Douyin-Landscape-Cover"], "1");
      const media = platform === "douyin" ? {
        cover: { id: "d".repeat(32), filename: "cover-4x3.png", size: 4, type: "image/png" },
        cover_orientation: "landscape",
      } : {};
      return Response.json({ platform, asset, attempt_id: taskId, ...media });
    }
    requests.push(JSON.parse(options.body));
    return Response.json({ ok: true });
  });
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  t.after(() => { delete globalThis.chrome; });
  const page = { url: "http://127.0.0.1:8000/", frameId: 0 };
  const releases = new Map();
  const run = (task, platformId, { setTarget }) => new Promise(resolve => {
    if (platformId === "douyin") assert.equal(task.coverOrientation, "landscape");
    setTarget(platformId === "douyin" ? 10 : 11, 0);
    releases.set(task.workbenchAttempt, resolve);
  });

  await startWorkbenchSync(wechatId, page, run, "wechat");
  await assert.rejects(startWorkbenchSync(wechatId, page, run, "wechat"), /已有平台正在同步/);
  await assert.rejects(startWorkbenchSync(wechatId, page, run), /已有平台正在同步/);
  await startWorkbenchSync(douyinId, page, run, "douyin");
  assert.equal(releases.size, 2);

  const patch = { status: "filling", message: "正在填写标题" };
  await assert.rejects(reportWorkbenchProgress(douyinId, patch, { tab: { id: 11 }, frameId: 0 }), /无法读取/);
  await reportWorkbenchProgress(douyinId, patch, { tab: { id: 10 }, frameId: 0 });
  releases.get(douyinId)({ message: "已填好抖音" });
  await setImmediate();
  assert.equal(hasWorkbenchSync(), true);
  releases.get(wechatId)({ message: "已填好视频号" });
  await setImmediate();
  assert.equal(hasWorkbenchSync(), false);
  assert.deepEqual(requests.map(({ attempt_id, status, message }) => [attempt_id, status, message]), [
    [douyinId, "syncing", "正在填写标题"],
    [douyinId, "ready", "已填好抖音"],
    [wechatId, "ready", "已填好视频号"],
  ]);
});

test("sends the selected cover and topics to the adapter without publishing when the cover was rejected", async (t) => {
  const taskId = "a".repeat(32);
  const video = { id: "b".repeat(32), filename: "video.mp4", size: 30 };
  const cover = { id: "c".repeat(32), filename: "cover.png", size: 4, type: "image/png" };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(url);
    if (url.endsWith("/covers/" + cover.id)) {
      assert.equal(options.headers.Range, "bytes=0-3");
      return new Response(Uint8Array.from([1, 2, 3, 4]), {
        status: 206, headers: { "Content-Range": "bytes 0-3/4" },
      });
    }
    if (options.method === "POST") {
      assert.equal(options.headers["X-Zolytech-Media"], "1");
      return Response.json({
        platform: "xiaohongshu", asset: video, cover, tags: ["床垫设备"], attempt_id: taskId,
        publish_mode: "automatic", publish_account_id: "test", description: "现场试机",
      });
    }
    const result = JSON.parse(options.body);
    assert.equal(result.status, "cover_pending");
    assert.match(result.message, /封面待确认/);
    assert.match(result.message, /封面未保存/);
    return Response.json({ ok: true });
  });
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  t.after(() => { delete globalThis.chrome; });
  const workbench = { url: "http://127.0.0.1:8000/", frameId: 0 };
  let checked = false;
  const run = async (task, platformId, { setTarget }) => {
    setTarget(10, 0);
    assert.equal(task.cover.name, cover.filename);
    assert.equal(task.cover.type, "image/png");
    assert.equal(task.publishDescription, "现场试机\n#床垫设备");
    const bytes = await getWorkbenchChunk(taskId, 0, { tab: { id: 10 }, frameId: 0 }, "cover");
    assert.equal(bytes.chunk, "AQIDBA==");
    checked = true;
    return { warnings: ["封面未保存"], topicResults: [{ tag: "床垫设备", linked: true }] };
  };
  await startWorkbenchSync(taskId, workbench, run, "xiaohongshu");
  await setImmediate();
  assert.equal(checked, true);
  assert.equal(hasWorkbenchSync(), false);
  assert.equal(requests.some(url => url.endsWith("/dispatch")), false);
});

for (const [platform, name, header] of [
  ["xiaohongshu", "小红书", "X-Zolytech-Xhs-Topics"],
  ["douyin", "抖音", "X-Zolytech-Douyin-Topics"],
]) test(`${platform} stops automatic publishing when a selected topic is still unlinked`, async (t) => {
  const taskId = "a".repeat(32);
  const requests = [];
  const results = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(url);
    if (options.method === "POST") {
      assert.equal(options.headers[header], "1");
      return Response.json({
        platform, asset: { id: "b".repeat(32), filename: "video.mp4", size: 30 },
        tags: ["床垫", "拉手机"], attempt_id: taskId, publish_mode: "automatic", publish_account_id: "test",
      });
    }
    results.push(JSON.parse(options.body));
    return Response.json({ ok: true });
  });
  globalThis.chrome = { storage: { local: { get: async () => ({}) } } };
  t.after(() => { delete globalThis.chrome; });
  const workbench = { url: "http://127.0.0.1:8000/", frameId: 0 };
  await startWorkbenchSync(taskId, workbench, async () => ({
    topicResults: [{ tag: "床垫", linked: true }, { tag: "拉手机", linked: false }],
  }), platform);
  await setImmediate();
  assert.equal(results[0].status, "ready");
  assert.ok(results[0].message.includes(name + "发布页"));
  assert.match(results[0].message, /已关联：#床垫。 待选择：#拉手机。/);
  assert.equal(requests.some(url => url.endsWith("/dispatch")), false);
});

for (const platform of ["douyin", "bilibili", "wechat"]) test(`${platform} waits for cover confirmation instead of dispatching with a missing proof`, async t => {
  const taskId = "a".repeat(32);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([url, options.method, options.body && JSON.parse(options.body)]);
    if (options.method === "POST") return Response.json({ platform, attempt_id: taskId,
      asset: { id: "b".repeat(32), filename: "video.mp4", size: 2 },
      cover: { id: "c".repeat(32), filename: "cover.jpg", size: 2 }, publish_mode: "automatic", publish_account_id: "owner" });
    return Response.json({ ok: true });
  });
  globalThis.chrome = { storage: { local: { get: async () => ({}) } }, alarms: { create: async () => {} } };
  t.after(() => { delete globalThis.chrome; });
  await startWorkbenchSync(taskId, { url: "http://127.0.0.1:8000/", frameId: 0 }, async () => ({}), platform);
  await setImmediate();
  assert.equal(requests.some(([url]) => url.endsWith("/dispatch")), false);
  assert.equal(requests.find(([, method]) => method === "PATCH")[2].status, "cover_pending");
});
