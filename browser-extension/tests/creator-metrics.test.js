import assert from "node:assert/strict";
import test from "node:test";

globalThis.chrome = {
  runtime: { onInstalled: { addListener() {} }, onStartup: { addListener() {} } },
  alarms: { onAlarm: { addListener() {} } },
};
const { readAccount } = await import("../extension/creator-metrics.js");

const work = number => ({ id: String(number), title: `作品 ${number}`, status: "published", time: Date.now() - 1000,
  metrics: { views: number, likes: 0, comments: 0, shares: 0 } });

function mockAccount(platform, execute) {
  const url = { bilibili: "https://member.bilibili.com/platform/upload-manager/article",
    xiaohongshu: "https://creator.xiaohongshu.com/new/note-manager", wechat: "https://channels.weixin.qq.com/platform/post/list" }[platform];
  let closed = false;
  globalThis.chrome.tabs = { create: async () => ({ id: 12 }), get: async () => ({ id: 12, url, status: "complete" }),
    remove: async () => { closed = true; } };
  globalThis.chrome.scripting = { executeScript: async options => options.func.name === "inspectCreatorPage"
    ? [{ frameId: 0, result: { status: "logged_in", id: "owner" } }] : execute(options) };
  return () => closed;
}

test("Bilibili reads multiple pages, merges duplicates and closes its temporary tab", async () => {
  const pages = [];
  const closed = mockAccount("bilibili", ({ args }) => {
    pages.push(args[3]);
    const result = args[3] === 1 ? Array.from({ length: 50 }, (_, i) => work(i + 1)) : [work(50), work(51), work(52)];
    return [{ frameId: 0, result }];
  });
  const result = await readAccount({ platform: "bilibili", external_id: "owner" });
  assert.deepEqual(pages, [1, 2]);
  assert.equal(result.status, "ok");
  assert.equal(result.works.length, 52);
  assert.equal(closed(), true);
});

test("collection retains completed pages if a later read fails", async () => {
  const closed = mockAccount("bilibili", ({ args }) => {
    if (args[3] === 2) throw new Error("temporary connection failure");
    return [{ frameId: 0, result: Array.from({ length: 50 }, (_, i) => work(i + 1)) }];
  });
  const result = await readAccount({ platform: "bilibili", external_id: "owner" });
  assert.equal(result.status, "partial");
  assert.equal(result.works.length, 50);
  assert.equal(closed(), true);
});

test("WeChat advances only the frame containing works, and keeps records from both pages", async () => {
  let page = 1;
  const closed = mockAccount("wechat", ({ func, target }) => {
    if (func.name === "advanceCreatorWorkList") {
      assert.deepEqual(target.frameIds, [4]);
      if (page === 2) return [{ frameId: 4, result: "end" }];
      page++;
      return [{ frameId: 4, result: "next" }];
    }
    const result = page === 1 ? [work(1), work(2)] : [work(2), work(3)];
    return [{ frameId: 0, result }, { frameId: 4, result }];
  });
  const result = await readAccount({ platform: "wechat", external_id: "owner" });
  assert.equal(result.status, "ok");
  assert.deepEqual(result.works.map(row => row.work_id), ["1", "2", "3"]);
  assert.equal(closed(), true);
});
