import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { inspectPlatformVideo, resolveReceiptWorkId, xiaohongshuSuccessPage } from "../extension/platform-video-publish.js";

test("Xiaohongshu accepts a navigation receipt only from its official success page", async t => {
  let url = "https://creator.xiaohongshu.com/publish/success?bind_status=not_bind";
  globalThis.chrome = { tabs: { get: async () => ({ url }) } };
  t.after(() => { delete globalThis.chrome; });
  assert.equal(await xiaohongshuSuccessPage(1), true);
  url = "https://creator.xiaohongshu.com/new/note-manager";
  assert.equal(await xiaohongshuSuccessPage(1), false);
  url = "https://creator.xiaohongshu.com.example.com/publish/success";
  assert.equal(await xiaohongshuSuccessPage(1), false);
});
import { inspectDouyinEditor } from "../extension/douyin-publish.js";

test("receipt work IDs require one platform-shaped ID or an official work link", () => {
  const note = "a".repeat(24);
  const bvid = "BV1234567890";
  const objectId = "a/" + "b".repeat(55);
  assert.equal(resolveReceiptWorkId("xiaohongshu", [{ links: [`https://www.xiaohongshu.com/explore/${note}`] }]), note);
  assert.equal(resolveReceiptWorkId("bilibili", [{ id: bvid, links: [`https://www.bilibili.com/video/${bvid}`] }]), bvid);
  assert.equal(resolveReceiptWorkId("bilibili", [{ links: [`https://member.bilibili.com/platform/upload-manager/archive-process?bvid=${bvid}`] }]), bvid);
  assert.equal(resolveReceiptWorkId("bilibili", [{ links: [`https://member.bilibili.com/platform/upload-manager/archive-process?bvid=${bvid}&bvid=BV1111111111`] }]), undefined);
  assert.equal(resolveReceiptWorkId("wechat", [{ id: objectId, links: [] }]), objectId);
  assert.equal(resolveReceiptWorkId("bilibili", [{ id: bvid, links: ["https://www.bilibili.com/video/BV1111111111"] }]), undefined);
  assert.equal(resolveReceiptWorkId("xiaohongshu", [{ links: [`https://www.xiaohongshu.com.example.test/explore/${note}`] }]), undefined);
  assert.equal(resolveReceiptWorkId("wechat", [{ links: ["https://weixin.qq.com/sph/short-link"] }]), undefined);
});

for (const [platform, url, inspect] of [
  ["douyin", "https://creator.douyin.com/creator-micro/content/post/video", inspectDouyinEditor],
  ["bilibili", "https://member.bilibili.com/platform/upload/video/frame", inspectPlatformVideo],
  ["wechat", "https://channels.weixin.qq.com/platform/post/create", inspectPlatformVideo],
]) test(`${platform} rejects a changed saved cover at the final publish check`, async () => {
  const node = { getClientRects: () => [1], closest: () => null, getAttribute: () => "attempt", currentSrc: "blob:changed" };
  const root = { querySelectorAll: () => [node] };
  const document = { querySelector: () => ({ shadowRoot: root }), querySelectorAll: () => [node] };
  const check = runInNewContext(`(${inspect.toString()})`, {
    location: new URL(url), window: { __zolytechVideoUpload: { attempt: "attempt", filename: "video.mp4", root } },
    document, getComputedStyle: () => ({ visibility: "visible" }),
  });
  const result = await check({ platform, attemptId: "attempt", coverId: "cover", filename: "video.mp4", click: true,
    coverProof: { kind: "image", signature: "blob:verified" } });
  assert.equal(result.coverPending, true);
});

test("WeChat checks each saved cover in its own card before automatic submission", async () => {
  const image = source => ({ getClientRects: () => [{ width: 100, height: 100 }], closest: () => null,
    getAttribute: () => "attempt", currentSrc: source });
  const profile = image("blob:profile"), share = image("blob:share");
  const root = { querySelectorAll: selector => selector.includes("vertical-cover") ? [profile] :
    selector.includes("horizon-cover") ? [share] : [] };
  const check = runInNewContext(`(${inspectPlatformVideo.toString()})`, {
    location: new URL("https://channels.weixin.qq.com/platform/post/create"),
    window: { __zolytechVideoUpload: { attempt: "attempt", filename: "video.mp4", root } },
    document: { querySelector: () => ({ shadowRoot: root }) }, getComputedStyle: () => ({ visibility: "visible" }),
  });
  const args = { platform: "wechat", attemptId: "attempt", filename: "video.mp4", coverId: "profile",
    coverTarget: "wechat_profile", secondaryCoverId: "share", coverProof: { kind: "image", signature: "blob:profile" },
    secondaryCoverProof: { kind: "image", signature: "blob:share" } };
  assert.equal((await check(args)).coverPending, undefined);
  share.currentSrc = "blob:changed";
  assert.equal((await check(args)).coverPending, true);
  share.currentSrc = "blob:profile";
  profile.currentSrc = "blob:share";
  assert.equal((await check(args)).coverPending, true);
});

