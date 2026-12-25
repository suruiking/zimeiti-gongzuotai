import { PLATFORM_CONFIGS } from "./shared/payload.js";

const ACCOUNT_PLATFORMS = {
  youtube: { home: "https://studio.youtube.com/", upload: PLATFORM_CONFIGS.youtube.url },
  x: { home: "https://x.com/home", upload: PLATFORM_CONFIGS.x.url },
  instagram: { home: "https://www.instagram.com/", upload: PLATFORM_CONFIGS.instagram.url },
  douyin: { home: "https://creator.douyin.com/", identity: "https://creator.douyin.com/creator-micro/home", upload: PLATFORM_CONFIGS.douyin.url },
  wechat: { home: "https://channels.weixin.qq.com/", identity: "https://channels.weixin.qq.com/platform/post/list", upload: PLATFORM_CONFIGS.wechatChannels.url },
  xiaohongshu: { home: "https://creator.xiaohongshu.com/new/home", upload: PLATFORM_CONFIGS.xiaohongshu.url },
  bilibili: { home: "https://member.bilibili.com/", upload: PLATFORM_CONFIGS.bilibili.url },
};
const TABS_KEY = "workbench.accountTabs";
const CHECKS_KEY = "workbench.accountChecks";

function isLoginUrl(url) {
  return /\/(?:login|signin)(?:[./]|$)/i.test(url.pathname) ||
    /^(?:passport|login|accounts?)\./i.test(url.hostname);
}

function isPlatformTab(tab, target) {
  if (!tab?.url) return false;
  const url = new URL(tab.url);
  const domain = target.hostname.split(".").slice(-2).join(".");
  return url.origin === target.origin ||
    (url.hostname.endsWith(`.${domain}`) && isLoginUrl(url));
}

function accountPageUrl(tab, target, uploadPath) {
  const address = tab?.pendingUrl || tab?.url;
  if (!address || !isPlatformTab({ url: address }, target)) return null;
  const page = new URL(address);
  return page.pathname === uploadPath ? null : page;
}

export async function prepareBilibiliCreatorTab() {
  const notifications = chrome.contentSettings?.notifications;
  if (!notifications) return;
  const primaryUrl = "https://member.bilibili.com/";
  const { setting } = await notifications.get({ primaryUrl });
  if (setting === "ask") {
    await notifications.set({ primaryPattern: primaryUrl + "*", setting: "block" });
  }
}

export async function openWorkbenchAccount(platform, sourceTab) {
  if (!Object.hasOwn(ACCOUNT_PLATFORMS, platform)) throw new Error("未找到这个平台的登录入口。");
  const { home: url, upload } = ACCOUNT_PLATFORMS[platform];
  if (platform === "bilibili") await prepareBilibiliCreatorTab();
  const { [TABS_KEY]: tabs = {} } = await chrome.storage.session.get(TABS_KEY);
  const target = new URL(url);
  const uploadPath = new URL(upload).pathname;
  const windowId = sourceTab?.windowId;
  let current = Number.isInteger(tabs[platform]) ? await chrome.tabs.get(tabs[platform]).catch(() => null) : null;
  if (!accountPageUrl(current, target, uploadPath) || (windowId !== undefined && current.windowId !== windowId)) {
    const candidates = (await chrome.tabs.query(windowId === undefined ? {} : { windowId }))
      .map(tab => ({ tab, page: accountPageUrl(tab, target, uploadPath) }));
    current = (candidates.find(({ page }) => page && (page.pathname === target.pathname || isLoginUrl(page))) ??
      candidates.find(({ page }) => page))?.tab;
  }
  if (current) {
    await chrome.storage.session.set({ [TABS_KEY]: { ...tabs, [platform]: current.id } });
    await chrome.tabs.update(current.id, { active: true });
    return { ok: true };
  }
  const tab = await chrome.tabs.create({ url, active: true, windowId, openerTabId: sourceTab?.id });
  await chrome.storage.session.set({ [TABS_KEY]: { ...tabs, [platform]: tab.id } });
  return { ok: true };
}

