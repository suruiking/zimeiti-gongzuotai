import { readFollowerAccount } from "./follower-metrics.js";
import { advanceCreatorWorkList, managementPages, readWorkRows } from "./publication.js";
import { verifyPublisherAccount } from "./workbench-accounts.js";
import { runBackgroundCreatorRead, waitForCreatorReadWindow } from "./creator-read-queue.js";

const origins = ["http://127.0.0.1:8000", "http://127.0.0.1:5173"];
const keys = ["views", "likes", "comments", "shares"];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const maxWorks = 1000;
const maxPages = 20;
let running;

export function collectCreatorMetrics(origin, windowId) {
  if (!origins.includes(origin) || !Number.isInteger(windowId)) throw new Error("此页面无法启动后台作品采集");
  if (!running) running = collect(origin, windowId).finally(() => { running = undefined; });
  return running;
}

async function collect(origin, windowId) {
  const { "workbench.accountProfile": profile = "" } = await chrome.storage.local.get("workbench.accountProfile");
  const headers = { "X-Zolytech-Sync": "1", "X-Zolytech-Profile": profile, "X-Zolytech-Maintenance": "1" };
  const endpoint = origin + "/api/creator-metrics/accounts";
  const response = await fetch(endpoint, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("工作台采集队列不可用");
  const accounts = await response.json();
  const results = await Promise.allSettled(accounts.flatMap(account => [
    collectAccountWorks(account, endpoint, headers, windowId), collectAccountFollowers(account, origin, headers, windowId),
  ]));
  if (results.some(result => result.status === "rejected")) throw new Error("部分采集状态未能回传");
}

async function collectAccountWorks(account, endpoint, headers, windowId) {
  const report = await runBackgroundCreatorRead(() => readAccount(account, windowId))
    .catch(() => ({status: "unavailable", works: []}));
    const saved = await fetch(endpoint + "/" + account.id, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ external_id: account.external_id, ...report }),
      redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!saved.ok) throw new Error("作品采集状态未保存");
}

async function collectAccountFollowers(account, origin, headers, windowId) {
  const report = await runBackgroundCreatorRead(() => readFollowerAccount(account, windowId))
    .catch(() => ({status:"unavailable"}));
  const saved = await fetch(origin + "/api/followers/accounts/" + account.id, {
    method:"POST", headers: { ...headers, "Content-Type":"application/json" },
    body:JSON.stringify({ external_id:account.external_id, ...report }),
    redirect:"error", signal:AbortSignal.timeout(8000),
  });
  if (!saved.ok) throw new Error("粉丝采集状态未保存");
}

export async function readAccount(account, windowId) {
  const { platform, external_id } = account;
  const url = managementPages[platform];
  const { id: tabId } = await chrome.tabs.create({ url, active: false, windowId });
  try {
    for (let i = 0; i < 32; i++) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete" && tab.url) break;
      await delay(250);
    }
    if (!await verifyPublisherAccount(tabId, platform, external_id)) return {status: "account", works: []};
    const target = { tabId, allFrames: platform === "wechat" };
    const world = ["douyin", "wechat"].includes(platform) ? "MAIN" : "ISOLATED";
    let navigationFrame = 0;
    const read = async page => {
      const frames = await chrome.scripting.executeScript({ target, world, func: readWorkRows, args: [platform, url, true, page] });
      const populated = frames.filter(frame => frame.result?.length);
      navigationFrame = (populated.find(frame => frame.frameId !== 0) ?? populated[0])?.frameId ?? navigationFrame;
      return frames.flatMap(frame => frame.result || []);
    };
    const advance = async () => {
      const [frame] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [navigationFrame] }, world, func: advanceCreatorWorkList, args: [platform, url] });
      return frame?.result ?? "none";
    };
    const works = new Map();
    const deleted = new Set();
    const seen = new Set();
    const deadline = Date.now() + 45000;
    let complete = false;
    const merge = rows => {
      let added = 0;
      for (const row of rows) {
        if (row.id && !seen.has(row.id)) { seen.add(row.id); added++; }
        if (row.id && row.status === "deleted") { deleted.add(row.id); works.delete(row.id); }
        if (row.status !== "published" || !row.id || deleted.has(row.id) || !row.metrics || !keys.some(key => row.metrics[key] != null)) continue;
        const title = String(row.title || row.description || "").trim().slice(0, 500);
        const published_at = Number.isFinite(row.time) && row.time > 0 ? new Date(row.time).toISOString() : "";
        const cover_url = typeof row.cover_url === "string" && row.cover_url.length <= 4096 ? row.cover_url : "";
        const old = works.get(row.id);
        works.set(row.id, { work_id: row.id, title: title || old?.title || "", published_at: published_at || old?.published_at || "",
          cover_url: cover_url || old?.cover_url || "", ...Object.fromEntries(keys.map(key => [key, row.metrics[key] ?? old?.[key] ?? null])) });
      }
      return added;
    };
    try {
      if (platform === "bilibili") {
        for (let page = 1; page <= maxPages && works.size < maxWorks && Date.now() < deadline; page++) {
          await waitForCreatorReadWindow();
          const rows = await read(page);
          const added = merge(rows);
          if (rows.length && !added) break;
          if (rows.length < 50) { complete = true; break; }
        }
      } else {
        for (let attempt = 0; attempt < 9; attempt++) {
          await waitForCreatorReadWindow();
          if (merge(await read(1))) break;
          if (attempt < 8) await delay(800);
        }
        for (let page = 1; page < maxPages && works.size < maxWorks && Date.now() < deadline; page++) {
          await waitForCreatorReadWindow();
          const action = await advance();
          if (action === "end") { complete = true; break; }
          if (action === "none") break;
          let added = 0;
          for (let attempt = 0; attempt < 5 && !added; attempt++) {
            await delay(650);
            await waitForCreatorReadWindow();
            added = merge(await read(1));
          }
          if (!added) break;
        }
      }
    } catch (error) {
      console.warn("作品分页采集未完成", platform, error.message);
    }
    const count = works.size;
    return { status: count ? (complete && count <= maxWorks ? "ok" : "partial") : (complete && !seen.size ? "empty" : "unavailable"),
      works: [...works.values()].slice(0, maxWorks), ...(deleted.size && { deleted_work_ids: [...deleted].slice(0, maxWorks) }) };
  } finally {
    await chrome.tabs.remove(tabId).catch(() => {});
  }
}
