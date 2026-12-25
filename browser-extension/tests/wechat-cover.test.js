import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { configurePlatformSchedule, inspectPlatformVideo } from "../extension/platform-video-publish.js";

const adapter = readFileSync(new URL("../extension/content/adapters/wechat-channels.js", import.meta.url), "utf8");

test("WeChat uses the video uploader and stops before filling copy when the site has not accepted the file", async () => {
  const file = { name: "video.mp4" };
  let polls = 0;
  const input = { isConnected: true, accept: "video/mp4,video/x-m4v,video/*" };
  const imageInput = { accept: "image/png" };
  const root = {
    querySelectorAll(selector) {
      if (selector.includes(".ant-upload")) return [++polls === 1 ? { ...input } : input, imageInput];
      return [];
    },
  };
  const window = {};
  const document = { querySelector: () => ({ shadowRoot: root }) };
  let now = 0;
  runInNewContext(adapter, { window, document, Date: { now: () => now } });
  let uploads = 0;
  const steps = [];
  const result = window.ShortVideoPublisherAdapters.wechatChannels(
    { workbenchAttempt: "attempt", title: "测试短标题", description: "测试文案" },
    { updateStatus: async patch => steps.push(patch), getFile: async () => file },
    {
      findFieldByPlaceholder: () => ({ value: "" }),
      uploadFile: async (selected, options) => {
        assert.equal(steps.at(-1).enterEditor, true);
        assert.equal(selected, file);
        assert.equal(polls, 3);
        assert.equal(options.findInput(), input);
        uploads++;
      },
      waitFor: async (read, options) => {
        for (let n = 0; n < 3; n++) {
          if (await read()) return true;
          now += 16000;
        }
        throw new Error(options.message);
      },
      setTextNearLabel: async () => assert.fail("the blank editor must not be filled"),
    },
  );
  await assert.rejects(result, /视频号未显示已接收视频/);
  assert.equal(uploads, 1);
  assert.ok(!steps.some(step => step.videoAccepted));
  assert.equal(steps.filter(step => step.handoffWaiting).length, 1);
});

test("WeChat reopens the native time picker after either column saves", async () => {
  let dateOpen = false, timeOpen = false;
  const shown = { getClientRects: () => [{}] };
  const date = { ...shown, value: "2026-12-24 09:05:00", blur() {}, focus() { dateOpen = true; }, click() { dateOpen = true; } };
  const time = { ...shown, blur() {}, focus() { timeOpen = true; }, click() { timeOpen = true; } };
  const radio = { ...shown, innerText: "定时", querySelector: () => ({}) };
  const changes = [];
  function option(unit, label) {
    return { ...shown, innerText: label, click() {
      changes.push(unit);
      date.value = unit === "hour" ? "2026-12-24 17:05:00" : "2026-12-24 17:30:00";
      dateOpen = timeOpen = false;
    } };
  }
  const root = { querySelector: () => null, querySelectorAll(selector) {
    if (selector === '.weui-desktop-radio-group label') return [radio];
    if (selector.includes("请选择发表时间")) return [date];
    if (selector.includes("请选择时间")) return dateOpen ? [time] : [];
    if (selector.includes("__panel__hd")) return dateOpen ? [{ ...shown, innerText: "2026 年 12 月" }] : [];
    if (selector.includes("__panel_day")) return dateOpen ? [shown] : [];
    if (selector.endsWith("__time__hour") || selector.endsWith("__time__minute")) return timeOpen ? [shown] : [];
    if (selector.includes("__time__hour li")) return timeOpen ? [option("hour", "17时")] : [];
    if (selector.includes("__time__minute li")) return timeOpen ? [option("minute", "30分")] : [];
    return [];
  } };
  const fill = runInNewContext("(" + configurePlatformSchedule + ")", {
    location: new URL("https://channels.weixin.qq.com/platform/post/create"),
    document: { querySelector: () => ({ shadowRoot: root }), body: { click() {} } },
    setTimeout: fn => { fn(); },
  });
  assert.equal(await fill("wechat", { date: "2026-12-24", year: "2026", month: "12", day: "24",
    hour: "17", minute: "30", time: "17:30" }), true);
  assert.deepEqual(changes, ["hour", "minute"]);
});

