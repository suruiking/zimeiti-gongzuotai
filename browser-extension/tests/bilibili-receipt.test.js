import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { observeBilibiliSubmission, takeBilibiliSubmissionReceipt } from "../extension/bilibili-receipt.js";
import { inspectPlatformVideo, publishPlatformVideo } from "../extension/platform-video-publish.js";

test("Bilibili distinguishes missing tags and refuses a changed partition before clicking", async () => {
  const node = innerText => ({ innerText, getClientRects: () => [1], closest: () => null, getAttribute: () => null });
  const category = node("分区 科技");
  const fields = {
    ".file-item-content-text": [{ ...node(""), querySelector: selector =>
      node(selector === ".title-text" ? "sample" : "上传完成") }],
    'input[placeholder*="创作声明"]': [{ ...node(""), value: "内容含营销信息" }],
    'input[placeholder="请输入稿件标题"]': [{ ...node(""), value: "测试标题" }],
    ".ql-editor[contenteditable]": [node("简介")],
    ".video-human-type": [category],
    ".submit-actions .submit-add": [node("立即投稿")],
  };
  const inspect = runInNewContext("(" + inspectPlatformVideo.toString() + ")", {
    location: new URL("https://member.bilibili.com/platform/upload/video/frame"),
    window: { __zolytechVideoUpload: { attempt: "a", filename: "sample.mp4" } },
    document: { querySelectorAll: selector => fields[selector] || [] },
    getComputedStyle: () => ({ visibility: "visible" }), crypto,
  });
  const input = { platform: "bilibili", title: "测试标题", description: "简介", filename: "sample.mp4", attemptId: "a" };
  assert.match((await inspect(input)).reason, /标签未就绪/);
  fields[".tag-pre-wrp .label-item-v2-container"] = [node("设备")];
  assert.match((await inspect({ ...input, topics: ["其他"] })).reason, /标签未就绪/);
  const { editor } = await inspect({ ...input, topics: ["设备"] });
  assert.ok(editor);
  category.innerText = "分区 音乐";
  assert.equal((await inspect({ ...input, editor, click: true })).notClicked, true);
});

for (const [timing, code, expected] of [
  [1767249900, 0, { workId: "BV1234567890", timingMatches: true }],
  [0, 0, { workId: "BV1234567890", timingMatches: false }],
  [1767249900, 20, { officialMessage: "平台拒绝本次投稿" }],
]) test("Bilibili reads the native submission result without sending a second request: " + JSON.stringify(expected), async () => {
  const calls = [];
  const nativeFetch = async (url, options) => {
    calls.push([url, options.body]);
    return Response.json({code, message: "平台拒绝本次投稿", data: { bvid: "BV1234567890" }});
  };
  const window = { fetch: nativeFetch };
  const context = { window, document: { querySelector: () => null }, URL, Request, XMLHttpRequest: class { open() {} send() {} }, setTimeout, clearTimeout,
    location: new URL("https://member.bilibili.com/platform/upload/video/frame") };
  const set = runInNewContext("(" + observeBilibiliSubmission + ")", context);
  const read = runInNewContext("(" + takeBilibiliSubmissionReceipt + ")", context);
  assert.equal(set("attempt", "本轮稿件", new Date(1767249900 * 1000).toISOString()), true);
  const url = new URL("/x/vu/web/add/v3", context.location);
  await window.fetch(url, { method: "POST", body: JSON.stringify({title: "其他稿件", dtime: timing}) });
  const response = await window.fetch(url, { method: "POST", body: JSON.stringify({title: "本轮稿件", dtime: timing}) });
  assert.equal((await response.json()).code, code);
  assert.deepEqual(JSON.parse(JSON.stringify(await read("attempt"))), expected);
  assert.equal(calls.length, 2);
  assert.equal(window.fetch, nativeFetch);
  assert.equal(window.__zolytechBilibiliReceipt, undefined);
});

