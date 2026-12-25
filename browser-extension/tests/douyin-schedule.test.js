import assert from "node:assert/strict";
import test from "node:test";
import { inspectDouyinEditor } from "../extension/douyin-publish.js";

test("Douyin only forwards a scheduled publication when the native time matches", async t => {
  const at = new Date(Date.now() + 86400000);
  at.setSeconds(0, 0);
  const pad = value => String(value).padStart(2, "0");
  const dateText = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const endpoint = "https://creator.douyin.com/web/api/media/aweme/create_v2/";
  const videoId = "v-example";
  const workId = "1234567890123456789";
  const element = fields => ({
    getClientRects: () => [{}], closest: () => null, getAttribute: () => null, ...fields,
  });
  const label = innerText => element({ innerText, hasAttribute: () => false, querySelector: () => ({}) });
  const coverCard = (textContent, currentSrc) => element({
    textContent,
    querySelectorAll: () => [element({
      currentSrc,
      closest: selector => selector.includes('[aria-hidden="true"]') ? {} : null,
    })],
  });
  const dateField = element({ value: dateText });
  const fields = {
    'label': [label("公开"), label("定时发布")],
    'input[placeholder*="填写作品标题"]': [element({ value: "测试" })],
    '.editor-comp-publish[contenteditable="true"]': [element({ innerText: "简介" })],
    'input[placeholder="日期和时间"][format="yyyy-MM-dd HH:mm"]': [dateField],
    ".coverControl-CjlzqC, [class*='coverControl']": [
      coverCard("横封面4:3", "blob:landscape"), coverCard("竖封面3:4", "blob:portrait"),
    ],
  };
  let timing = 0;
  let sent = 0;
  fields.button = [element({
    innerText: "发布", classList: ["primary-button"],
    click() {
      const body = JSON.stringify({ item: { common: {
        video_id: videoId, item_title: "测试", caption: "简介", visibility_type: 0, media_type: 4, timing,
      } } });
      void window.fetch(endpoint, { method: "POST", body }).catch(() => {});
    },
  })];
  const globals = {
    location: new URL("https://creator.douyin.com/creator-micro/content/post/video"),
    getComputedStyle: () => ({ visibility: "visible" }),
    document: { querySelectorAll: selector => fields[selector] ?? [], body: { innerText: "" } },
    XMLHttpRequest: class {},
    window: {
      __zolytechDouyinUpload: { attemptId: "attempt", videoIds: new Set([videoId]), flush() {}, stop() {} },
      async fetch() {
        sent++;
        return new Response(JSON.stringify({ status_code: 0, item_id: workId }));
      },
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const task = {
    title: "测试", description: "简介", attemptId: "attempt", click: true, videoId, scheduledAt: at.toISOString(),
    coverId: "landscape", coverOrientation: "landscape", coverProof: { kind: "image", signature: "blob:landscape" },
    secondaryCoverId: "portrait", secondaryCoverProof: { kind: "image", signature: "blob:portrait" },
  };
  dateField.value = "2020-01-01 12:00";
  assert.equal((await inspectDouyinEditor(task)).notClicked, true);
  dateField.value = dateText;
  const dialogSelector = '[role="dialog"], .semi-modal, .dy-creator-content-modal-content';
  fields[dialogSelector] = [element({ innerText: "", getClientRects: () => [{ width: 0, height: 0 }] })];
  assert.deepEqual(await inspectDouyinEditor({ ...task, click: false }), { videoId });
  const closedCover = element({ innerText: "设置横封面 完成", getClientRects: () => [{ width: 1122, height: 658 }],
    classList: { contains: name => name === "dy-creator-content-modal-content-animate-hide" } });
  fields[dialogSelector] = [closedCover];
  assert.deepEqual(await inspectDouyinEditor({ ...task, click: false }), { videoId });
  fields[dialogSelector] = [element({ innerText: "封面处理中", getClientRects: () => [{ width: 300, height: 160 }] })];
  assert.equal((await inspectDouyinEditor({ ...task, click: false })).waiting, true);
  assert.equal((await inspectDouyinEditor(task)).notClicked, true);
  fields[dialogSelector][0].innerText = "请完成滑块验证";
  fields[dialogSelector].push(closedCover);
  assert.equal((await inspectDouyinEditor({ ...task, click: false })).waiting, false);
  assert.equal((await inspectDouyinEditor(task)).notClicked, true);
  assert.equal(sent, 0);
  delete fields[dialogSelector];
  assert.deepEqual(await inspectDouyinEditor(task), { scheduleMismatch: true });
  assert.equal(sent, 0);
  timing = at.getTime() / 1000;
  assert.deepEqual(await inspectDouyinEditor({ ...task, click: false }), { videoId });
  assert.deepEqual(await inspectDouyinEditor(task), { workId });
  assert.equal(sent, 1);
});