test("WeChat waits for the upload button to enable in the original shadow editor", async () => {
  const visible = { getClientRects: () => [{}], closest: () => null };
  const button = { ...visible, innerText: "发表", className: "weui-desktop-btn_disabled", getAttribute: () => null };
  const uploadPanel = { ...visible, innerText: "" };
  const root = {
    querySelectorAll(selector) {
      const fields = {
        'input[placeholder*="填写短标题"]': [{ ...visible, value: "测试标题" }],
        ".post-desc-box .input-editor[contenteditable]": [{ ...visible, innerText: "测试正文" }],
        ".form-btns button.weui-desktop-btn_primary": [button],
        ".video-content video": [{ ...visible, readyState: 1, duration: 8, src: "blob:video" }],
        ".video-content, .video-uploading": [uploadPanel],
        ".weui-desktop-radio-group input:checked": [{ ...visible, closest: selector => selector === "label" ? { innerText: "不定时" } : null }],
      };
      return fields[selector] ?? [];
    },
    querySelector: () => ({ innerText: "视频描述 发表" }),
  };
  const upload = { attempt: "attempt", filename: "video.mp4", root };
  const check = runInNewContext(`(${inspectPlatformVideo.toString()})`, {
    document: { querySelector: () => ({ shadowRoot: root }) },
    window: { __zolytechVideoUpload: upload },
    location: new URL("https://channels.weixin.qq.com/platform/post/create"),
    getComputedStyle: () => ({ visibility: "visible" }),
    crypto: { randomUUID: () => "editor" },
  });
  const args = { platform: "wechat", title: "测试标题", description: "测试正文", filename: "video.mp4", attemptId: "attempt", click: false };
  assert.equal((await check(args)).waiting, true);
  button.className = "weui-desktop-btn_primary";
  uploadPanel.innerText = "取消上传";
  assert.equal((await check(args)).waiting, true);
  uploadPanel.innerText = "";
  assert.equal((await check(args)).editor, "editor");
  upload.root = {};
  assert.equal((await check(args)).editor, undefined);
});

