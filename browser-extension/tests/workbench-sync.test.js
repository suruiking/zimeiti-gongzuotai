import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  checkWorkbenchPublishStatus, checkWorkbenchTarget, coverMediaType, coverPreviewUrl, getWorkbenchChunk, hasWorkbenchSync, reportWorkbenchProgress, startWorkbenchSync,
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
  assert.equal(patches.at(-1).body.completed, false);
  rows = [{ title: "unrelated", id: "BV1111111111" }];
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
  assert.equal(removed, 4);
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

  const activated = [];
  chrome.tabs = { update: async id => activated.push(id) };
  const patch = { status: "filling", message: "正在填写标题", enterEditor: true };
  await assert.rejects(reportWorkbenchProgress(douyinId, patch, { tab: { id: 11 }, frameId: 0 }), /无法读取/);
  await reportWorkbenchProgress(douyinId, patch, { tab: { id: 10 }, frameId: 0 });
  const waiting = reportWorkbenchProgress(wechatId, patch, { tab: { id: 11 }, frameId: 0 });
  await setImmediate();
  assert.deepEqual(activated, [10]);
  releases.get(douyinId)({ message: "已填好抖音" });
  await waiting;
  assert.deepEqual(activated, [10, 11]);
  const sender = { tab: { id: 11 }, frameId: 0 };
  const session = checkWorkbenchTarget(wechatId, sender);
  session.uploadStarted = true;
  await reportWorkbenchProgress(wechatId, { handoffWaiting: true }, sender);
  assert.equal(session.editorTurn, null);
  // The later acknowledgement is idempotent; the cover phase can rejoin.
  await reportWorkbenchProgress(wechatId, { videoAccepted: true }, sender);
  assert.equal(session.editorTurn, null);
  await reportWorkbenchProgress(wechatId, { enterEditor: true }, sender);
  assert.deepEqual(activated, [10, 11, 11]);
  await setImmediate();
  assert.equal(hasWorkbenchSync(), true);
  releases.get(wechatId)({ message: "已填好视频号" });
  await setImmediate();
  assert.equal(hasWorkbenchSync(), false);
  assert.deepEqual(requests.map(({ attempt_id, status, message }) => [attempt_id, status, message]), [
    [douyinId, "syncing", "正在等待其他平台完成封面和表单设置"],
    [douyinId, "syncing", "正在填写标题"],
    [wechatId, "syncing", "正在等待其他平台完成封面和表单设置"],
    [douyinId, "cover_pending", "封面待确认。请打开原发布页核对实际封面。"],
    [wechatId, "syncing", "正在填写标题"],
    [wechatId, "syncing", "正在等待其他平台完成封面和表单设置"],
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

for (const outcome of ["immediate", "scheduled", "declaration rejected"]) {
  test(`Bilibili manual ${outcome} sync fills the declaration and never submits`, async t => {
    const taskId = "a".repeat(32);
    const declaration = "内容含营销信息";
    const scheduled = outcome === "scheduled";
    const editorActions = [];
    let result;
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(url.endsWith("/dispatch"), false);
      if (options.method === "POST") {
        assert.equal(options.headers["X-Zolytech-Bilibili-Manual-Declaration"], "1");
        return Response.json({ platform: "bilibili", attempt_id: taskId, publish_mode: "manual",
          publish_account_id: "owner", bilibili_declaration: declaration,
          ...(scheduled ? { native_schedule_at: "2026-12-24T12:35:00+08:00" } : {}),
          asset: { id: "b".repeat(32), filename: "video.mp4", size: 2 } });
      }
      result = JSON.parse(options.body);
      return Response.json({ ok: true });
    });
    globalThis.chrome = {
      storage: { local: { get: async () => ({}) } },
      scripting: { executeScript: async ({ target, func, args }) => {
        assert.deepEqual(target, { tabId: 10, frameIds: [0] });
        if (func.name === "inspectOfficialEditor") return [{ result: { editor: true } }];
        editorActions.push(func.name);
        if (func.name === "configurePlatformSchedule") {
          assert.equal(args[0], "bilibili");
          return [{ result: true }];
        }
        assert.equal(func.name, "configureBilibiliDeclaration");
        assert.deepEqual(args, [declaration]);
        return [{ result: outcome !== "declaration rejected" }];
      } },
    };
    t.after(() => { delete globalThis.chrome; });
    const run = async (task, _, { setTarget }) => {
      assert.equal(task.publishAccountId, "");
      setTarget(10, 0);
      return {};
    };
    await startWorkbenchSync(taskId, { url: "http://127.0.0.1:8000/", frameId: 0 }, run, "bilibili");
    await setImmediate();
    assert.deepEqual(editorActions, scheduled
      ? ["configurePlatformSchedule", "configureBilibiliDeclaration"] : ["configureBilibiliDeclaration"]);
    assert.equal(result.status, "ready");
    assert.match(result.message, outcome === "declaration rejected" ? /创作声明未填好/ : /创作声明已填好/);
  });
}

