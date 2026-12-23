import assert from "node:assert/strict";
import test from "node:test";
import { verifyPublisherAccount } from "../extension/workbench-accounts.js";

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