for (const paired of [false, true]) test(`WeChat saves ${paired ? "both cards" : "the personal card"} despite the closed editor remaining mounted`, async () => {
  const uploader = { isConnected: true, accept: "video/mp4" };
  let uploadedVideo = false;
  let videoReady = false;
  let activeCard = "";
  let selected = false;
  const saved = new Set();
  const clicks = [];
  const visible = { getClientRects: () => [{ width: 100, height: 100 }] };
  const images = { cover: { ...visible, complete: true, naturalWidth: 720 },
    secondaryCover: { ...visible, complete: true, naturalWidth: 960 } };
  const dialog = { ...visible, get innerText() {
    return activeCard === "cover" ? "编辑个人主页卡片" : activeCard === "secondaryCover" ? "编辑分享卡片" : "";
  } };
  const confirm = { ...visible, innerText: "确认", getAttribute: () => null, click() {
    assert.equal(selected, true);
    saved.add(activeCard);
    activeCard = "";
  } };
  const document = {
    querySelectorAll(selector) {
      if (selector.includes(".ant-upload") && !uploadedVideo) return [uploader];
      if (selector === ".video-content video" && uploadedVideo) return [{ ...visible, src: "fixture.mp4" }];
      if (selector === ".edit-cover-dialog") return [dialog];
      if (selector === ".edit-cover-dialog button") return activeCard ? [confirm] : [];
      if (selector.includes("img.preview-image") && activeCard) return [{ ...visible, complete: true, naturalWidth: 720,
        src: selected ? "custom" : "default" }];
      if (selector === ".vertical-cover-wrap img.vertical-img-size") return [images.cover];
      if (selector === ".horizon-cover-wrap img.horizon-img-size") return [images.secondaryCover];
      return [];
    },
    querySelector: selector => selector === ".video-content video" && videoReady ?
      { videoWidth: 640, videoHeight: 480, readyState: 1, duration: 30 } : null,
  };
  const window = {};
  runInNewContext(adapter, { window, document });
  const result = await window.ShortVideoPublisherAdapters.wechatChannels(
    { title: "短标题", description: "正文", cover: {}, ...(paired && { secondaryCover: {} }), coverTarget: "wechat_profile", workbenchAttempt: "test" },
    { updateStatus: async () => {}, getFile: async kind => kind },
    {
      hasVisibleText: () => false,
      findFieldByPlaceholder: () => uploadedVideo,
      waitFor: async (read, options) => {
        if (options.message === "视频号上传或转码尚未完成") {
          assert.equal(read(), false);
          assert.equal(clicks.length, 0);
          videoReady = true;
        }
        return (await read()) || (await read()) || Promise.reject(new Error(options.message));
      },
      uploadFile: async (file, options) => {
        if (options.kind === "video") uploadedVideo = true;
        else {
          assert.equal(file, activeCard);
          selected = true;
        }
      },
      descriptionWithTags: text => text,
      setTextNearLabel: async () => {},
      waitForVisibleSelector: async selector => assert.match(selector, /\.(vertical|horizon)-cover-wrap img/),
      clickBySelector: async (selector, options) => {
        assert.equal(options.singleClick, true);
        assert.equal(videoReady, true);
        clicks.push(selector);
        if (paired && clicks.length === 1) return; // The first click is ignored by the official editor.
        activeCard = selector.includes("vertical") ? "cover" : "secondaryCover";
        selected = false;
      },
      getVisibleSelectorSignature: (selector, options) => options.dialogOnly ? (selected ? "custom" : "default") :
        (saved.has(selector.includes("vertical") ? "cover" : "secondaryCover") ? "custom" : "default"),
      proveSavedCover: async (file, findImage) => {
        assert.equal(findImage()[0], images[file]);
        assert.equal(saved.size, paired ? 2 : 1);
        return { signature: file };
      },
    },
  );
  assert.deepEqual(clicks, paired ? [".vertical-cover-wrap .edit-btn", ".vertical-cover-wrap .edit-btn", ".horizon-cover-wrap .edit-btn"] : [".vertical-cover-wrap .edit-btn"]);
  assert.equal(result.coverProof.signature, "cover");
  assert.equal(result.secondaryCoverProof?.signature, paired ? "secondaryCover" : undefined);
  assert.equal(result.warnings.length, 0);
});

for (const description of ["", "用户填写的简介"]) test(`WeChat fills available copy before the video's player appears (${description || "empty description"})`, async () => {
  const window = {};
  const uploader = { isConnected: true, accept: "video/mp4" };
  let handedOff = false;
  const document = {
    querySelector: () => null,
    querySelectorAll: selector => selector.includes(".ant-upload") && !handedOff ? [uploader] : handedOff && selector.includes(".video-uploading")
      ? [{ innerText: "正在上传", getClientRects: () => [{ width: 100, height: 25 }] }] : [],
  };
  runInNewContext(adapter, { window, document });
  const writes = [];
  await window.ShortVideoPublisherAdapters.wechatChannels(
    { title: "测试标题", description, workbenchAttempt: "test" },
    { updateStatus: async () => {}, getFile: async () => "video" },
    {
      hasVisibleText: () => false,
      findFieldByPlaceholder: () => ({}),
      waitFor: async (read, options) => (await read()) || (await read()) || Promise.reject(new Error(options.message)),
      uploadFile: async (file, options) => {
        assert.equal(file, "video");
        assert.equal(options.kind, "video");
        handedOff = true;
      },
      descriptionWithTags: text => text,
      setTextNearLabel: async ([label], text) => { writes.push([label, text]); },
    },
  );
  assert.deepEqual(writes, [...(description ? [["视频描述", description]] : []), ["短标题", "测试标题"]]);
});
