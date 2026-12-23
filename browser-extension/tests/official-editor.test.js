import assert from "node:assert/strict";
import test from "node:test";
import { openOfficialEditor, rememberOfficialEditor } from "../extension/official-editor.js";

test("reopens the same editing document and rejects ambiguous older tabs", async (t) => {
  const taskId = "a".repeat(32);
  const origin = "http://127.0.0.1:8000";
  const sender = { url: origin + "/", frameId: 0 };
  const storage = {};
  const focused = [];
  const actions = [];
  let originalOpen = true;
  globalThis.chrome = {
    storage: {
      local: { get: async () => ({}) },
      session: {
        get: async key => ({ [key]: storage[key] }),
        set: async values => Object.assign(storage, values),
        remove: async key => { delete storage[key]; },
      },
    },
    scripting: {
      executeScript: async ({ target }) => {
        actions.push(target);
        if (target.documentIds && !originalOpen) throw new Error("closed");
        return [{ documentId: "original-document", result: true }];
      },
    },
    tabs: {
      query: async () => [{ id: 11 }, { id: 12 }],
      update: async id => { focused.push(id); return { windowId: 3 }; },
    },
    windows: { update: async () => {} },
  };
  t.after(() => { delete globalThis.chrome; });
  t.mock.method(globalThis, "fetch", async () => Response.json({
    platform: "xiaohongshu", attempt_id: "attempt", title: "标题", description: "简介",
  }));

  await rememberOfficialEditor(origin, taskId, "attempt", 11, 0, "xiaohongshu");
  assert.deepEqual(await openOfficialEditor(taskId, sender), { ok: true });
  assert.deepEqual(actions[1], { tabId: 11, documentIds: ["original-document"] });
  assert.deepEqual(focused, [11]);

  originalOpen = false;
  await assert.rejects(openOfficialEditor(taskId, sender), /已关闭/);
  await assert.rejects(openOfficialEditor(taskId, sender), /多个文案相同/);
  assert.deepEqual(focused, [11]);
});