const runner = readFileSync(new URL("../extension/content/runner.js", import.meta.url), "utf8");
const createUtils = runner.slice(runner.indexOf("function createUtils()"), runner.lastIndexOf("})();")).trim();
const { compareCoverSamples } = runInNewContext(`(${createUtils})()`);

test("Douyin checks the rendered aria-hidden cover images in their own card", async () => {
  const visible = { getClientRects: () => [1], closest: () => null };
  const image = (currentSrc, hidden = false) => ({
    ...visible, currentSrc,
    closest: selector => hidden && selector.includes("[hidden]") || selector.includes('[aria-hidden="true"]') ? {} : null,
  });
  const cards = [
    { ...visible, textContent: "横版封面 4:3", preview: image("blob:landscape"), querySelectorAll() { return [this.preview]; } },
    { ...visible, textContent: "竖版封面 3:4", preview: image("blob:portrait"), querySelectorAll() { return [this.preview]; } },
  ];
  const inspect = runInNewContext(`(${inspectDouyinEditor.toString()})`, {
    location: new URL("https://creator.douyin.com/creator-micro/content/post/video"),
    document: { querySelectorAll: selector => selector.includes(".coverControl-CjlzqC") ? cards : [] },
    getComputedStyle: () => ({ visibility: "visible" }),
  });
  const args = { attemptId: "attempt", title: "", coverId: "landscape", coverOrientation: "landscape", secondaryCoverId: "portrait", click: true,
    coverProof: { kind: "image", signature: "blob:landscape" },
    secondaryCoverProof: { kind: "image", signature: "blob:portrait" } };
  assert.equal((await inspect(args)).coverPending, undefined);
  cards[1].preview = image("blob:portrait");
  assert.equal((await inspect(args)).coverPending, undefined);
  cards[1].preview = image("blob:portrait", true);
  assert.equal((await inspect(args)).coverPending, true);
  cards[1].preview = image("blob:other");
  assert.equal((await inspect(args)).coverPending, true);
  cards[1].preview = image("blob:landscape");
  cards[0].preview = image("blob:portrait");
  assert.equal((await inspect(args)).coverPending, true);
});

test("saved cover verification waits for the official preview to replace a placeholder", async () => {
  const expected = { color: 120 };
  const marks = [];
  let current = null;
  const image = (src) => ({
    tagName: "IMG", src, getBoundingClientRect: () => ({ width: 90, height: 120 }),
    setAttribute: (name, value) => { marks.push([src, name, value]); },
  });
  const { proveSavedCover } = runInNewContext(`(${createUtils})()`, {
    URL, location: new URL("https://creator.douyin.com"), getComputedStyle: () => ({}),
    setTimeout: resolve => { current ??= image("https://cover.example/selected"); resolve(); },
    createImageBitmap: async blob => ({ width: 3, height: 4, color: blob.color, close() {} }),
    OffscreenCanvas: class {
      getContext() {
        let color;
        return { fillRect() {}, drawImage(bitmap) { color = bitmap.color; },
          getImageData: () => ({ data: new Uint8ClampedArray(4096).fill(color) }) };
      }
    },
  });
  const proof = await proveSavedCover(expected, () => [image("https://cover.example/default"), current],
    { workbenchAttempt: "this-task" }, { getCoverPreview: async url => url.endsWith("/selected") ? expected : { color: 0 } });
  assert.equal(proof.signature, "https://cover.example/selected");
  assert.deepEqual(marks, [[proof.signature, "data-zolytech-cover-attempt", "this-task"]]);
});

test("cover comparison tolerates compression but rejects a black default, different frame and wrong aspect", () => {
  const sample = (delta = 0, reverse = false, ratio = 0.75) => ({ ratio,
    pixels: Uint8ClampedArray.from({ length: 4096 }, (_, i) => i % 4 === 3 ? 255 :
      ((Math.floor(i / 4) < 512) !== reverse ? 70 : 180) + delta),
  });
  const expected = sample();
  assert.ok(compareCoverSamples(expected, sample(7)));
  assert.equal(compareCoverSamples(expected, { ratio: 0.75, pixels: new Uint8ClampedArray(4096) }), false);
  assert.equal(compareCoverSamples(expected, sample(0, true)), false);
  assert.equal(compareCoverSamples(expected, sample(0, false, 4 / 3)), false);
});

