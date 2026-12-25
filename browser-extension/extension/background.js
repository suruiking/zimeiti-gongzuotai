import { PLATFORM_CONFIGS, PLATFORM_ORDER } from "./shared/payload.js";
import { openWechatPublisherTab, openWorkbenchAccount, prepareBilibiliCreatorTab, verifyPublisherAccount, withTabEditRetry, workbenchAccountStates } from "./workbench-accounts.js";
import { collectCreatorMetrics } from "./creator-metrics.js";
import { readWechatVideoMetrics } from "./workbench-metrics.js";
import { startDouyinUploadCapture } from "./douyin-publish.js";
import { openOfficialEditor } from "./official-editor.js";
import {
  automaticPublishPlatforms, checkWorkbenchPublishStatus, checkWorkbenchTarget, getWorkbenchChunk, getWorkbenchCoverPreview, hasWorkbenchSync, reportWorkbenchProgress, startWorkbenchSync, workbenchPlatformBusy, workbenchPlatforms,
} from "./workbench-sync.js";

const TASK_KEY = "publisher.currentTask";
const STATUS_KEY = "publisher.status";
const FILE_PREFIX = "publisher.file";
const WORKBENCH_PROTOCOL = 2;
const PUBLISH_REVISION = 7;

let isProcessing = false;
let pollingQueue = false;
const queueOrigins = new Set(["http://127.0.0.1:8000", "http://127.0.0.1:5173"]);
let nextAccountCheck = 0;

async function saveWorkbenchAccountReport(origin, profile, { accounts, identities }) {
  await fetch(origin + "/api/accounts/login-states", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Zolytech-Worker": "1", "X-Zolytech-Profile": profile, "X-Zolytech-Browser": "ego" },
    body: JSON.stringify({ accounts, identities }), signal: AbortSignal.timeout(4000),
  });
}

async function reportWorkbenchAccounts(origin, profile) {
  if (Date.now() < nextAccountCheck || hasWorkbenchSync()) return;
  nextAccountCheck = Date.now() + 12000;
  try {
    await saveWorkbenchAccountReport(origin, profile, await workbenchAccountStates());
  } catch (error) {
    console.warn("暂时无法更新账号登录状态", error.message);
  }
}

async function pollWorkbenchQueue() {
  if (pollingQueue) return;
  pollingQueue = true;
  try {
    const settings = await chrome.storage.local.get(["workbench.accountProfile", "workbench.backgroundQueue", "workbench.queueOrigin", "workbench.egoBound"]);
    if (!settings["workbench.backgroundQueue"] || !settings["workbench.egoBound"]) return;
    const profile = settings["workbench.accountProfile"] ?? "";
    const queueOrigin = settings["workbench.queueOrigin"] ?? "http://127.0.0.1:8000";
    if (!queueOrigins.has(queueOrigin)) return;
    const response = await fetch(queueOrigin + "/api/publish/queue-worker?include_editors=true", {
      headers: { "X-Zolytech-Worker": "1", "X-Zolytech-Profile": profile, "X-Zolytech-Browser": "ego",
        "X-Zolytech-Publish-Revision": String(PUBLISH_REVISION) },
      cache: "no-store", signal: AbortSignal.timeout(4000),
    });
    await chrome.storage.session.set({ "workbench.queueStatus": { connected: response.ok, status: response.status } });
    if (!response.ok || isProcessing) return;
    const payload = await response.json();
    for (const command of payload.editors ?? []) {
      let result;
      try {
        result = await openOfficialEditor(command.task_id, { url: queueOrigin, frameId: 0 });
      } catch (error) {
        result = { ok: false, error: String(error.message || error).slice(0, 500) };
      }
      await fetch(queueOrigin + "/api/publish/editor-worker/" + command.id, {
        method: "POST", headers: { "Content-Type": "application/json", "X-Zolytech-Worker": "1", "X-Zolytech-Profile": profile },
        body: JSON.stringify(result), signal: AbortSignal.timeout(4000),
      }).catch(() => {});
    }
    const tasks = (Array.isArray(payload) ? payload : payload.tasks).filter(task => !workbenchPlatformBusy(task.platform));
    if (!tasks.length) {
      if (payload.check_accounts) void reportWorkbenchAccounts(queueOrigin, profile);
      return;
    }
    const { identities = {} } = await workbenchAccountStates().catch(() => ({}));
    for (const task of tasks) {
      if (isProcessing) break;
      try {
        if (task.external_id && identities[task.platform] && task.external_id !== identities[task.platform]) {
          throw new Error("当前登录 ID 与任务绑定账号不同，请切换正确账号后重试。");
        }
        await startWorkbenchSync(task.id, { url: queueOrigin, frameId: 0 }, processSinglePlatform, task.platform);
      } catch (error) {
        if (/已有平台正在同步|扩展还有同步任务|正在同步或已填好/.test(error.message)) continue;
        await fetch(queueOrigin + "/api/tasks/" + task.id + "/queue-sync", {
          method: "PATCH", headers: { "Content-Type": "application/json", "X-Zolytech-Sync": "1" },
          body: JSON.stringify({ message: String(error.message || error).slice(0, 500) }),
          signal: AbortSignal.timeout(4000),
        }).catch(() => {});
      }
    }
  } catch (error) {
    // The local workbench may be stopped. The next poll will reconnect.
    await chrome.storage.session.set({ "workbench.queueStatus": { connected: false, error: String(error.message || error) } }).catch(() => {});
  } finally {
    pollingQueue = false;
  }
}

