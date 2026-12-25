import assert from "node:assert/strict";
import test from "node:test";
import { openWechatPublisherTab, prepareBilibiliCreatorTab, verifyPublisherAccount, workbenchAccountStates } from "../extension/workbench-accounts.js";

test("WeChat releases a stalled tab launch without opening a second editor or requesting focus", async t => {
  const url = "https://channels.weixin.qq.com/platform/post/create";
  const calls = [];
  const tab = { id: 12, windowId: 5 };
  let hang = true;
  globalThis.chrome = { tabs: { create: request => {
    calls.push(request);
    return hang ? new Promise(() => {}) : Promise.resolve(tab);
  } } };
  t.after(() => { delete globalThis.chrome; });
  await assert.rejects(openWechatPublisherTab(url, 5), /视频尚未上传/);
  assert.deepEqual(calls, [{ url, active: true }]);
  hang = false;
  assert.equal(await openWechatPublisherTab(url), tab);
});

test("Bilibili only suppresses unconfigured notifications for the official creator origin", async t => {
  const updates = [];
  let setting = "ask";
  globalThis.chrome = { contentSettings: { notifications: {
    get: async ({ primaryUrl }) => {
      assert.equal(primaryUrl, "https://member.bilibili.com/");
      return { setting };
    },
    set: async request => updates.push(request),
  } } };
  t.after(() => { delete globalThis.chrome; });
  await prepareBilibiliCreatorTab();
  setting = "allow";
  await prepareBilibiliCreatorTab();
  assert.deepEqual(updates, [{ primaryPattern: "https://member.bilibili.com/*", setting: "block" }]);
});

test("Xiaohongshu reads the account ID on the signed-in creator homepage", async t => {
  const creator = "https://creator.xiaohongshu.com";
  const closed = [];
  const pages = [
    { id: 0, url: creator + "/publish/publish", status: "complete" },
    { id: 1, url: creator + "/new/home", status: "complete" },
  ];
  globalThis.chrome = {
    tabs: {
      get: async id => pages[id],
      create: async ({ url, active }) => {
        assert.equal(url, pages[1].url);
        assert.equal(active, false);
        return pages[1];
      },
      remove: async id => closed.push(id),
    },
    scripting: {
      executeScript: async ({ target }) => [{
        frameId: 0, result: { status: "logged_in", id: target.tabId === 1 ? "123456789" : "" },
      }],
    },
  };
  t.after(() => { delete globalThis.chrome; });
  assert.equal(await verifyPublisherAccount(0, "xiaohongshu", "123456789"), true);
  assert.equal(await verifyPublisherAccount(0, "xiaohongshu", "987654321"), false);
  assert.deepEqual(closed, [1, 1]);
});

test("the selected account login prompt takes precedence over a stale logged-in tab", async t => {
  const origin = "https://creator.xiaohongshu.com";
  globalThis.chrome = {
    storage: {
      session: { get: async () => ({ "workbench.accountTabs": { xiaohongshu: 1 } }) },
      local: { get: async () => ({}), set: async () => {} },
    },
    tabs: { query: async () => [
      { id: 1, url: origin + "/login", status: "complete" },
      { id: 2, url: origin + "/new/home", status: "complete" },
    ] },
    scripting: { executeScript: async () => [{ frameId: 0, result: { status: "logged_in", id: "123" } }] },
  };
  t.after(() => { delete globalThis.chrome; });
  const status = await workbenchAccountStates();
  assert.equal(status.accounts.xiaohongshu, "needs_login");
  assert.equal(status.identities.xiaohongshu, undefined);
});

test("Douyin verifies the exact account on a fresh creator homepage when the upload tab has no account ID", async t => {
  const home = "https://creator.douyin.com/creator-micro/home";
  const removed = [];
  let checks = 0;
  globalThis.chrome = {
    tabs: {
      get: async id => ({ id, url: id === 1 ? home : "https://creator.douyin.com/creator-micro/content/upload", status: "complete" }),
      create: async ({ url, active }) => {
        assert.equal(url, home);
        assert.equal(active, false);
        return { id: 1 };
      },
      remove: async id => removed.push(id),
    },
    scripting: { executeScript: async ({ target }) => [{
      frameId: 0, result: target.tabId === 0 ? { status: "logged_in" } :
        ++checks === 1 ? { status: "needs_login" } : { status: "logged_in", id: "123456" },
    }] },
  };
  t.after(() => { delete globalThis.chrome; });
  assert.equal(await verifyPublisherAccount(0, "douyin", "123456"), true);
  assert.equal(await verifyPublisherAccount(0, "douyin", "654321"), false);
  assert.deepEqual(removed, [1, 1]);
});

test("WeChat waits for account identity to load before accepting an apparent login prompt", async t => {
  const creator = "https://channels.weixin.qq.com";
  const accountId = "sphTestOwner";
  let mainReads = 0;
  globalThis.chrome = {
    tabs: {
      get: async () => ({ id: 1, url: creator + "/platform/post/create", status: "complete" }),
      create: async () => assert.fail("the active editor provides the account identity"),
    },
    scripting: {
      executeScript: async ({ world }) => world === "MAIN"
        ? [{ frameId: 0, result: ++mainReads === 1 ? null : { status: "logged_in", id: accountId } }]
        : [{ frameId: 0, result: { status: "needs_login" } }],
    },
  };
  t.after(() => { delete globalThis.chrome; });
  assert.equal(await verifyPublisherAccount(1, "wechat", accountId), true);
  assert.equal(await verifyPublisherAccount(1, "wechat", "sphWrongOwner"), false);
});
