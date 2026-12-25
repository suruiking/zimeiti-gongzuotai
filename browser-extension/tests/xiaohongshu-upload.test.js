import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { configurePlatformSchedule } from "../extension/platform-video-publish.js";
import { runInNewContext } from "node:vm";

const adapter = readFileSync(new URL("../extension/content/adapters/xiaohongshu.js", import.meta.url), "utf8");

test("Xiaohongshu preserves the current calendar date when setting its time", async t => {
  const scheduled = { year: "2026", month: "12", day: "24", hour: "12", minute: "35", date: "2026-12-24", time: "12:35" };
  const visible = (innerText, click) => ({ getClientRects: () => [1], classList: { contains: () => false }, innerText, click });
  let checked = false, open = false, hour = "10", minute = "00";
  const display = () => `2026-12-24 ${hour}:${minute}`;
  const toggle = { ...visible("", () => { checked = true; }), classList: { contains: () => !checked } };
  const timeColumn = (label, select) => ({
    ...visible(""), querySelector: () => true,
    querySelectorAll: () => [{ ...visible(label, select), scrollIntoView() {} }],
  });
  const selectors = {
    ".post-time-wrapper .d-switch-simulator": () => [toggle],
    ".post-time-wrapper .d-switch-simulator.checked": () => checked ? [toggle] : [],
    ".post-time-wrapper .d-datepicker-content": () => checked ? [visible(display(), () => { open = true; })] : [],
    ".post-time-wrapper .d-datepicker-input-filter input": () => checked ? [{ ...visible(""), value: display(), focus: () => { open = true; }, blur() {} }] : [],
    ".d-datepicker-body": () => open ? [visible("")] : [],
    ".d-datepicker-body .d-datepicker-selector": () => open ? [visible("2026年\n12月")] : [],
    ".d-datepicker-body .d-datepicker-cell.d-clickable:not(.disabled)": () => [visible("24", () => {
      checked = false;
      open = false;
    })],
    ".d-datepicker-body .d-timepicker-timebar": () => checked && open
      ? [timeColumn("12 时", () => { hour = "12"; }), timeColumn("35 分", () => { minute = "35"; })] : [],
  };
  globalThis.location = { origin: "https://creator.xiaohongshu.com", pathname: "/publish/publish" };
  globalThis.document = { querySelectorAll: selector => selectors[selector]?.() ?? [], body: { click: () => { open = false; } } };
  t.after(() => { delete globalThis.location; delete globalThis.document; });
  assert.equal(await configurePlatformSchedule("xiaohongshu", scheduled), true);
  assert.equal(display(), "2026-12-24 12:35");
});

