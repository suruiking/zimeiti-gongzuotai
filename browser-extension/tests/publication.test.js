import test from "node:test";
import assert from "node:assert/strict";
import { matchWork, readPublication, readWorkRows } from "../extension/publication.js";

const task = { platform: "xiaohongshu", title: "床垫围边机", submitted_at: "2026-01-01T04:00:00Z" };
const row = { title: task.title, id: "a".repeat(24), status: "published", time: Date.parse(task.submitted_at) };

test("unique title and time required without receipt", () => {
  assert.equal(matchWork(task, [row]).work_id, row.id);
  for (const patch of [{ id: "" }, { title: "床垫" }, { time: row.time + 300001 }, { status: "" }]) {
    assert.equal(matchWork(task, [{ ...row, ...patch }]), null);
  }
  assert.equal(matchWork(task, [row, { ...row, id: "b".repeat(24) }]), null);
  assert.equal(matchWork({ ...task, work_id: "another" }, [row]), null);
  assert.equal(matchWork({ ...task, scheduled_at: "2099-01-01T00:00:00Z" }, [row]), null);
});

test("manual publishing can be confirmed hours after filling, without matching an earlier work", () => {
  const created = Date.now() - 24 * 3600000;
  const manual = { ...task, manual: true, created_at: new Date(created).toISOString(),
    submitted_at: new Date(created + 120000).toISOString() };
  const published = { ...row, time: created + 12 * 3600000 };
  assert.equal(matchWork(manual, [published]).work_id, row.id);
  assert.equal(matchWork(manual, [{ ...published, time: created - 3600000 }]), null);
  assert.equal(matchWork(manual, [published, { ...published, id: "b".repeat(24) }]), null);
});

test("Bilibili automatic reservation rejects an older same-title reservation and a different time", () => {
  const now = Date.now(), at = now + 3600000;
  const reservation = { ...task, platform: "bilibili", scheduled_at: new Date(at).toISOString(),
    created_at: new Date(now - 30000).toISOString(), strict_creation: true };
  const archive = { ...row, id: "BV1234567890", time: at, created_at: now, status: "submitted" };
  assert.equal(matchWork(reservation, [archive])?.work_id, archive.id);
  assert.equal(matchWork(reservation, [{ ...archive, created_at: now - 240000 }]), null);
  assert.equal(matchWork(reservation, [{ ...archive, time: at + 300000 }]), null);
});

test("Bilibili waits for a fresh scheduled archive after an empty first read", async t => {
  const now = Date.now(), at = now + 3600000;
  const url = "https://member.bilibili.com/platform/upload-manager/article";
  const reservation = { ...task, platform: "bilibili", account_id: "owner",
    scheduled_at: new Date(at).toISOString(), created_at: new Date(now).toISOString(), strict_creation: true };
  const archive = { ...row, id: "BV1234567890", time: at, created_at: now, status: "submitted" };
  let reads = 0;
  const closed = [];
  globalThis.chrome = {
    tabs: { create: async () => ({ id: 2 }), get: async () => ({ status: "complete", url }),
      remove: async id => closed.push(id) },
    scripting: { executeScript: async ({ func }) => func.name === "inspectCreatorPage"
      ? [{ result: { status: "logged_in", id: "owner" } }]
      : [{ result: ++reads === 1 ? [] : [archive] }] },
  };
  t.after(() => { delete globalThis.chrome; });
  assert.equal((await readPublication(reservation)).work_id, archive.id);
  assert.equal(reads, 2);
  assert.deepEqual(closed, [2]);
});

