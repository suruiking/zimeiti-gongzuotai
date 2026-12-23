import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const adapter = readFileSync(new URL("../extension/content/adapters/xiaohongshu.js", import.meta.url), "utf8");

for (const entryLocation of ["nested", "sibling", "thumbnail", "hover", "wrong-image", "no-ratio-option"]) {
  test(`Xiaohongshu saves the JPG cover from the ${entryLocation} entry`, async () => {
    let modalOpen = false;
    let ratioSelected = false;
    let coverSaved = false;
    let videoUploaded = false;
    let hovered = false;
    const entry = { click: () => { modalOpen = true; } };
    const visible = { getBoundingClientRect: () => ({ width: 80, height: 80 }) };
    const preview = { ...visible, src: "blob:default", complete: true, naturalWidth: 810 };
    const modal = { ...visible, querySelector: () => preview,
      querySelectorAll: selector => selector.startsWith(".ratio-option") && entryLocation !== "no-ratio-option" ? [{
        ...visible, innerText: "3 ： 4", classList: { contains: () => ratioSelected }, getAttribute: () => null,
        click: () => { ratioSelected = true; },
      }] : [],
    };
    const card = {
      ...visible,
      scrollIntoView() {},
      click() { if (entryLocation === "thumbnail") modalOpen = true; },
      dispatchEvent(event) { if (event.type === "mouseenter") hovered = true; },
      querySelector: selector => selector === ".cover-edit-entry" &&
        (["nested", "wrong-image", "no-ratio-option"].includes(entryLocation) || entryLocation === "hover" && hovered) ? entry : null,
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
        if (selector === ".cover-plugin-preview .cover > .default") return [card];
        if (selector === ".cover-modal .item") return [{ ...visible, innerText: "裁剪", classList: { contains: () => true } }];
        if (selector === ".cover-modal button") return [{
          ...visible, innerText: "完成", getAttribute: () => null,
          click: () => { modalOpen = false; coverSaved = true; },
        }];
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
          assert.match(options.inputSelector, /accept\*='\.jpg' i/);
          assert.equal(options.rootSelector, ".cover-modal");
          preview.src = "blob:custom";
        },
        waitFor: async (get, { message }) => get() || Promise.reject(new Error(message)),
        setTextByPlaceholder: async () => {},
        setTextByPlaceholderOrVisibleText: async () => {},
        descriptionWithTags: text => text,
        verifyCoverImage: async () => entryLocation !== "wrong-image",
        sleep: async () => {},
      },
    );
    assert.equal(coverSaved, true);
    assert.equal(ratioSelected, entryLocation !== "no-ratio-option");
    assert.equal(result.coverVerified, entryLocation !== "wrong-image");
    assert.equal(result.warnings.length, entryLocation === "wrong-image" ? 1 : 0);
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