export async function workbenchAccountStates() {
  const [{ [TABS_KEY]: tracked = {} }, local, tabs] = await Promise.all([
    chrome.storage.session.get(TABS_KEY), chrome.storage.local.get([CHECKS_KEY, "workbench.accountProfile"]), chrome.tabs.query({}),
  ]);
  const previous = local[CHECKS_KEY] ?? {};
  const accounts = {};
  const identities = {};
  const profiles = {};
  const checks = { ...previous };
  await Promise.all(Object.entries(ACCOUNT_PLATFORMS).map(async ([platform, config]) => {
    const target = new URL(config.upload);
    const matches = tabs.filter(tab => isPlatformTab(tab, target))
      .sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    const selected = matches.find(tab => tab.id === tracked[platform]) ?? matches[0];
    let result = selected ? await readTabAccount(selected, target, platform) : { status: "unknown" };
    if (result.status !== "needs_login" && (!result.id || !result.nickname || !result.avatar_url)) {
      const otherPages = matches.filter(tab => {
        const url = new URL(tab.url);
        return tab !== selected && url.origin === target.origin && !isLoginUrl(url) && url.pathname !== target.pathname;
      }).slice(0, 4);
      for (const page of otherPages) {
        const account = await readTabAccount(page, target, platform);
        if (account.status === "logged_in" && account.id && (!result.id || result.id === account.id)) {
          result = { ...account, nickname: account.nickname || result.nickname || "",
            avatar_url: account.avatar_url || result.avatar_url || "" };
          if (result.nickname && result.avatar_url) break;
        }
        if (platform === "bilibili" && account.status === "logged_in" && result.status === "unknown") result = account;
      }
    }
    const { status, id } = result;
    if (status === "logged_in" || status === "needs_login") checks[platform] = status;
    if (id && status === "logged_in") identities[platform] = id;
    if (id && status === "logged_in" && (result.nickname || result.avatar_url)) {
      profiles[platform] = { id, nickname: result.nickname || "", avatar_url: result.avatar_url || "" };
    }
    accounts[platform] = status === "unknown"
      ? (selected ? "unrecognized" : checks[platform] === "logged_in" ? "last_logged_in" : "no_tab")
      : status;
  }));
  if (Object.entries(checks).some(([platform, status]) => status !== previous[platform])) {
    await chrome.storage.local.set({ [CHECKS_KEY]: checks });
  }
  return { ok: true, accounts, identities, profiles, foregroundAccountTabs: true,
    profile: local["workbench.accountProfile"] ?? "" };
}

async function readTabAccount(tab, target, platform) {
  if (!tab.url || tab.status !== "complete") return { status: "checking" };
  const url = new URL(tab.url);
  if (isLoginUrl(url)) return { status: "needs_login" };
  if (url.origin !== target.origin) return { status: "unknown" };
  const read = allFrames => chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames }, func: inspectCreatorPage, args: [target.origin, url.pathname === target.pathname, platform],
  });
  if (platform === "wechat") {
    const [account] = await chrome.scripting.executeScript({
      target: { tabId: tab.id }, world: "MAIN", func: readWechatCreatorAccount, args: [target.origin],
    }).catch(() => []);
    if (account?.result?.status === "logged_in" && account.result.id) return account.result;
  }
  const frames = await read(true).catch(() => read(false)).catch(() => []);
  if (frames.find(item => item.frameId === 0)?.result?.status === "needs_login") return { status: "needs_login" };
  const results = frames.map(item => item.result);
  return results.find(item => item?.status === "logged_in" && item.id) ??
    results.find(item => item?.status === "logged_in") ??
    results.find(item => item?.status === "needs_login") ?? { status: "unknown" };
}

