import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { inspectPlatformVideo } from "../extension/platform-video-publish.js";

const adapter = readFileSync(new URL("../extension/content/adapters/wechat-channels.js", import.meta.url), "utf8");

test("WeChat waits for the upload button to enable in the original shadow editor", async () => {
  const visible = { getClientRects: () => [{}], closest: () => null };
  const button = { ...visible, innerText: "发表", className: "weui-desktop-btn_disabled", getAttribute: () => null };
  const root = {
    querySelectorAll(selector) {
      const fields = {
        'input[placeholder*="填写短标题"]': [{ ...visible, value: "测试标题" }],
        ".post-desc-box .input-editor[contenteditable]": [{ ...visible, innerText: "测试正文" }],
        ".form-btns button.weui-desktop-btn_primary": [button],
        ".video-content video": [{ ...visible, readyState: 4, duration: 8, src: "blob:video" }],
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
  assert.equal((await check(args)).editor, "editor");
  upload.root = {};
  assert.equal((await check(args)).editor, undefined);
});

test("WeChat opens the personal-card editor from its inner edit button", async () => {
  let uploadedVideo = false;
  let dialogOpen = false;
  let selected = false;
  let saved = false;
  const clicks = [];
  const image = {};
  const visible = { getClientRects: () => [{}] };
  const document = {
    querySelectorAll(selector) {
      if (selector === ".video-content video" && uploadedVideo) return [{ ...visible, src: "fixture.mp4" }];
      if (selector.startsWith(".edit-cover-dialog input") && dialogOpen) return [{ closest: () => visible }];
      if (selector === ".vertical-cover-wrap img") return [image];
      return [];
    },
    querySelector: selector => selector === ".vertical-cover-wrap img" ? image : null,
  };
  const window = {};
  runInNewContext(adapter, { window, document });
  const result = await window.ShortVideoPublisherAdapters.wechatChannels(
    { title: "短标题", description: "正文", cover: {}, coverTarget: "wechat_profile", workbenchAttempt: "test" },
    { updateStatus: async () => {}, getFile: async kind => kind },
    {
      hasVisibleText: () => false,
      findFieldByPlaceholder: () => uploadedVideo,
      waitFor: async (read, options) => read() || Promise.reject(new Error(options.message)),
      uploadFile: async (file, options) => {
        if (options.kind === "video") uploadedVideo = true;
        else {
          assert.equal(file, "cover");
          assert.equal(dialogOpen, true);
          selected = true;
        }
      },
      descriptionWithTags: text => text,
      setTextNearLabel: async () => {},
      waitForVisibleSelector: async selector => assert.equal(selector, ".vertical-cover-wrap img"),
      clickBySelector: async (selector, options) => {
        assert.equal(options.singleClick, true);
        clicks.push(selector);
        dialogOpen = true;
      },
      getVisibleSelectorSignature: (_, options) => options.dialogOnly ? (selected ? "custom" : "default") : (saved ? "custom" : "default"),
      clickDialogButtonByText: async ([label], options) => {
        assert.equal(label, "确认");
        assert.equal(options.singleClick, true);
        assert.equal(selected, true);
        saved = true;
        dialogOpen = false;
      },
      waitForNoDialogText: async () => assert.equal(dialogOpen, false),
      proveSavedCover: async (file, findImage) => {
        assert.equal(file, "cover");
        assert.equal(findImage()[0], image);
        return { signature: "custom" };
      },
    },
  );
  assert.deepEqual(clicks, [".vertical-cover-wrap .edit-btn"]);
  assert.equal(result.coverProof.signature, "custom");
  assert.equal(result.warnings.length, 0);
});

for (const description of ["", "用户填写的简介"]) test(`WeChat fills available copy before the video's player appears (${description || "empty description"})`, async () => {
  const window = {};
  const document = { querySelector: () => null, querySelectorAll: () => [] };
  runInNewContext(adapter, { window, document });
  const writes = [];
  await window.ShortVideoPublisherAdapters.wechatChannels(
    { title: "测试标题", description, workbenchAttempt: "test" },
    { updateStatus: async () => {}, getFile: async () => "video" },
    {
      hasVisibleText: () => false,
      findFieldByPlaceholder: () => ({}),
      waitFor: async (read, options) => read() || Promise.reject(new Error(options.message)),
      uploadFile: async (file, options) => {
        assert.equal(file, "video");
        assert.equal(options.kind, "video");
      },
      descriptionWithTags: text => text,
      setTextNearLabel: async ([label], text) => { writes.push([label, text]); },
    },
  );
  assert.deepEqual(writes, [...(description ? [["视频描述", description]] : []), ["短标题", "测试标题"]]);
});
