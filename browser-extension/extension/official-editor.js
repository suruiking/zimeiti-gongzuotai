import { prepareBilibiliCreatorTab } from "./workbench-accounts.js";

const workbenchOrigins = new Set(["http://127.0.0.1:8000", "http://127.0.0.1:5173"]);
const creatorOrigins = {
  x: "https://x.com",
  youtube: "https://studio.youtube.com",
  instagram: "https://www.instagram.com",
  douyin: "https://creator.douyin.com",
  wechat: "https://channels.weixin.qq.com",
  xiaohongshu: "https://creator.xiaohongshu.com",
  bilibili: "https://member.bilibili.com",
};
const storageKey = (origin, taskId) => `workbench.editor:${origin}:${taskId}`;

export async function rememberOfficialEditor(origin, taskId, attemptId, tabId, frameId, platform) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] }, func: inspectOfficialEditor, args: [platform],
  });
  if (frame?.documentId && frame.result) {
    await chrome.storage.session.set({ [storageKey(origin, taskId)]: { tabId, documentId: frame.documentId, attemptId } });
  }
}

export async function openOfficialEditor(taskId, sender) {
  const origin = new URL(sender.url ?? "about:blank").origin;
  if (!workbenchOrigins.has(origin) || sender.frameId !== 0 || !/^[0-9a-f]{32}$/.test(taskId)) {
    throw new Error("此页面无法打开工作台发布页");
  }
  const { "workbench.accountProfile": profile = "" } = await chrome.storage.local.get("workbench.accountProfile");
  const response = await fetch(`${origin}/api/tasks/${taskId}/official-editor`, {
    headers: { "X-Zolytech-Sync": "1", "X-Zolytech-Profile": profile },
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  const task = await response.json();
  if (!response.ok) throw new Error(task.detail || "无法读取发布任务");
  const creator = creatorOrigins[task.platform];
  if (!creator) throw new Error("此平台没有可找回的发布编辑页");
  if (task.platform === "bilibili") await prepareBilibiliCreatorTab();
  const key = storageKey(origin, taskId);
  const { [key]: saved } = await chrome.storage.session.get(key);
  if (saved?.attemptId === task.attempt_id) {
    const frames = await chrome.scripting.executeScript({
      target: { tabId: saved.tabId, documentIds: [saved.documentId] },
      func: inspectOfficialEditor, args: [task.platform],
    }).catch(() => []);
    if (frames.some(frame => frame.result)) {
      await focusTab(saved.tabId);
      return { ok: true };
    }
    await chrome.storage.session.remove(key);
    throw new Error("原发布页已关闭或离开编辑状态。若作品尚未发表，可重新同步。");
  }

  // Older syncs did not save a tab reference. Only show a unique editor whose
  // visible title and body match, and let the operator verify the video there.
  const tabs = await chrome.tabs.query({ url: creator + "/*" });
  const matched = await Promise.all(tabs.filter(tab => !tab.discarded).map(async tab => {
    const frames = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true }, func: inspectOfficialEditor,
      args: [task.platform, { title: task.title, description: task.description }],
    }).catch(() => []);
    return frames.some(frame => frame.result) ? tab.id : undefined;
  }));
  const candidates = matched.filter(Number.isInteger);
  if (candidates.length !== 1) {
    throw new Error(candidates.length
      ? "当前窗口有多个文案相同的编辑页，请在平台核对素材。"
      : "当前窗口没有找到原发布页。若作品尚未发表，可重新同步。");
  }
  await focusTab(candidates[0]);
  return { ok: true, matchedByCopy: true };
}

async function focusTab(id) {
  const tab = await chrome.tabs.update(id, { active: true });
  if (tab) await chrome.windows.update(tab.windowId, { focused: true });
}

export function inspectOfficialEditor(platform, expected) {
  // Only resume the exact saved tab/document for manual social drafts.
  const social = {
    youtube: ["https://studio.youtube.com", "#textbox[contenteditable]", 2],
    instagram: ["https://www.instagram.com", '[role="dialog"] [contenteditable="true"],[role="dialog"] textarea', 1],
    x: ["https://x.com", '[data-testid="tweetTextarea_0"][contenteditable="true"]', 1],
  }[platform];
  if (social) {
    if (expected || location.origin !== social[0] || (platform === "x" && !location.pathname.startsWith("/compose/"))) return false;
    return [...document.querySelectorAll(social[1])].filter(el => el.getClientRects().length).length === social[2];
  }
  const editors = {
    douyin: ["https://creator.douyin.com", /^\/creator-micro\/content\/post\/video\/?$/,
      'input[placeholder*="填写作品标题"], input[placeholder="作品标题"]', '.editor-comp-publish[contenteditable="true"]'],
    wechat: ["https://channels.weixin.qq.com", /^\/(?:platform|micro\/content)\/post\/create\/?$/,
      'input[placeholder*="填写短标题"]', ".post-desc-box .input-editor[contenteditable]"],
    xiaohongshu: ["https://creator.xiaohongshu.com", /^\/publish\/publish\/?$/,
      'input[placeholder*="填写标题"], input[placeholder*="请输入标题"]', ".tiptap.ProseMirror[contenteditable]"],
    bilibili: ["https://member.bilibili.com", /^\/platform\/upload\/video\/frame\/?$/,
      'input[placeholder="请输入稿件标题"]', ".ql-editor[contenteditable]"],
  };
  const config = editors[platform];
  if (!config || config[0] !== location.origin || !config[1].test(location.pathname)) return false;
  const root = platform === "wechat" ? document.querySelector("wujie-app")?.shadowRoot ?? document : document;
  const visible = selector => [...root.querySelectorAll(selector)].filter(node => node.getClientRects().length &&
    getComputedStyle(node).visibility === "visible" && !node.closest('[hidden],[aria-hidden="true"]'));
  const titles = visible(config[2]);
  const descriptions = visible(config[3]);
  if (titles.length !== 1 || descriptions.length !== 1) return false;
  if (platform === "wechat" && !visible(".video-content video").some(node => node.currentSrc || node.src)) {
    const uploading = !expected && visible(".video-content, .video-uploading").some(node => node.innerText?.includes("取消上传"));
    if (!uploading) return false;
  }
  if (!expected) return true;
  const normalized = value => String(value ?? "").normalize("NFC").replace(/[\s\u200B\uFEFF]+/gu, "");
  let description = descriptions[0].innerText;
  if (platform === "xiaohongshu") {
    const detached = descriptions[0].cloneNode(true);
    for (const anchor of detached.querySelectorAll("a.tiptap-topic[data-topic]")) {
      try {
        const { name } = JSON.parse(anchor.dataset.topic);
        if (typeof name === "string" && name) anchor.replaceWith("#" + name);
      } catch { /* Preserve visible text if the topic metadata could not be read. */ }
    }
    description = detached.textContent;
  }
  return !!expected.title && normalized(titles[0].value) === normalized(expected.title) &&
    normalized(description) === normalized(expected.description);
}