test("Bilibili surfaces a native daily quota rejection without replaying the submission", async () => {
  const message = "非正式会员单日只能投递五个稿件，赶紧去答题转正吧";
  const calls = [];
  const nativeReport = (...args) => calls.push(args);
  const task = { archive: { title: "预约稿" }, submitReport: nativeReport };
  const context = {
    window: { fetch: () => assert.fail("observer must not submit") },
    document: { querySelector: () => ({ __vue__: { $taskConfig: { get: () => task } } }) },
    URL, Request, XMLHttpRequest: class { open() {} send() {} }, setTimeout, clearTimeout,
    location: new URL("https://member.bilibili.com/platform/upload/video/frame"),
  };
  const set = runInNewContext("(" + observeBilibiliSubmission + ")", context);
  const read = runInNewContext("(" + takeBilibiliSubmissionReceipt + ")", context);
  assert.equal(set("attempt", "预约稿", "2026-12-24T10:05:00Z"), true);
  task.submitReport("end", "submit_error", { extends: { error: "旧状态" } });
  task.submitReport("start", "click_submit");
  task.submitReport("end", "submit_error", { extends: { error: message } });
  assert.equal((await read("attempt")).officialMessage, message);
  assert.equal(calls.length, 3);
  assert.equal(task.submitReport, nativeReport);
});

test("Bilibili communicates an official refusal to the workbench after a single dispatch", async t => {
  const message = "非正式会员单日只能投递五个稿件，赶紧去答题转正吧";
  let clicks = 0;
  let dispatches = 0;
  globalThis.chrome = {
    tabs: { get: async () => ({ id: 4, status: "complete", url: "https://member.bilibili.com/platform/upload/video/frame" }) },
    scripting: { executeScript: async ({ func, args }) => {
      if (func.name === "observeBilibiliSubmission") return [{ result: true }];
      if (func.name === "takeBilibiliSubmissionReceipt") return [{ result: { officialMessage: message } }];
      if (func.name === "inspectCreatorPage") return [{ result: { status: "logged_in", id: "bound" } }];
      assert.equal(func.name, "inspectPlatformVideo");
      if (!args[0].click) return [{ result: { editor: "this-video" } }];
      clicks++;
      return [{ result: null }];
    } },
  };
  t.after(() => { delete globalThis.chrome; });
  const result = await publishPlatformVideo({ tabId: 4, frameId: 0, data: { platform: "bilibili" }, uploadStarted: true },
    { title: "稿件", video: { name: "video.mp4" }, workbenchAttempt: "attempt", publishAccountId: "bound" },
    async () => { dispatches++; });
  assert.equal(result.status, "ready");
  assert.equal(result.platformRejected, true);
  assert.match(result.message, /未受理投稿/);
  assert.ok(result.message.endsWith(message));
  assert.deepEqual([dispatches, clicks], [1, 1]);
});

test("Bilibili matches an immediate post without a native receipt only after a fresh, unique management result", async t => {
  const url = "https://member.bilibili.com/platform/upload-manager/article";
  let clicks = 0;
  let rows = [];
  globalThis.chrome = {
    tabs: {
      create: async () => ({ id: 5 }),
      get: async () => ({ status: "complete", url }),
      remove: async () => {},
    },
    scripting: { executeScript: async ({ func, args }) => {
      if (func.name === "observeBilibiliSubmission") return [{ result: true }];
      if (func.name === "takeBilibiliSubmissionReceipt") return [{ result: null }];
      if (func.name === "inspectCreatorPage") return [{ result: { status: "logged_in", id: "bound" } }];
      if (func.name === "readWorkRows") return [{ result: rows }];
      assert.equal(func.name, "inspectPlatformVideo");
      if (!args[0].click) return [{ result: { editor: "this-video" } }];
      clicks++;
      return [{ result: null }];
    } },
  };
  t.after(() => { delete globalThis.chrome; });
  const editor = { tabId: 4, frameId: 0, data: { platform: "bilibili" }, uploadStarted: true };
  const task = { title: "稿件", video: { name: "video.mp4" }, workbenchAttempt: "attempt", publishAccountId: "bound" };
  const now = Date.now();
  const fresh = { id: "BV1234567890", title: task.title, status: "published", time: now, created_at: now };
  const old = { ...fresh, id: "BV1234567891", time: now - 120000, created_at: now - 120000 };
  rows = [old, fresh];
  const accepted = await publishPlatformVideo(editor, task, async () => {});
  assert.equal(accepted.status, "submitted");
  assert.equal(accepted.work_id, fresh.id);
  assert.equal(clicks, 1);

  rows = [old];
  assert.equal((await publishPlatformVideo(editor, task, async () => {})).status, "uncertain");
  rows = [fresh, { ...fresh, id: "BV1234567892" }];
  assert.equal((await publishPlatformVideo(editor, task, async () => {})).status, "uncertain");
  assert.equal(clicks, 3);
});