// The periodic alarm also restores polling if Chromium suspends the worker.
const queueAlarm = "workbench.publishQueue";
let queueTimer;
async function configureQueueWorker() {
  const settings = await chrome.storage.local.get("workbench.backgroundQueue");
  if (settings["workbench.backgroundQueue"]) {
    await prepareBilibiliCreatorTab().catch(error => console.warn("无法设置 B 站创作中心通知权限", error.message));
    if (!queueTimer) queueTimer = setInterval(() => void pollWorkbenchQueue(), 2500);
    if (!await chrome.alarms.get(queueAlarm)) await chrome.alarms.create(queueAlarm, { periodInMinutes: 0.5 });
    void pollWorkbenchQueue();
  } else {
    clearInterval(queueTimer);
    queueTimer = undefined;
    await chrome.alarms.clear(queueAlarm);
  }
}
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === queueAlarm) void pollWorkbenchQueue(); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && ("workbench.backgroundQueue" in changes || "workbench.queueOrigin" in changes)) {
    void configureQueueWorker().catch(() => {});
  }
});
void configureQueueWorker().catch(() => {});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((response) => sendResponse(response ?? { ok: true }))
    .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
  return true;
});

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "WORKBENCH_CAPABILITIES": {
      const { "workbench.accountProfile": profile = "", "workbench.egoBound": egoBound = false, "workbench.queueOrigin": queueOrigin } =
        await chrome.storage.local.get(["workbench.accountProfile", "workbench.egoBound", "workbench.queueOrigin"]);
      return { ok: true, protocol: WORKBENCH_PROTOCOL, platforms: workbenchPlatforms(), accountStatus: true, backgroundMaintenance: true, accountProfiles: true, accountProfileDetails: true, wechatMetrics: 4, autoPublish: true, autoPublishPlatforms: automaticPublishPlatforms, parallelSync: true, officialEditor: true, mediaSync: true, publishRevision: PUBLISH_REVISION, bilibiliManualDeclaration: true, extensionVersion: chrome.runtime.getManifest().version, profile, egoBound, queueOrigin };
    }
    case "WORKBENCH_MAINTENANCE": {
      const url = new URL(sender.url ?? "about:blank");
      const windowId = sender.tab?.windowId;
      if (!queueOrigins.has(url.origin) || url.pathname !== "/maintenance-space" ||
          sender.frameId !== 0 || !Number.isInteger(windowId) ||
          !Array.isArray(message.taskIds) || message.taskIds.length > 3 ||
          message.taskIds.some(id => !/^[0-9a-f]{32}$/.test(id))) {
        throw new Error("此页面无法运行后台采集或回查");
      }
      for (const taskId of message.taskIds) {
        await checkWorkbenchPublishStatus(taskId, sender, true).catch(error =>
          console.warn("作品回查未完成", error.message));
      }
      if (message.collectMetrics === true) await collectCreatorMetrics(url.origin, windowId);
      return { ok: true };
    }
    case "WORKBENCH_WECHAT_METRICS":
      if (sender.frameId !== 0 || !["http://127.0.0.1:8000", "http://127.0.0.1:5173"].includes(new URL(sender.url ?? "about:blank").origin)) {
        throw new Error("此页面无法读取作品数据。");
      }
      return readWechatVideoMetrics(sender.tab?.windowId);
    case "WORKBENCH_ACCOUNT_OPEN":
    case "WORKBENCH_ACCOUNT_STATUS": {
      const origin = new URL(sender.url ?? "about:blank").origin;
      if (sender.frameId !== 0 || !["http://127.0.0.1:8000", "http://127.0.0.1:5173"].includes(origin)) {
        throw new Error("此页面无法访问账号管理。");
      }
      if (message.type === "WORKBENCH_ACCOUNT_OPEN") return openWorkbenchAccount(message.platform, sender.tab);
      const result = await workbenchAccountStates();
      const settings = await chrome.storage.local.get(["workbench.egoBound", "workbench.queueOrigin"]);
      if (settings["workbench.egoBound"] && settings["workbench.queueOrigin"] === origin) {
        await saveWorkbenchAccountReport(origin, result.profile, result).catch(() => {});
      }
      return result;
    }
    case "WORKBENCH_SYNC":
      if (message.protocol !== WORKBENCH_PROTOCOL) {
        throw new Error("工作台页面版本较旧，请刷新后再同步。");
      }
      if (isProcessing) throw new Error("扩展还有同步任务，请稍后再试");
      return startWorkbenchSync(message.taskId, sender, processSinglePlatform, message.platform);
    case "WORKBENCH_PUBLISH_STATUS":
      throw new Error("请刷新工作台，从后台 Space 核对作品。");
    case "WORKBENCH_OPEN_EDITOR":
      return openOfficialEditor(message.taskId, sender);
    case "WORKBENCH_VIDEO_CHUNK":
      return getWorkbenchChunk(message.attemptId, message.index, sender, message.kind);
    case "WORKBENCH_COVER_PREVIEW":
      return getWorkbenchCoverPreview(message.attemptId, message.url, sender);
    case "WORKBENCH_SYNC_PROGRESS":
      return reportWorkbenchProgress(message.attemptId, message.patch, sender);
    case "WORKBENCH_KEEPALIVE":
      checkWorkbenchTarget(message.attemptId, sender);
      return { ok: true };
    case "WORKBENCH_UPLOAD_START": {
      const session = checkWorkbenchTarget(message.attemptId, sender);
      if (session.data.platform === "douyin" && session.data.publish_mode === "automatic") {
        await startDouyinUploadCapture(session.tabId, session.frameId, message.attemptId).catch(() => {});
      }
      session.uploadStarted = true;
      return { ok: true };
    }
    case "START_SYNC":
      if (isProcessing || hasWorkbenchSync()) throw new Error("扩展还有同步任务，请稍后再试");
      await startSync(message.task);
      return { ok: true };
    case "GET_STATE":
      return getState();
    case "RETRY_PLATFORM":
      if (isProcessing || hasWorkbenchSync()) throw new Error("扩展还有同步任务，请稍后再试");
      await retryPlatform(message.platformId);
      return { ok: true };
    case "GET_FILE_META":
      return getFileMeta(message.kind);
    case "GET_FILE_CHUNK":
      return getFileChunk(message.kind, message.index);
    case "CONTENT_STATUS":
      await updatePlatformStatus(message.platformId, message.patch);
      return { ok: true };
    default:
      return { ok: false, error: "未知消息类型" };
  }
}

