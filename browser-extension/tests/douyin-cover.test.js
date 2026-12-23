import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const adapter = readFileSync(new URL("../extension/content/adapters/douyin.js", import.meta.url), "utf8");

for (const [orientation, expected, secondary] of [["landscape", "横封面"], ["portrait", "竖封面"],
  [undefined, "竖封面"], ["landscape", "横封面", "竖封面"]]) {
  test(`Douyin places the ${secondary ? "paired" : orientation ?? "legacy"} images in the intended cover fields`, async () => {
    const clicks = [];
    let completed = 0;
    let active;
    let uploaded;
    const node = (textContent, click = () => {}) => ({
      textContent, click, scrollIntoView() {}, dispatchEvent() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      getAttribute: () => "",
      querySelector: () => null, querySelectorAll: () => [],
    });
    const cards = [
      node("选择封面 竖封面 3:4", () => { active = cards[0]; clicks.push("竖封面"); }),
      node("选择封面 横封面 4:3", () => { active = cards[1]; clicks.push("横封面"); }),
    ];
    const title = { ...node(""), value: "" };
    const titleWrites = [];
    const portraitTab = {
      ...node("设置竖封面", () => { active = cards[0]; clicks.push("竖封面"); }),
      matches: selector => selector === "[role='tab']",
    };
    const done = node("完成", () => {
      completed += 1;
      assert.equal(uploaded, active === cards[0] ? "竖封面" : "横封面");
      assert.equal(title.value, "测试标题");
      active.textContent = active.textContent.replace("选择封面", "编辑封面");
      if (secondary) cards[1].textContent = cards[1].textContent.replace("选择封面", "编辑封面");
      active = null;
      if (!secondary || clicks.length === 2) title.value = "";
    });
    const editor = { value: "简介" };
    const document = {
      body: { innerText: "" },
      querySelectorAll(selector) {
        if (selector.startsWith('input[placeholder*="填写作品标题"]')) return [title];
        if (selector.startsWith(".coverControl")) return [node("竖封面3:4 横封面4:3"), ...cards];
        if (selector === ".dy-creator-content-modal-content") return active ? [node("")] : [];
        if (selector.startsWith(".dy-creator-content-modal [role='tab']")) return active && secondary ? [portraitTab] : [];
        if (selector.startsWith(".dy-creator-content-modal button")) return active ? [done] : [];
        return [];
      },
      querySelector(selector) {
        if (selector.includes("input[type='file']")) return active;
        return active && { querySelector: () => uploaded };
      },
    };
    const window = {};
    runInNewContext(adapter, {
      window, document, location: { pathname: "/creator-micro/content/post/video" },
      getComputedStyle: () => ({}), PointerEvent: class {}, MouseEvent: class {},
    });
    const result = await window.ShortVideoPublisherAdapters.douyin(
      { title: "测试标题", description: "简介", cover: {}, secondaryCover: secondary && {}, coverOrientation: orientation,
        workbenchAttempt: "test", publishAccountId: "test-owner" },
      { updateStatus() {}, getFile: async key => key === "video" ? {} : key === "cover" ? expected : secondary },
      {
        findFieldByPlaceholder: labels => labels.includes("作品简介") ? editor : null,
        waitForField: async () => {},
        waitFor(check, options) { const value = check(); if (!value) throw new Error(options.message); return value; },
        normalizeText: text => String(text ?? "").replace(/\s+/g, ""),
        descriptionWithTags: description => description,
        setTextField: (field, value) => { field.value = value; if (field === title) titleWrites.push(value); },
        uploadFile: async (file, options) => { if (options.kind === "image") uploaded = file; },
        proveSavedCover: async (file, find) => {
          assert.equal(clicks.length, secondary ? 2 : 1);
          assert.ok(find().some(card => card.textContent.includes(file)));
          return { kind: "background", signature: file };
        },
        sleep: async () => {},
      },
    );
    assert.deepEqual(clicks, secondary ? [expected, secondary] : [expected]);
    assert.equal(completed, 1);
    assert.deepEqual(titleWrites, ["测试标题", "测试标题"]);
    assert.equal(result.warnings.length, 0);
    assert.equal(result.coverProof.signature, expected);
    assert.equal(result.secondaryCoverProof?.signature, secondary);
  });
}
