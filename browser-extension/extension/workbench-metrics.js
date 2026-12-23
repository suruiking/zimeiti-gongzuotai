const STUDIO = "https://channels.weixin.qq.com";
const HOME = STUDIO + "/platform";

export async function readWechatVideoMetrics(windowId) {
  const tab = await chrome.tabs.create({ url: HOME, active: false, windowId });
  let keepTab = false;
  let found = false;
  const deadline = Date.now() + 20000;

  try {
    while (Date.now() < deadline) {
      const current = await chrome.tabs.get(tab.id).catch(() => null);
      if (!current) throw new Error("视频号助手标签页已关闭，请重新刷新。");
      if (current.status === "complete" && current.url) {
        const { origin, pathname } = new URL(current.url);
        if (origin !== STUDIO || /\/(?:login|signin)(?:\/|$)/i.test(pathname)) {
          await chrome.tabs.update(tab.id, { active: true });
          keepTab = true;
          throw new Error("请在视频号助手登录，回到工作台再点「刷新数据」。");
        }
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true }, func: inspectRecentVideos,
        }).catch(() => chrome.scripting.executeScript({
          target: { tabId: tab.id }, func: inspectRecentVideos,
        })).catch(() => []);
        const views = results.map(item => item.result).filter(Boolean);
        found ||= views.some(view => view.found);
        if (views.some(view => view.login)) {
          await chrome.tabs.update(tab.id, { active: true });
          keepTab = true;
          throw new Error("请在视频号助手登录，回到工作台再点「刷新数据」。");
        }
        const view = views.find(view => view.videos.length);
        if (view) return { ok: true, videos: view.videos };
      }
      await new Promise(resolve => setTimeout(resolve, 350));
    }

    throw new Error(found
      ? "已找到「最近视频」，暂未读到作品指标。请确认视频已出现在视频号助手首页。"
      : "暂未找到视频号助手首页的「最近视频」。请检查当前 Chrome 窗口的视频号登录状态。");
  } finally {
    if (!keepTab) await chrome.tabs.remove(tab.id).catch(() => {});
  }
}

// This function is injected into the creator site and cannot access module globals.
export function inspectRecentVideos() {
  if (location.origin !== "https://channels.weixin.qq.com" || !document.body) return null;
  const clean = value => (value ?? "").replace(/[\s\u200b-\u200f]+/g, " ").trim();
  const visible = element => element.getClientRects().length > 0 &&
    element.ownerDocument.defaultView.getComputedStyle(element).visibility === "visible";
  const selector = "button, a, span, div, li, h2, h3, [role=tab]";
  const documents = [document];
  let label;
  for (const doc of documents) {
    label = [...doc.querySelectorAll(selector)].find(element =>
      element.children.length === 0 && visible(element) && clean(element.textContent) === "最近视频");
    if (label) break;
    for (const frame of doc.querySelectorAll("iframe")) {
      const child = frame.contentDocument;
      if (child?.body && child.location.origin === location.origin) documents.push(child);
    }
  }
  if (!label) {
    const login = documents.some(doc => /扫码登录|微信扫码|请先登录/.test(doc.body.innerText));
    return { found: false, login, videos: [] };
  }
  const studioDoc = label.ownerDocument;
  const date = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?[ T]+(\d{1,2}):(\d{2})(?::\d{2})?$/;
  const count = /^(?:\d+|\d{1,3}(?:[,，]\d{3})+)$/;
  const follows = (first, next) => first.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING;

  for (let scope = label.parentElement; scope && scope !== studioDoc.body; scope = scope.parentElement) {
    const elements = [...scope.querySelectorAll(selector)];
    const dates = elements.filter(element =>
      element.children.length === 0 && follows(label, element) && visible(element) && date.test(clean(element.textContent)));
    const videos = [];
    for (const stamp of dates) {
      for (let row = stamp.parentElement; row && row !== scope; row = row.parentElement) {
        if (row.contains(label) || dates.some(other => other !== stamp && row.contains(other))) break;
        const numericNodes = studioDoc.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        const numbers = [];
        for (let node = numericNodes.nextNode(); node; node = numericNodes.nextNode()) {
          const value = clean(node.textContent);
          if (follows(stamp, node) && !stamp.contains(node) && count.test(value) && visible(node.parentElement)) {
            numbers.push(Number(value.replace(/[,，]/g, "")));
          }
        }
        // The home card displays eye, heart, comment, share and thumbs-up in that order.
        if (numbers.length !== 5 || !numbers.every(Number.isSafeInteger)) continue;
        const before = studioDoc.createRange();
        before.selectNodeContents(row);
        before.setEndBefore(stamp);
        const title = clean(before.toString()).slice(0, 500);
        if (!title) continue;
        const [, year, month, day, hour, minute] = date.exec(clean(stamp.textContent));
        videos.push({
          title, published_at: `${year}年${month}月${day}日 ${hour}:${minute}`,
          views: numbers[0], likes: numbers[1], comments: numbers[2], shares: numbers[3],
          source: "wechat_studio",
        });
        break;
      }
    }
    if (videos.length) return { found: true, videos };
  }
  return { found: true, videos: [] };
}