async function startSync(task) {
  await chrome.storage.local.set({
    [TASK_KEY]: task,
    [STATUS_KEY]: createInitialStatus(task),
  });

  processQueue(task).catch((error) => {
    console.error("Sync queue failed", error);
  });
}

async function retryPlatform(platformId) {
  const { [TASK_KEY]: task } = await chrome.storage.local.get(TASK_KEY);
  if (!task) {
    throw new Error("没有可重试的同步任务，请先在工作台开始同步");
  }
  if (!task.platforms?.[platformId]) {
    throw new Error("这个平台没有包含在当前任务中");
  }

  processSinglePlatform(task, platformId, { reuseExistingTab: true }).catch((error) => {
    console.error("Retry failed", error);
  });
}

async function processQueue(task) {
  if (isProcessing) {
    throw new Error("已有同步任务正在执行");
  }

  isProcessing = true;
  try {
    for (const item of task.queue) {
      try {
        await processSinglePlatform(task, item.id);
      } catch (error) {
        console.error(`${item.id} sync failed`, error);
      }
    }
  } finally {
    isProcessing = false;
  }
}

async function processSinglePlatform(task, platformId, {
  reuseExistingTab = false, setTarget, hasStartedUpload, onLogin,
  onStatus = patch => updatePlatformStatus(platformId, patch),
} = {}) {
  const config = PLATFORM_CONFIGS[platformId];
  if (!config) {
    throw new Error(`未知平台：${platformId}`);
  }

  try {
    await onStatus({
      status: "opening",
      message: `正在打开 ${config.name}`,
      active: true,
      updatedAt: new Date().toISOString(),
    });

    const tab = reuseExistingTab && !config.uploadEntry ? await findExistingPlatformTab(config) : null;
    const backgroundWechat = task.workbenchAttempt && platformId === "wechatChannels";
    const address = config.uploadEntry || config.url;
    const activeTab = tab || (backgroundWechat ? await openWechatPublisherTab(address) :
      await withTabEditRetry(() => chrome.tabs.create({ url: address, active: true })));
    if (tab?.id) {
      await withTabEditRetry(() => chrome.tabs.update(tab.id, { active: true }));
    }
    // Don't steal focus from another platform's uploader or canvas editor.
    if (task.workbenchAttempt && !automaticPublishPlatforms.includes(task.publishPlatform) &&
        !task.nativeScheduleAt && Number.isInteger(activeTab.windowId)) {
      await chrome.windows.update(activeTab.windowId, { focused: true }).catch(() => {});
    }
    await onStatus({
      status: "uploading",
      message: tab ? "已复用打开的页面，正在注入同步脚本" : "页面已打开，正在注入同步脚本",
      active: true,
    });

    const run = async () => {
      const expectedAccountId = task.boundAccountId || task.publishAccountId;
      if (expectedAccountId &&
          !await verifyPublisherAccount(activeTab.id, task.publishPlatform, expectedAccountId)) {
        throw Object.assign(new Error("上传前无法核对当前账号。请打开此任务的账号窗口，登录绑定的账号后重试。"),
          { beforeUpload: true });
      }
      return runPlatformAdapter(activeTab.id, config, task, setTarget);
    };
    const result = task.workbenchAttempt
      ? await runWorkbenchTab(activeTab.id, config, run, hasStartedUpload, onLogin)
      : await waitForTabComplete(activeTab.id).then(run);

    await onStatus({
      status: result.warnings?.length ? "warning" : "ready",
      message: result.message || "已填充，等待人工确认发布",
      warnings: result.warnings || [],
      active: false,
      updatedAt: new Date().toISOString(),
    });
    return result;
  } catch (error) {
    await onStatus({
      status: "failed",
      message: error.message || `${config.name} 同步失败`,
      active: false,
      updatedAt: new Date().toISOString(),
    });
    throw error;
  }
}