export function readWechatCreatorAccount(creatorOrigin) {
  if (location.origin !== creatorOrigin || creatorOrigin !== "https://channels.weixin.qq.com") return null;
  const accounts = new Map();
  for (const node of document.querySelectorAll(".common-menu-item.account-info")) {
    if (!node.getClientRects().length) continue;
    // Read the active sidebar's current finder. The switch-account list also
    // contains other accounts and must never be used to authorize publishing.
    for (let widget = node.__vue__, depth = 0; widget && depth < 4; widget = widget.$parent, depth++) {
      const current = widget.$props?.finder;
      if (typeof current?.uniqId !== "string" || !/^sph[A-Za-z0-9_-]{6,61}$/.test(current.uniqId)) continue;
      accounts.set(current.uniqId, current);
      break;
    }
  }
  if (accounts.size !== 1) return null;
  const [[id, current]] = accounts;
  return {
    status: "logged_in", id, nickname: String(current.nickname || "").slice(0, 100),
    avatar_url: typeof current.headImgUrl === "string" && current.headImgUrl.startsWith("https://") ? current.headImgUrl : "",
  };
}

export function verifyDouyinPublisher(tabId, expectedId) {
  return verifyPublisherAccount(tabId, "douyin", expectedId);
}

export async function withTabEditRetry(edit) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await edit();
    } catch (error) {
      if (attempt >= 4 || !/Tabs cannot be edited right now/i.test(error.message)) throw error;
      await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
}

