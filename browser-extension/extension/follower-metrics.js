import { verifyPublisherAccount } from "./workbench-accounts.js";

export const followerPages = {
  bilibili: "https://member.bilibili.com/platform/home",
  douyin: "https://creator.douyin.com/creator-micro/home",
  xiaohongshu: "https://creator.xiaohongshu.com/statistics/fans-data",
  wechat: "https://channels.weixin.qq.com/platform/statistic/follower",
};

// Read exact counts from the authenticated creator's own statistics page.
export async function readFollowerPage(platform, expectedOrigin) {
  if (location.origin !== expectedOrigin) return null;
  const count = value => {
    if (typeof value === "string" && /^\d[\d,]*$/.test(value.trim())) value = Number(value.replace(/,/g, ""));
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  };
  const get = async path => {
    const response = await fetch(path, { credentials: "same-origin", redirect: "error", signal: AbortSignal.timeout(5000) });
    return response.ok ? await response.json() : null;
  };
  const dayOf = value => {
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    if (typeof value === "number" && Number.isFinite(value)) {
      const date = new Date(value < 1e12 ? value * 1000 : value);
      if (!Number.isNaN(date.getTime())) return date.toLocaleDateString("sv-SE", { timeZone: "Asia/Shanghai" });
    }
    return "";
  };
  if (platform === "bilibili") {
    const body = await get("/x/web/index/stat");
    const total = body?.code === 0 ? count(body.data?.total_fans) : null;
    return total !== null ? { total, history: [] } : null;
  }
  if (platform === "douyin") {
    const body = await get("/web/api/media/user/info/");
    const total = count(body?.user?.follower_count);
    return total !== null ? { total, history: [] } : null;
  }
  if (platform === "xiaohongshu") {
    const body = await get("/api/galaxy/creator/data/fans/overall_new");
    const stats = body?.data?.thirty;
    const total = count(stats?.fans_count);
    if (total === null) return null;
    const history = (Array.isArray(stats.fans_list) ? stats.fans_list : []).flatMap(item => {
      const day = dayOf(item.date), value = count(item.count);
      return day && value !== null ? [{ day, total: value }] : [];
    });
    return { total, history };
  }
  if (platform === "wechat") {
    const roots = [document];
    const shadow = document.querySelector("wujie-app")?.shadowRoot;
    const frame = document.querySelector("iframe")?.contentDocument;
    if (shadow) roots.push(shadow);
    if (frame) roots.push(frame);
    for (const root of roots) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const text = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (/STYLE|SCRIPT/.test(node.parentElement?.tagName || "")) continue;
        const value = node.textContent.trim().replace(/\s+/g, " ");
        if (value) text.push(value);
      }
      const joined = text.join(" | ");
      const totalMatch = joined.match(/关注者总数\s*(?:\|\s*)?([\d,]+)(?=\s*\||$)/);
      const total = count(totalMatch?.[1]);
      if (total === null) continue;
      const history = [];
      for (const match of joined.matchAll(/(\d{4})\/(\d{1,2})\/(\d{1,2}) \| (-?[\d,]+) \| ([\d,]+) \| ([\d,]+) \| ([\d,]+)/g)) {
        const day = match[1] + "-" + match[2].padStart(2,"0") + "-" + match[3].padStart(2,"0");
        const value = count(match[7]);
        if (value !== null) history.push({ day, total: value });
      }
      return { total, history };
    }
  }
  return null;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function readFollowerAccount(account, windowId) {
  const { platform, external_id } = account;
  const url = followerPages[platform];
  if (!url) return { status: "unavailable" };
  const { id: tabId } = await chrome.tabs.create({ url, active: false, windowId });
  try {
    for (let i = 0; i < 32; i++) {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete" && tab.url) break;
      await delay(250);
    }
    if (!await verifyPublisherAccount(tabId, platform, external_id)) return { status: "account" };
    for (let i = 0; i < 6; i++) {
      const frames = await chrome.scripting.executeScript({
        target: { tabId, allFrames: platform === "wechat" }, world: "MAIN",
        func: readFollowerPage, args: [platform, new URL(url).origin],
      }).catch(() => []);
      const found = frames.map(frame => frame.result).filter(Boolean).sort((a,b) => b.history.length-a.history.length)[0];
      if (found) return { status:"ok", ...found };
      await delay(1000);
    }
    return { status: "unavailable" };
  } finally {
    await chrome.tabs.remove(tabId).catch(() => {});
  }
}