test("Douyin verifies the displayed center crop without accepting a different frame", async () => {
  const expected = { width: 400, height: 300, kind: "selected" };
  const observed = { width: 480, height: 300, kind: "padded" };
  const { verifyCoverImage } = runInNewContext(`(${createUtils})()`, {
    URL, location: new URL("https://creator.douyin.com"),
    getComputedStyle: () => ({ objectFit: "cover", objectPosition: "50% 50%" }),
    createImageBitmap: async blob => ({ ...blob, close() {} }),
    OffscreenCanvas: class {
      getContext() {
        let color;
        return { fillRect() {}, drawImage(bitmap, left, top, width, height) {
          color = bitmap.kind === "selected" || bitmap.kind === "padded" && left === 40 && top === 0 &&
            width === 400 && height === 300 ? 150 : 30;
        }, getImageData: () => ({ data: new Uint8ClampedArray(4096).fill(color) }) };
      }
    },
  });
  const preview = { tagName: "IMG", getBoundingClientRect: () => ({ width: 120, height: 90 }) };
  const url = "https://p3.douyinpic.com/official.jpg";
  assert.equal(await verifyCoverImage(expected, url, async () => observed), false);
  assert.equal(await verifyCoverImage(expected, url, async () => observed, preview), true);
  assert.equal(await verifyCoverImage(expected, url, async () => ({ ...observed, kind: "different" }), preview), false);
});

test("Xiaohongshu inspects the actual scheduled submit button and time", async () => {
  const element = (innerText, values = {}) => ({
    innerText, getClientRects: () => [1], closest: () => null, getAttribute: () => null, ...values,
  });
  const scheduled = { date: "2026-12-24", time: "12:35" };
  const button = element("定时发布", { className: "ce-btn bg-red", click: () => assert.fail("inspection must never submit") });
  const dateField = element("", { value: "2026-12-24 12:35" });
  const selectors = {
    'input[placeholder*="填写标题"]': element("", { value: "title" }),
    ".tiptap.ProseMirror[contenteditable]": element("description"),
    "xhs-publish-btn": element("", { shadowRoot: { querySelectorAll: () => [button] } }),
    ".video-plugin-title-action": element("重新上传"),
    ".permission-card-select .d-select-description": element("公开可见"),
    ".post-time-wrapper .d-switch-simulator": element("", { classList: { contains: name => name === "checked" } }),
    ".post-time-wrapper .d-datepicker-input-filter input": dateField,
  };
  const inspect = runInNewContext(`(${inspectPlatformVideo.toString()})`, {
    window: { __zolytechVideoUpload: { attempt: "test", filename: "video.mp4" } },
    location: new URL("https://creator.xiaohongshu.com/publish/publish"),
    document: { body: element(""), querySelector: () => ({ duration: 4, src: "blob:test" }),
      querySelectorAll: selector => selectors[selector] ? [selectors[selector]] : [] },
    getComputedStyle: () => ({ visibility: "visible" }), crypto: { randomUUID: () => "editor" },
  });
  const task = { platform: "xiaohongshu", filename: "video.mp4", attemptId: "test", title: "title",
    description: "description", scheduled, click: false };
  assert.equal((await inspect(task)).editor, "editor");
  dateField.value = "2026-12-24 12:36";
  assert.equal((await inspect(task)).editor, undefined);
  dateField.value = "2026-12-24 12:35";
  button.innerText = "发布";
  assert.equal((await inspect(task)).editor, undefined);
});

test("the official submit inspection stops if the verified cover changes", async () => {
  const card = { getClientRects: () => [1], closest: () => null };
  const inspect = runInNewContext(`(${inspectPlatformVideo.toString()})`, {
    window: { __zolytechVideoUpload: { attempt: "test", filename: "video.mp4" },
      __zolytechXhsCoverProof: { attempt: "test", id: "cover", signature: 'url("selected.jpg")' } },
    location: { origin: "https://creator.xiaohongshu.com", pathname: "/publish/publish" },
    document: { querySelectorAll: selector => selector.includes(".cover-plugin-preview") ? [card] : [] },
    getComputedStyle: () => ({ visibility: "visible", backgroundImage: 'url("default.jpg")' }),
  });
  for (const click of [false, true]) {
    const result = await inspect({ platform: "xiaohongshu", filename: "video.mp4", attemptId: "test", coverId: "cover", click });
    assert.equal(result.coverPending, true);
  }
});