export async function openWechatPublisherTab(url, timeout = 25000) {
  let timer;
  try {
    return await Promise.race([
      withTabEditRetry(() => chrome.tabs.create({ url, active: true })),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("视频号助手发布页未能打开，视频尚未上传。请在工作台重试同步。")), timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function verifyPublisherAccount(tabId, platform, expectedId) {
  const { upload, home, identity: identityUrl = home } = ACCOUNT_PLATFORMS[platform];
  const target = new URL(upload);
  const delayedIdentity = platform === "douyin" || platform === "wechat";
  let tab = await chrome.tabs.get(tabId);
  const currentDeadline = Date.now() + (platform === "wechat" ? 3500 : 0);
  while (true) {
    const current = await readTabAccount(tab, target, platform);
    if (current.id) return current.id === expectedId;
    if (tab.url && isLoginUrl(new URL(tab.url))) return false;
    if (Date.now() >= currentDeadline) {
        if (!delayedIdentity && current.status === "needs_login") return false;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 350));
    tab = await chrome.tabs.get(tabId);
  }
  const identity = await withTabEditRetry(() => chrome.tabs.create({ url: identityUrl, active: false, windowId: tab.windowId }));
  try {
    const end = Date.now() + (delayedIdentity ? 15000 : 8500);
    while (Date.now() < end) {
      const identityTab = await chrome.tabs.get(identity.id);
      const check = await readTabAccount(identityTab, target, platform);
      if (check.id) return check.id === expectedId;
      if (check.status === "needs_login" &&
          (!delayedIdentity || (identityTab.url && isLoginUrl(new URL(identityTab.url))))) return false;
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    return false;
  } finally {
    await withTabEditRetry(() => chrome.tabs.remove(identity.id)).catch(() => {});
  }
}

export async function inspectCreatorPage(creatorOrigin, onUploadPage, platform) {
  if (location.origin !== creatorOrigin) return { status: "unknown" };
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
  const labels = [...document.querySelectorAll("button, a, label, span, [role='button'], h1, h2, p")]
    .filter(visible)
    .map(element => (element.innerText || "").replace(/\s+/g, " ").trim());
  if (labels.some(text => /^(扫码登录|请先登录|请登录后继续|登录创作者中心|登录B站|登录哔哩哔哩|登录|立即登录|去登录)$/.test(text)) ||
      [...document.querySelectorAll('input[type="password"]')].some(visible)) return { status: "needs_login" };
  const signedIn = {
    x: '[data-testid="SideNav_AccountSwitcher_Button"],[data-testid="AppTabBar_Profile_Link"]',
    youtube: 'ytcp-header #avatar-btn,ytcp-header #create-icon',
    instagram: 'a[href="/direct/inbox/"],a[href="/accounts/edit/"]',
  };
  if (Object.hasOwn(signedIn, platform)) {
    return { status: [...document.querySelectorAll(signedIn[platform])].some(visible) ? "logged_in" : "unknown" };
  }
  if (platform === "bilibili") {
    try {
      const response = await fetch("https://api.bilibili.com/x/web-interface/nav", { credentials: "include", signal: AbortSignal.timeout(4000) });
      const result = await response.json();
      const info = result.data;
      if (result.code === 0 && info?.isLogin === true && /^[1-9]\d*$/.test(String(info.mid))) {
        return { status: "logged_in", id: String(info.mid), nickname: String(info.uname || "").slice(0, 200),
          avatar_url: typeof info.face === "string" && info.face.startsWith("https://") ? info.face : "" };
      }
    } catch { /* Continue with the visible account information. */ }
  }

  const uploadControl = [...document.querySelectorAll('input[type="file"]')]
    .some(input => !input.disabled && /video|\.mp4/i.test(input.accept));
  const uploadLabel = labels.some(text => /^(上传视频|选择视频|点击上传\s*或直接将视频文件拖入此区域)$/.test(text));
  const identityFields = {
    douyin: ["抖音号|抖音\\s*ID", /粉丝/, /获赞|关注/],
    wechat: ["(?:微信)?视频号\\s*(?:(?:账号|原始)\\s*)?ID", /账号(?:信息|设置|资料)|视频号(?:信息|资料|名称)|我的视频号/],
    xiaohongshu: ["小红书\\s*(?:账[号號]|帐[号號]|[号號]|ID)", /账号(?:信息|设置|资料|状态)|个人资料|我的主页|粉丝/],
    bilibili: ["UID|用户\\s*ID", /账号(?:信息|设置|资料)|我的信息|我的主页|我的空间|个人资料/],
  };
  const [field, context, extraContext] = identityFields[platform];
  const idChars = platform === "bilibili" ? "\\d{1,24}" : "[A-Za-z0-9_.@-]{1,64}";
  const exactField = new RegExp(`^(?:${field})\\s*[：:]?\\s*(${idChars})$`, "i");
  const labelField = new RegExp(field, "i");
  const onlyLabel = new RegExp(`^(?:${field})\\s*[：:]?$`, "i");
  const validId = new RegExp(`^${idChars}$`);
  const inlineField = new RegExp(`(?:^|[^A-Za-z0-9])(?:${field})\\s*[：:]\\s*(${idChars})(?=[\\s|｜\\u4e00-\\u9fff]|$)`, "i");
  const groupedLabels = [...document.querySelectorAll("header div, [role='menu'] div, dt, dd, small")]
    .filter(visible)
    .map(element => (element.innerText || "").replace(/\s+/g, " ").trim())
    .filter(text => text.length <= 85);
  const ids = new Set([...labels, ...groupedLabels].map(text => exactField.exec(text)?.[1]).filter(Boolean));
  const overviewIds = new Set();
  const profileCards = [];
  if (document.body) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!labelField.test(walker.currentNode.nodeValue ?? "")) continue;
      const label = walker.currentNode.parentElement;
      if (!label || !visible(label)) continue;
      const namedField = onlyLabel.test(label.innerText?.trim() ?? "");
      let id = "";
      for (let card = label; card && card !== document.body; card = card.parentElement) {
        const text = (card.innerText ?? "").replace(/\s+/g, " ").trim();
        if (text.length > 500) break;
        const exact = exactField.exec(text)?.[1];
        id ||= exact ?? inlineField.exec(text)?.[1] ?? "";
        if (!id && namedField && text.length <= 85 && card.matches("label, tr, [role='row'], div, li")) {
          const values = [...card.querySelectorAll("input[readonly]:is([type='text'], :not([type])), input:disabled:is([type='text'], :not([type])), [data-clipboard-text], button[title], button[aria-label]")]
            .filter(visible)
            .map(element => (element.value || element.getAttribute("data-clipboard-text") ||
              element.getAttribute("title") || element.getAttribute("aria-label") || "").trim())
            .filter(value => validId.test(value));
          if (new Set(values).size === 1) id = values[0];
        }
        if (id && platform !== "bilibili" && (exact || (namedField && text.length <= 85))) ids.add(id);
        if (id && context.test(text) && (!extraContext || extraContext.test(text))) {
          overviewIds.add(id);
          profileCards.push({ id, element: card });
          break;
        }
      }
    }
  }
  if (platform === "bilibili") {
    for (const link of document.querySelectorAll('a[href*="space.bilibili.com/"]')) {
      const names = [link.innerText, link.getAttribute("aria-label"), link.title, link.querySelector("img")?.alt];
      if (!visible(link) || !names.some(name => /^(我的主页|我的空间|我的个人空间|我的个人主页|前往我的空间)$/.test(name?.trim() ?? ""))) continue;
      const url = new URL(link.href);
      const uid = url.hostname === "space.bilibili.com" && /^\/(\d+)(?:\/|$)/.exec(url.pathname)?.[1];
      if (uid) {
        overviewIds.add(uid);
        profileCards.push({ id: uid, element: link });
      }
    }
  }
  const ownProfile = id => {
    if (!id) return { status: "logged_in", id };
    const names = new Set(), photos = new Set();
    for (const card of profileCards.filter(card => card.id === id)) {
      for (let element = card.element, depth = 0; element && element !== document.body && depth < 4; element = element.parentElement, depth++) {
        if ((element.innerText || "").length > 1200) break;
        const images = [...element.querySelectorAll("img")].filter(image => visible(image) &&
          image.closest('[class*="avatar"],[class*="portrait"],[class*="head-img"]'));
        if (images.length !== 1) continue;
        const image = images[0];
        const url = image.currentSrc || image.src;
        if (!url?.startsWith("https://")) continue;
        photos.add(url);
        const labels = [...element.querySelectorAll('[class*="nickname"],[class*="nick-name"],[class*="user-name"],[class*="userName"],[class*="account-name"],[class^="name-"],h1,h2')]
          .filter(visible).map(node => node.innerText?.trim()).filter(value => value && value.length <= 100 &&
            !/^(账号信息|账号资料|个人资料|用户信息|我的信息|数据中心|创作者中心)$/.test(value));
        for (const label of labels) names.add(label);
        if (new Set(labels).size === 1) break;
        const alt = image.alt?.trim().replace(/的?头像$/, "");
        if (!labels.length && alt && alt !== image.alt && alt.length <= 100 && !/^(用户|默认|个人)$/.test(alt)) names.add(alt);
      }
    }
    return { status: "logged_in", id, nickname: names.size === 1 ? [...names][0] : "",
      avatar_url: photos.size === 1 ? [...photos][0] : "" };
  };
  if (overviewIds.size === 1) return ownProfile([...overviewIds][0]);
  const id = overviewIds.size === 0 && ids.size === 1 ? [...ids][0] : "";
  const creatorControls = labels.some(text => /^(退出登录|退出账号|切换账号|发表视频|发布笔记|发布视频|稿件管理|作品管理)$/.test(text));
  if (platform === "bilibili") {
    const controls = new Set(labels);
    // Bilibili's creator navigation also renders controls inside plain divs.
    for (const item of document.querySelectorAll("div, li, h3, [role='menuitem']")) {
      const text = item.textContent?.trim();
      if (text && text.length <= 8 && visible(item)) controls.add(text);
    }
    const submissionControls = ["内容管理", "稿件管理", "视频管理", "投稿管理"];
    const accountControls = ["数据中心", "创作数据", "互动管理", "粉丝管理", "创作收益", "收益管理"];
    if (submissionControls.some(text => controls.has(text)) && accountControls.some(text => controls.has(text))) {
      return ownProfile(id);
    }
  }
  if ((id && platform !== "bilibili") || (onUploadPage && (uploadControl || uploadLabel)) ||
      creatorControls) return ownProfile(id);
  return { status: "unknown" };
}