async function runPlatformAdapter(tabId, config, task, setTarget) {
  await injectAdapterScripts(tabId, config.adapterFile);
  const frameId = ["wechatChannels", "youtube", "x", "instagram"].includes(config.id)
    ? 0 : await findBestFrameForPlatform(tabId, config.id);
  setTarget?.(tabId, frameId);
  const result = await sendTabMessage(tabId, {
    type: "RUN_PUBLISHER_ADAPTER", platformId: config.id, task,
  }, frameId);
  if (!result?.ok) throw new Error(result?.error || `${config.name} 同步失败`);
  return result;
}

const PAGE_TRANSITION = /message (?:channel|port) closed|receiving end does not exist|frame (?:was removed|with id)|no document|document unloaded|上传控件已切换/i;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runWorkbenchTab(tabId, config, run, hasStartedUpload, onLogin) {
  const deadline = Date.now() + 3 * 60 * 1000;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await waitForWorkbenchPage(tabId, config, deadline, onLogin, hasStartedUpload);
    try {
      return await run();
    } catch (error) {
      if (!PAGE_TRANSITION.test(error.message)) throw error;
      if (hasStartedUpload()) {
        throw new Error("上传后平台页面发生了切换，请先在官方页面核对视频，确认需要时再重试。");
      }
      if (attempt === 2) throw new Error("平台页面反复切换，请确认已进入发布页后重试。");
      await delay(500);
    }
  }
}