for (const entryLocation of ["nested", "sibling", "thumbnail", "hover", "wrong-image", "stale-first-save", "no-ratio-option", "local-tab", "reuse-upload", "first-confirm-stalls", "first-open-stalls", "stale-upload-thumbnail"]) {
  test(`Xiaohongshu saves the JPG cover from the ${entryLocation} entry`, async () => {
    let modalOpen = false;
    let ratioSelected = false;
    let coverSaved = false;
    let videoUploaded = false;
    let hovered = false;
    let coverUploads = 0;
    let coverSaves = 0;
    let confirmClicks = 0;
    let selectedUpload = false;
    let cropRendered = false;
    const staleThumb = entryLocation === "stale-upload-thumbnail";
    const reuseUpload = entryLocation === "reuse-upload" || staleThumb;
    let thumbnailsChecked = 0;
    const localTab = entryLocation === "local-tab";
    let localUploadOpen = !localTab;
    let openings = 0;
    const entry = { click: () => { modalOpen = ++openings > 1 || entryLocation !== "first-open-stalls"; } };
    const visible = { getBoundingClientRect: () => ({ width: 80, height: 80 }) };
    const preview = { ...visible, src: "blob:default", complete: true, naturalWidth: 810 };
    const input = { accept: localTab ? "" : ".jpg,.png" };
    const uploadTab = { ...visible, innerText: "本地上传", matches: () => true, click: () => { localUploadOpen = true; } };
    const thumbnail = {
      ...visible,
      querySelector: selector => selector === "img.uploaded-thumbnail-img" ? {
        src: staleThumb && thumbnailsChecked === 0 ? "blob:old-upload" : "blob:upload", complete: true, naturalWidth: 810,
      } :
        selectedUpload ? null : {},
      click() { selectedUpload = true; },
    };
    const modal = { ...visible, querySelector: selector => selector.includes("uploaded-thumbnail") ?
      reuseUpload && coverUploads ? thumbnail : null : selector === ".upload-slot" ? reuseUpload : preview,
      querySelectorAll: selector => selector.startsWith(".ratio-option") && entryLocation !== "no-ratio-option" ? [{
        ...visible, innerText: "3 ： 4", classList: { contains: () => ratioSelected }, getAttribute: () => null,
        click: () => { ratioSelected = true; },
      }] : selector === ".item" ? [{ ...visible, innerText: "裁剪", classList: { contains: () => true } }] :
        selector === "button" ? [{
          ...visible, innerText: "完成", getAttribute: key => key === "aria-busy" ? "true" : null,
          click: () => assert.fail("must not click a busy cover save"),
        }, {
          ...visible, innerText: "完成", getAttribute: () => null,
          click: () => {
            if (++confirmClicks === 1 && entryLocation === "first-confirm-stalls") return;
            if (reuseUpload) assert.equal(cropRendered, true);
            modalOpen = false; coverSaved = true; coverSaves += 1; selectedUpload = false; cropRendered = false;
          },
        }] : selector.startsWith("input[type=") && localUploadOpen ? [input] :
        selector.includes("label") && localTab ? [uploadTab] : [],
    };
    const card = {
      ...visible,
      scrollIntoView() {},
      click() { if (entryLocation === "thumbnail") modalOpen = true; },
      dispatchEvent(event) { if (event.type === "mouseenter") hovered = true; },
      querySelector: selector => selector === ".cover-edit-entry" &&
        (["nested", "wrong-image", "stale-first-save", "no-ratio-option", "local-tab", "reuse-upload", "first-confirm-stalls", "first-open-stalls", "stale-upload-thumbnail"].includes(entryLocation) || entryLocation === "hover" && hovered) ? entry : null,
      parentElement: { querySelector: selector => selector === ".cover-edit-entry" && entryLocation === "sibling" ? entry : null },
    };
    const document = {
      dispatchEvent() {},
      querySelector(selector) {
        if (selector === ".video-plugin-title-action") return { innerText: "重新上传" };
        if (selector === ".cover-modal") return modalOpen ? modal : null;
        if (selector === ".cover-modal .preview img.cover") return preview;
        return selector === ".cover-plugin-preview .cover > .default" ? card : null;
      },
      querySelectorAll(selector) {
        if (selector === ".cover-modal") return modalOpen ? [
          { getBoundingClientRect: () => ({ width: 0, height: 0 }) }, modal,
        ] : [];
        if (selector === ".cover-plugin-preview .cover > .default") return [card];
        return [];
      },
    };
    const window = {};
    runInNewContext(adapter, {
      window, document, KeyboardEvent: class {}, MouseEvent: class { constructor(type) { this.type = type; } },
      getComputedStyle: () => ({ backgroundImage: coverSaved ? 'url("custom.jpg")' : 'url("default.jpg")' }),
    });
    const cover = { name: "cover.jpg", type: "image/jpeg" };
    const result = await window.ShortVideoPublisherAdapters.xiaohongshu(
      { title: "测试", cover: true, coverOrientation: "portrait", workbenchAttempt: "test" },
      { getFile: async () => cover, updateStatus: async () => {} },
      {
        findFieldByPlaceholder: () => videoUploaded ? {} : null,
        uploadFile: async (file, options) => {
          if (options.kind === "video") {
            videoUploaded = true;
            return;
          }
          assert.equal(file, cover);
          assert.equal(options.findInput(modal), input);
          assert.equal(options.findInput(document), null);
          assert.equal(options.rootSelector, ".cover-modal");
          preview.src = "blob:custom" + ++coverUploads;
        },
        waitFor: async (get, { message }) => {
          const result = await get();
          if (result) return result;
          if (staleThumb && message.includes("与工作台所选图片一致")) {
            const fresh = await get();
            if (fresh) return fresh;
          }
          throw new Error(message);
        },
        setTextByPlaceholder: async () => {},
        setTextByPlaceholderOrVisibleText: async () => {},
        descriptionWithTags: text => text,
        verifyCoverImage: async (_, url) => {
          if (url === "blob:old-upload") {
            thumbnailsChecked++;
            return false;
          }
          return entryLocation !== "wrong-image" && (entryLocation !== "stale-first-save" || coverUploads > 1) &&
            (!reuseUpload || url === "blob:upload" || coverSaves > 1);
        },
        normalizeText: text => text.trim(),
        sleep: async ms => { if (ms === 1500) cropRendered = true; },
      },
    );
    assert.equal(coverSaved, true);
    assert.equal(ratioSelected, entryLocation !== "no-ratio-option");
    assert.equal(result.coverVerified, entryLocation !== "wrong-image");
    assert.equal(result.warnings.length, entryLocation === "wrong-image" ? 1 : 0);
    assert.equal(coverUploads, ["wrong-image", "stale-first-save"].includes(entryLocation) ? 2 : 1);
    if (reuseUpload) assert.equal(coverSaves, 2);
    if (staleThumb) assert.equal(thumbnailsChecked, 1);
    if (entryLocation === "first-open-stalls") assert.equal(openings, 2);
    if (entryLocation === "first-confirm-stalls") assert.equal(confirmClicks, 2);
    if (entryLocation === "wrong-image") assert.equal(window.__zolytechXhsCoverProof, undefined);
  });
}

