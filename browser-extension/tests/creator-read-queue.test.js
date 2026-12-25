import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { pauseCreatorReads, runBackgroundCreatorRead } from "../extension/creator-read-queue.js";

test("background reads share two slots and release a slot after failure", async () => {
  const releases = [];
  const reads = Array.from({ length: 5 }, (_, index) => runBackgroundCreatorRead(() => new Promise((resolve, reject) => {
    releases.push(() => index === 0 ? reject(new Error("read failed")) : resolve(index));
  })));
  const outcomes = Promise.allSettled(reads);
  await setImmediate();
  assert.equal(releases.length, 2);
  for (let index = 0; index < 3; index += 1) {
    releases[index]();
    await setImmediate();
    assert.equal(releases.length, index + 3);
  }
  releases[3]();
  releases[4]();
  const results = await outcomes;
  assert.equal(results[0].status, "rejected");
  assert.deepEqual(results.slice(1).map(result => result.value), [1, 2, 3, 4]);
});

test("publish sessions hold new maintenance reads and readbacks get priority after completion", async () => {
  const order = [];
  const first = pauseCreatorReads();
  const second = pauseCreatorReads();
  const metrics = runBackgroundCreatorRead(async () => { order.push("metrics"); });
  const check = runBackgroundCreatorRead(async () => { order.push("readback"); }, 2);
  await setImmediate();
  assert.deepEqual(order, []);
  first();
  await setImmediate();
  assert.deepEqual(order, []);
  second();
  await Promise.all([metrics, check]);
  assert.deepEqual(order, ["readback", "metrics"]);
});

test("one platform upload does not block a different platform's readback", async () => {
  const release = pauseCreatorReads("wechat");
  const order = [];
  const metrics = runBackgroundCreatorRead(async () => { order.push("metrics"); });
  const same = runBackgroundCreatorRead(async () => { order.push("wechat"); }, 2, "wechat");
  const other = runBackgroundCreatorRead(async () => { order.push("douyin"); }, 2, "douyin");
  try {
    await setImmediate();
    assert.deepEqual(order, ["douyin"]);
  } finally {
    release();
    await Promise.all([metrics, same, other]);
  }
  assert.deepEqual(order, ["douyin", "wechat", "metrics"]);
});