test("XHS management reads note ID and Beijing timestamp, excludes scheduled posts", async t => {
  globalThis.location = new URL("https://creator.xiaohongshu.com/new/note-manager");
  const node = { innerText: task.title + "\n发布于 2026-01-01 12:00", dataset: {
    impression: JSON.stringify({noteTarget:{value:{noteId:row.id}}}) },
    closest: () => null, getClientRects: () => [1], querySelector: () => ({innerText:task.title}),
    querySelectorAll: () => [] };
  globalThis.document = {querySelector: () => null, querySelectorAll: () => [node]};
  t.after(() => { delete globalThis.location; delete globalThis.document; });
  const check = async () => matchWork(task, await readWorkRows(task.platform, location.href));
  assert.equal((await check()).work_id, row.id);
  node.innerText += " 定时发布";
  assert.equal(await check(), null);
  const at = new Date(Math.ceil((Date.now() + 3600000) / 60000) * 60000);
  const local = new Date(at.getTime() + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ");
  node.innerText = "02:26\n审核中\n" + task.title + "\n定时发布\n" + local;
  const [scheduled] = await readWorkRows(task.platform, location.href);
  assert.equal(scheduled.status, "submitted");
  const scheduledTask = { ...task, manual: true, recover_schedule: true, scheduled_at: at.toISOString() };
  assert.equal(matchWork(scheduledTask, [scheduled]).status, "submitted");
  assert.equal(matchWork({ ...scheduledTask, scheduled_at: new Date(at.getTime()+60000).toISOString() }, [scheduled]), null);
  assert.equal(await check(), null);
});

test("all four platforms can match manual recovery by actual creation time or exact reservation", async () => {
  const now = Date.now(), at = now + 3600000;
  for (const platform of ["douyin", "bilibili", "wechat", "xiaohongshu"]) {
    const current = { ...task, platform, manual: true, created_at: new Date(now - 60000).toISOString(), attempt_id: "a".repeat(32) };
    const scheduled = { ...row, time: at, created_at: now, status: "submitted" };
    const matched = matchWork(current, [scheduled]);
    assert.equal(matched.status, "submitted");
    assert.equal(matched.platform_created_at, new Date(now).toISOString());
    assert.equal(matched.attempt_id, current.attempt_id);
    assert.equal(matchWork(current, [{ ...scheduled, created_at: now - 3600000 }]), null);
    const planned = { ...current, scheduled_at: new Date(at).toISOString() };
    assert.equal(matchWork(planned, [{ ...scheduled, created_at: undefined }]).status, "submitted");
    assert.equal(matchWork(planned, [{ ...scheduled, time: now, status: "published" }]).status, "published");
    assert.equal(matchWork(current, [scheduled, { ...scheduled, id: "other" }]), null);
  }
});

test("Douyin future publish time and Bilibili dtime are reservations, not published metrics", async t => {
  const now = Math.floor(Date.now() / 1000), at = now + 3600;
  const video = { aweme_id: "7".repeat(19), item_title: task.title, desc: "内容", create_time: now, publish_time: at,
    statistics: { play_count: 0 }, status: { in_reviewing: 1, private_status: 0 } };
  const card = { innerText: task.title + "\n审核中\n定时发布", __reactFiberTest: { memoizedProps: { video } },
    getClientRects: () => [1], closest: () => null, matches: () => true, querySelector: () => null };
  globalThis.location = new URL("https://creator.douyin.com/creator-micro/content/manage");
  globalThis.document = { querySelectorAll: () => [card] };
  t.after(() => { delete globalThis.location; delete globalThis.document; });
  const [douyin] = await readWorkRows("douyin", location.href, true);
  assert.equal(douyin.status, "submitted");
  assert.equal(douyin.time, at * 1000);
  delete video.publish_time;
  const date = new Date(at * 1000 + 8 * 3600000).toISOString().slice(0, 16).replace("T", " ");
  card.innerText = task.title + "\n" + date + " 定时发布";
  const [visibleReservation] = await readWorkRows("douyin", location.href, true);
  assert.equal(visibleReservation.status, "submitted");
  assert.equal(visibleReservation.time, at * 1000 - (at % 60) * 1000);
  globalThis.location = new URL("https://member.bilibili.com/platform/upload-manager/article");
  const Archive = { bvid:"BV1234567890", title:task.title, ctime:now, dtime:at, state:-1, state_desc:"定时发布" };
  t.mock.method(globalThis,"fetch", async () => Response.json({code:0,data:{arc_audits:[{Archive}]}}));
  const [bili] = await readWorkRows("bilibili",location.href,true);
  assert.equal(bili.status, "submitted");
  assert.equal(bili.time, at * 1000);
  delete Archive.dtime;
  Archive.ptime = at;
  assert.equal((await readWorkRows("bilibili", location.href))[0].time, at * 1000);
  assert.equal((await readWorkRows("bilibili", location.href))[0].status, "submitted");
  Archive.state_desc = "已删除";
  assert.equal((await readWorkRows("bilibili", location.href, true))[0].status, "deleted");
  Archive.state_desc = "已下架";
  assert.equal((await readWorkRows("bilibili", location.href, true))[0].status, "");
});

test("WeChat associates a manual short-title correction only with the full matching description", () => {
  const scheduled_at = new Date(Date.now() + 3600000).toISOString();
  const context = { ...task, platform: "wechat", manual: true, title: "ZLG-2-2 试机", description: "设备试机", tags: ["设备"] , scheduled_at };
  const candidate = { ...row, title: "ZLG 2 2 试机", description: "设备试机 #设备", time: Date.parse(scheduled_at), status: "submitted" };
  assert.equal(matchWork(context, [candidate])?.matched_by_description, true);
  assert.equal(matchWork(context, [{ ...candidate, description: "其他视频" }]), null);
  assert.equal(matchWork({ ...context, manual: false }, [candidate]), null);
  assert.equal(matchWork(context, [candidate, { ...candidate, id: "other" }]), null);
});

test("WeChat future posting notice is a confirmed reservation", async t => {
  const at = new Date(Math.ceil((Date.now() + 3600000) / 60000) * 60000);
  const local = new Date(at.getTime() + 8 * 3600000).toISOString().slice(0,16).replace("T", " ");
  const post = { mediaType:4, objectId:"a".repeat(24), createTime:Math.floor(Date.now()/1000), status:1, visibleType:1,
    desc:{shortTitle:[{shortTitle:task.title}],description:"内容"} };
  const card = { __vue__:{ $props:{post} }, getClientRects:()=>[1], innerText:"将于"+local+"发表",
    querySelector: selector => selector === ".posted-info" ? { innerText:"将于"+local+"发表" } : null,
    querySelectorAll:()=>[] };
  globalThis.location = new URL("https://channels.weixin.qq.com/platform/post/list");
  globalThis.document = {querySelector:()=>null,querySelectorAll:()=>[card]};
  t.after(()=>{delete globalThis.location;delete globalThis.document;});
  const [result] = await readWorkRows("wechat",location.href,true);
  assert.equal(result.status,"submitted");
  assert.equal(result.time,at.getTime());
  card.querySelector = selector => selector === ".posted-info" ? { innerText:"作品已删除" } : null;
  assert.equal((await readWorkRows("wechat", location.href, true))[0].status, "deleted");
  card.querySelector = selector => selector === ".posted-info" ? { innerText:"仅自己可见" } : null;
  assert.equal((await readWorkRows("wechat", location.href, true))[0].status, "");
});

test("XHS publication readback and metrics agree when the published card has only a date and counters", async t => {
  globalThis.location = new URL("https://creator.xiaohongshu.com/new/note-manager");
  const card = {
    innerText: task.title + "\n2026-01-01 12:00",
    dataset: { impression: JSON.stringify({noteTarget:{value:{noteId:row.id}}}) },
    closest: () => null, getClientRects: () => [1],
    querySelector: selector => selector === ".note-card__title" ? {innerText:task.title} : null,
    querySelectorAll: () => ["3", "0", "0", "0", "0"].map(innerText => ({innerText})),
  };
  globalThis.document = {querySelectorAll: () => [card]};
  t.after(() => { delete globalThis.location; delete globalThis.document; });
  const read = async collect => (await readWorkRows(task.platform, location.href, collect))[0];
  assert.equal((await read(false)).status, "published");
  assert.equal((await read(true)).metrics.views, 3);
  card.innerText += "\n审核中";
  assert.equal((await read(false)).status, "review");
  assert.equal((await read(true)).status, "review");
  card.innerText += "\n已删除";
  assert.notEqual((await read(true)).status, "deleted");
  const counters = card.querySelectorAll;
  card.querySelectorAll = selector => selector.includes('status') ? [{ innerText: "已删除" }] : counters();
  assert.equal((await read(true)).status, "deleted");
});
test("Douyin matches the receipt even after a title change, blocks review and unknown results", async t => {
  globalThis.location = new URL("https://creator.douyin.com/creator-micro/content/manage");
  const work_id = "7".repeat(19);
  const node = { innerText: "new title\n已发布\n编辑作品", dataset: {awemeId:work_id},
    closest: () => null, getClientRects: () => [1], matches: () => false, querySelector: () => null };
  globalThis.document = {querySelectorAll: () => [node]};
  t.after(() => { delete globalThis.location; delete globalThis.document; });
  const check = async () => matchWork({ ...task, work_id }, await readWorkRows("douyin", location.href));
  assert.equal((await check()).status,"published");
  node.innerText = "new title\n审核中\n编辑作品";
  assert.equal((await check()).status,"review");
  node.innerText = "new title\n编辑作品";
  assert.equal(await check(),null);
});

test("Douyin published card is recognized even with a delete action and string status flags", async t => {
  globalThis.location = new URL("https://creator.douyin.com/creator-micro/content/manage");
  const video = { aweme_id: "7".repeat(19), desc: "说明", item_title: "测试标题", create_time: Date.now() - 300000,
    statistics: { play_count: 0 }, status: { in_reviewing: "0", is_delete: "0", private_status: "0" } };
  const card = { innerText: "测试标题\n说明\n编辑作品\n删除作品", __reactFiberTest: { memoizedProps: { video } },
    getClientRects: () => [1], closest: () => null, matches: () => true, querySelector: () => null };
  globalThis.document = { querySelectorAll: () => [card] };
  t.after(() => { delete globalThis.location; delete globalThis.document; });
  const [result] = await readWorkRows("douyin", location.href);
  assert.equal(result.id, video.aweme_id);
  assert.equal(result.time, video.create_time);
  assert.equal(result.status, "published");
  video.status.private_status = "1";
  assert.equal((await readWorkRows("douyin", location.href))[0].status, "");
  video.status.is_delete = "1";
  assert.equal((await readWorkRows("douyin", location.href, true))[0].status, "deleted");
});

test("Bilibili uses creation time when publication date is unavailable", async t => {
  globalThis.location = new URL("https://member.bilibili.com/platform/upload-manager/article");
  t.after(() => { delete globalThis.location; });
  const Archive = { bvid:"BV1234567890", ctime:row.time/1000, title:task.title, state:0 };
  t.mock.method(globalThis,"fetch", async () => Response.json({code:0,data:{arc_audits:[{Archive}]}}));
  const check = async () => matchWork(task,await readWorkRows("bilibili",location.href));
  assert.equal((await check()).work_id, Archive.bvid);
  Archive.state = -40;
  assert.equal(await check(),null);
});