for (const rejectsUpload of [false, true]) {
  test(`Xiaohongshu scheduled upload ${rejectsUpload ? "reports a platform rejection" : "uses the video input before filling the editor"}`, async () => {
    let handedOff = false;
    const calls = [];
    const video = { name: "fixture.mp4" };
    const window = {};
    const document = {
      querySelector: () => null,
      querySelectorAll(selector) {
        if (!handedOff || !rejectsUpload || !selector.includes("[role='alert']")) return [];
        return [{ innerText: "视频上传失败，请重试", getBoundingClientRect: () => ({width: 10, height: 10}) }];
      },
    };
    runInNewContext(adapter, { window, document, getComputedStyle: () => ({}) });
    const result = window.ShortVideoPublisherAdapters.xiaohongshu(
      { title: "测试", description: "说明", workbenchAttempt: "test", nativeScheduleAt: "2099-01-01T12:00:00Z" },
      { getFile: async () => video, updateStatus: async () => {} },
      {
        findFieldByPlaceholder: () => handedOff && !rejectsUpload ? {} : null,
        uploadFile: async (file, options) => {
          assert.equal(file, video);
          assert.match(options.inputSelector, /^\.upload-input\[type='file'\]/);
          handedOff = true;
          calls.push("upload");
        },
        waitFor: async (get, {message}) => get() || Promise.reject(new Error(message)),
        setTextByPlaceholder: async () => calls.push("title"),
        setTextByPlaceholderOrVisibleText: async () => calls.push("description"),
        descriptionWithTags: text => text,
      },
    );
    if (rejectsUpload) {
      await assert.rejects(result, /小红书上传失败：视频上传失败/);
      assert.deepEqual(calls, ["upload"]);
    } else {
      await result;
      assert.deepEqual(calls, ["upload", "title", "description"]);
    }
  });
}