async function waitForWorkbenchPage(tabId, config, deadline, onLogin, hasStartedUpload) {
  const target = new URL(config.url);
  let waiting = false;
  let returnedToUpload = false;
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(error => {
      if (!/no tab with id|tab (?:was )?closed/i.test(error.message)) throw error;
      throw new Error(hasStartedUpload()
        ? "上传后官方发布页已关闭。请先到平台核对当前视频，再决定是否重试。"
        : "官方发布页在上传前关闭，视频尚未同步。请重新打开账号窗口后重试。");
    });
    const url = tab.url && new URL(tab.url);
    if (url && /^https?:$/.test(url.protocol)) {
      const needsLogin = url.origin !== target.origin || /^\/(?:i\/flow|accounts)\/login/.test(url.pathname) || /\/(?:login|signin)(?:[./]|$)/i.test(url.pathname);
      if (needsLogin && !waiting) {
        waiting = true;
        await onLogin(true, `请在${config.name}页面完成登录，之后会自动继续。`);
      } else if (!needsLogin && tab.status === "complete" && !tab.pendingUrl) {
        const needsUploadPage = !config.uploadEntry && url.pathname !== target.pathname;
        if (needsUploadPage && (waiting || config.id === "xiaohongshu") && !returnedToUpload) {
          returnedToUpload = true;
          await chrome.tabs.update(tabId, { url: config.url });
          await delay(600);
          continue;
        }
        if (needsUploadPage && config.id === "xiaohongshu") {
          throw new Error("小红书未进入视频投稿页，请在账号窗口检查官网提示后重试。");
        }
        if (waiting) await onLogin(false, "已登录，正在继续同步视频和文案。");
        return;
      }
    }
    // Checking the tab also keeps the MV3 worker available during manual sign-in.
    await delay(1000);
  }
  throw new Error("等待平台登录或页面加载超时，请确认已登录后重试。");
}

async function findExistingPlatformTab(config) {
  const origin = new URL(config.url).origin;
  const tabs = await chrome.tabs.query({ url: `${origin}/*` });
  return (
    tabs
      .filter((tab) => typeof tab.id === "number" && tab.url?.startsWith(origin))
      .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))[0] || null
  );
}

async function injectAdapterScripts(tabId, adapterFile) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ["content/runner.js", adapterFile],
    });
  } catch (error) {
    console.warn("All-frame injection failed, falling back to main frame", error);
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content/runner.js", adapterFile],
    });
  }
}

async function findBestFrameForPlatform(tabId, platformId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (id) => window.ShortVideoPublisherUtils?.probePlatform?.(id) || { score: 0, reasons: [] },
      args: [platformId],
    });

    const best = results
      .filter((item) => item.result && item.result.score > 0)
      .sort((a, b) => b.result.score - a.result.score)[0];

    return best?.frameId ?? 0;
  } catch (error) {
    console.warn("Frame probing failed, using main frame", error);
    return 0;
  }
}

function sendTabMessage(tabId, message, frameId) {
  return new Promise((resolve, reject) => {
    const options = Number.isInteger(frameId) ? { frameId } : undefined;
    chrome.tabs.sendMessage(tabId, message, options, (response) => {
      const lastError = chrome.runtime.lastError;
      if (lastError) {
        reject(new Error(lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

function waitForTabComplete(tabId) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error("页面加载超时"));
    }, 60000);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (tab.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    });
  });
}

async function getState() {
  const result = await chrome.storage.local.get([TASK_KEY, STATUS_KEY]);
  return {
    ok: true,
    task: result[TASK_KEY] || null,
    status: result[STATUS_KEY] || {},
  };
}

async function getFileMeta(kind) {
  const result = await chrome.storage.local.get(metaKey(kind));
  const descriptor = result[metaKey(kind)];
  if (!descriptor) {
    throw new Error(`缺少${kind === "video" ? "视频" : "封面"}文件`);
  }
  return { ok: true, descriptor };
}

async function getFileChunk(kind, index) {
  const key = chunkKey(kind, index);
  const result = await chrome.storage.local.get(key);
  const chunk = result[key];
  if (typeof chunk !== "string") {
    throw new Error(`文件分片缺失：${kind} #${index}`);
  }
  return { ok: true, chunk };
}

async function updatePlatformStatus(platformId, patch) {
  const result = await chrome.storage.local.get(STATUS_KEY);
  const status = result[STATUS_KEY] || {};
  status[platformId] = {
    ...(status[platformId] || {}),
    ...patch,
  };
  await chrome.storage.local.set({ [STATUS_KEY]: status });
}

function createInitialStatus(task) {
  return Object.fromEntries(
    PLATFORM_ORDER.map((id) => [
      id,
      {
        status: task.platforms?.[id] ? "pending" : "idle",
        message: task.platforms?.[id] ? "等待同步" : "未选择",
        active: false,
      },
    ]),
  );
}

function metaKey(kind) {
  return `${FILE_PREFIX}.${kind}.meta`;
}

function chunkKey(kind, index) {
  return `${FILE_PREFIX}.${kind}.chunk.${index}`;
}