test("WeChat automatic publish carries both custom covers through the final inspection", async t => {
  const taskId = "a".repeat(32);
  const requests = [];
  const inspections = [];
  const resumed = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push([url, options.method, options.body && JSON.parse(options.body)]);
    if (options.method === "POST" && !url.endsWith("/dispatch")) {
      assert.equal(options.headers["X-Zolytech-Wechat-Cover-Verify"], "1");
      return Response.json({
      platform: "wechat", attempt_id: taskId, title: "测试标题", description: "测试正文",
      asset: { id: "b".repeat(32), filename: "video.mp4", size: 2 },
      cover: { id: "c".repeat(32), filename: "cover.jpg", size: 2 },
      secondary_cover: { id: "d".repeat(32), filename: "share.jpg", size: 2 },
      cover_target: "wechat_profile", cover_orientation: "portrait", publish_mode: "automatic", publish_account_id: "owner",
      });
    }
    return Response.json({ ok: true });
  });
  globalThis.chrome = {
    storage: { local: { get: async () => ({}) } },
    tabs: {
      get: async id => ({ id, status: "complete", url: "https://channels.weixin.qq.com/platform/post/create" }),
      update: async (id, options) => {
        resumed.push([id, options.active]);
        return { id };
      },
    },
    scripting: { executeScript: async ({ func, args }) => {
      if (func.name !== "inspectPlatformVideo") return [{ result: { status: "logged_in", id: "owner" } }];
      inspections.push(args[0]);
      assert.equal(args[0].coverId, "c".repeat(32));
      assert.equal(args[0].secondaryCoverId, "d".repeat(32));
      assert.equal(args[0].coverTarget, "wechat_profile");
      assert.equal(args[0].coverProof.signature, "profile");
      assert.equal(args[0].secondaryCoverProof.signature, "share");
      if (!args[0].click) return [{ result: { editor: "editor" } }];
      assert.ok(requests.some(([url]) => url.endsWith("/dispatch")));
      return [{ result: { accepted: true, receipts: [] } }];
    } },
  };
  t.after(() => { delete globalThis.chrome; });
  const run = async (task, _, { setTarget }) => {
    assert.equal(task.cover.id, "c".repeat(32));
    assert.equal(task.secondaryCover.id, "d".repeat(32));
    assert.equal(task.coverTarget, "wechat_profile");
    setTarget(10, 0);
    checkWorkbenchTarget(taskId, { tab: { id: 10 }, frameId: 0 }).uploadStarted = true;
    const sender = { tab: { id: 10 }, frameId: 0 };
    await reportWorkbenchProgress(taskId, { resumePreview: true }, sender);
    await reportWorkbenchProgress(taskId, { resumePreview: true }, sender);
    assert.deepEqual(resumed, [[10, true]]);
    return { coverProof: { kind: "image", signature: "profile" }, secondaryCoverProof: { kind: "image", signature: "share" } };
  };
  await startWorkbenchSync(taskId, { url: "http://127.0.0.1:8000/", frameId: 0 }, run, "wechat");
  await setImmediate();
  assert.deepEqual(inspections.map(item => item.click), [false, true]);
  const result = requests.find(([, method]) => method === "PATCH")[2];
  assert.equal(result.status, "submitted");
});
