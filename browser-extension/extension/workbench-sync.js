import { prepareDouyinSchedule, publishDouyinVideo } from "./douyin-publish.js";
import { readPublication } from "./publication.js";
import { prepareBilibiliDeclaration, preparePlatformSchedule, publishPlatformVideo } from "./platform-video-publish.js";
import { rememberOfficialEditor } from "./official-editor.js";
import { appendTagsToDescription } from "./shared/payload.js";
import { pauseCreatorReads, runBackgroundCreatorRead } from "./creator-read-queue.js";
import { prepareBilibiliCreatorTab, withTabEditRetry } from "./workbench-accounts.js";

const ORIGINS = new Set(["http://127.0.0.1:8000", "http://127.0.0.1:5173"]);
const CHUNK_BYTES = 1024 * 1024;
const HEX_ID = /^[0-9a-f]{32}$/;
const ADAPTERS = new Map([
  ["wechat", "wechatChannels"],
  ["xiaohongshu", "xiaohongshu"],
  ["douyin", "douyin"],
  ["bilibili", "bilibili"],
  ["youtube", "youtube"],
  ["x", "x"],
  ["instagram", "instagram"],
]);
export const automaticPublishPlatforms = ["douyin", "wechat", "xiaohongshu", "bilibili"];
const active = new Map();
// Uploads can overlap. Canvas editors and native pickers need their tab
// to remain active until the editor has saved and verified its changes.
let editorQueue = Promise.resolve();

async function enterEditor(session) {
  if (!session.editorTurn) {
    const previous = editorQueue;
    const finished = new Promise(resolve => { session.releaseEditor = resolve; });
    editorQueue = previous.then(() => finished);
    session.editorTurn = previous;
    await reportProgress(session, "正在等待其他平台完成封面和表单设置");
  }
  let timeout;
  try {
    await Promise.race([session.editorTurn, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("其他平台仍在编辑，请稍后重新同步此账号。")), 180000);
    })]);
  } finally {
    clearTimeout(timeout);
  }
  if (session.closed) throw new Error("同步任务已结束");
  await withTabEditRetry(() => chrome.tabs.update(session.tabId, { active: true }));
}
function releaseEditor(session) {
  session.releaseEditor?.();
  session.releaseEditor = null;
  session.editorTurn = null;
}
const activeReadbacks = new Map();

export function hasWorkbenchSync() {
  return active.size > 0;
}

export function workbenchPlatformBusy(platform) {
  return active.has("") || active.has(platform);
}

export function workbenchPlatforms() {
  return [...ADAPTERS.keys()];
}

export async function startWorkbenchSync(taskId, sender, runAdapter, platform = "") {
  const origin = new URL(sender.url ?? "about:blank").origin;
  if (!ORIGINS.has(origin) || sender.frameId !== 0 || !HEX_ID.test(taskId)) {
    throw new Error("此页面无法启动工作台任务");
  }
  if (platform && !ADAPTERS.has(platform)) throw new Error("当前扩展不支持此平台");
  if ((!platform && active.size) || active.has("") || active.has(platform)) {
    throw new Error("已有平台正在同步，请等它完成后再试");
  }
  const endpoint = `${origin}/api/tasks/${taskId}/extension-sync`;
  const session = { origin, endpoint, taskId, tabId: null, frameId: null, startedAt: new Date().toISOString() };
  active.set(platform, session);
  const resumeReads = pauseCreatorReads(platform);
  try {
    const { "workbench.accountProfile": profile = "" } = await chrome.storage.local.get("workbench.accountProfile");
    session.profile = profile;
    const response = await fetch(endpoint, {
      method: "POST", headers: {
        "X-Zolytech-Sync": "1", "X-Zolytech-Profile": profile,
        "X-Zolytech-Auto-Publish": automaticPublishPlatforms.join(","), "X-Zolytech-Platform": platform,
        "X-Zolytech-Media": "1",
        "X-Zolytech-Xhs-Topics": "1",
        "X-Zolytech-Xhs-Cover-Verify": "1",
        "X-Zolytech-Saved-Cover-Verify": "1",
        "X-Zolytech-Douyin-Topics": "1",
        "X-Zolytech-Douyin-Landscape-Cover": "1",
        "X-Zolytech-Douyin-Dual-Cover": "1",
        "X-Zolytech-Douyin-Schedule": "1",
        "X-Zolytech-Native-Schedule": automaticPublishPlatforms.join(","),
        "X-Zolytech-Manual-Schedule": "1",
        "X-Zolytech-Bilibili-Manual-Declaration": "1",
        "X-Zolytech-Platform-Covers": "1",
        "X-Zolytech-Wechat-Cover-Target": "1",
        "X-Zolytech-Wechat-Cover-Verify": "1",
      },
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "工作台无法启动同步任务");
    session.data = data;
    const video = {
      id: data.asset.id, name: data.asset.filename, size: data.asset.size,
      type: "video/mp4", chunks: Math.ceil(data.asset.size / CHUNK_BYTES),
    };
    const coverFile = cover => cover ? { ...cover, name: cover.filename, chunks: Math.ceil(cover.size / CHUNK_BYTES) } : null;
    const tags = data.tags ?? [];
    const task = {
      title: data.title, description: data.description, tags, cover: coverFile(data.cover),
      secondaryCover: coverFile(data.secondary_cover),
      coverOrientation: data.cover_orientation,
      coverTarget: data.cover_target,
      nativeScheduleAt: data.native_schedule_at,
      bilibiliDeclaration: data.bilibili_declaration,
      publishDescription: data.platform === "bilibili" ? data.description : appendTagsToDescription(data.description, tags),
      video, workbenchAttempt: data.attempt_id, trackUpload: true,
      publishPlatform: data.platform,
      boundAccountId: automaticPublishPlatforms.includes(data.platform) ? data.publish_account_id : "",
      publishAccountId: data.publish_mode === "automatic" ? data.publish_account_id : "",
    };
    void finishSync(session, task, runAdapter).finally(() => {
      session.closed = true;
      releaseEditor(session);
      active.delete(platform);
      resumeReads();
    });
    return { ok: true };
  } catch (error) {
    active.delete(platform);
    resumeReads();
    throw error;
  }
}

async function finishSync(session, task, runAdapter) {
  let result;
  let topicSummary = "";
  try {
    const platformId = ADAPTERS.get(session.data.platform);
    if (!automaticPublishPlatforms.includes(session.data.platform) && (task.publishAccountId || task.nativeScheduleAt)) {
      throw new Error("该平台请在官网手动确认发布");
    }
    if (!platformId) throw new Error("当前扩展不支持此平台");
    if (platformId === "bilibili") await prepareBilibiliCreatorTab();
    const outcome = await runAdapter(task, platformId, {
      setTarget: (tabId, frameId) => Object.assign(session, { tabId, frameId }),
      hasStartedUpload: () => Boolean(session.uploadStarted),
      onLogin: (waiting, message) => reportProgress(session, message, waiting ? "waiting_login" : "syncing"),
      onStatus: ({ status, message }) => ["opening", "uploading"].includes(status) ? reportProgress(session, message) : undefined,
    });
    if (task.nativeScheduleAt && !outcome.uploadPending && !session.editorTurn &&
        ["wechat", "xiaohongshu"].includes(session.data.platform)) {
      await enterEditor(session);
    }
    result = { status: "ready", message: outcome.message || "已填好，待确认发表。" };
    const linked = new Set(outcome.topicResults?.filter(item => item.linked).map(item => item.tag) ?? []);
    const topicPlatform = { xiaohongshu: "小红书", douyin: "抖音" }[session.data.platform];
    const pendingTopics = topicPlatform ? task.tags.filter(tag => !linked.has(tag)) : [];
    const linkedTopics = task.tags.filter(tag => linked.has(tag));
    if (linkedTopics.length) topicSummary += ` 已关联：${linkedTopics.map(tag => "#" + tag).join("、")}。`;
    if (pendingTopics.length) topicSummary += ` 待选择：${pendingTopics.map(tag => "#" + tag).join("、")}。`;
    if (session.data.publish_mode === "manual" || task.cover || automaticPublishPlatforms.includes(session.data.platform)) {
      await rememberOfficialEditor(session.origin, session.taskId, session.data.attempt_id, session.tabId,
        session.frameId, session.data.platform).catch(() => {});
    }
    const incompletePair = task.secondaryCover && (!outcome.coverProof || !outcome.secondaryCoverProof);
    if (outcome.uploadPending) {
      result = { status: "cover_pending", message: outcome.message };
    } else if (incompletePair || task.cover && (platformId === "xiaohongshu" ? outcome.coverVerified !== true :
        automaticPublishPlatforms.includes(session.data.platform) && !outcome.coverProof)) {
      result = { status: "cover_pending", message: "封面待确认。请打开原发布页核对实际封面。" };
    } else if (pendingTopics.length) {
      result.message = `请在${topicPlatform}发布页核对待选择的话题后手动发表。`;
    } else if (task.publishAccountId && task.cover && outcome.warnings?.length) {
      result.message = "视频和文案已同步，平台未确认封面。请在官网检查封面。";
    } else if (task.publishAccountId) {
      task.coverProof = outcome.coverProof;
      task.secondaryCoverProof = outcome.secondaryCoverProof;
      const armDispatch = async () => {
        const response = await fetch(session.endpoint + "/dispatch", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Zolytech-Sync": "1", "X-Zolytech-Profile": session.profile },
          body: JSON.stringify({ attempt_id: session.data.attempt_id, account_id: task.publishAccountId }),
          redirect: "error", signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) throw new Error("工作台未授权这次发布，请核对任务状态。");
        session.dispatchArmed = true;
      };
      result = platformId === "douyin"
        ? await publishDouyinVideo(session.tabId, task, armDispatch)
        : await publishPlatformVideo(session, task, armDispatch);
    }
    if (outcome.warnings?.length && (pendingTopics.length || ["ready", "cover_pending"].includes(result.status))) {
      result.message += ` ${outcome.warnings.join("；")}`;
    }
    if (!result.platformRejected && task.nativeScheduleAt && ["ready", "cover_pending"].includes(result.status)) {
      const manual = session.data.publish_mode === "manual";
      if (outcome.uploadPending) {
        result.message += " 请在上传完成后核对预约时间。";
      } else if (manual || pendingTopics.length || result.status === "cover_pending") {
        let scheduleError = "";
        const prepared = await (platformId === "douyin"
          ? prepareDouyinSchedule(session.tabId, task.nativeScheduleAt)
          : preparePlatformSchedule(session.tabId, session.frameId, session.data.platform, task.nativeScheduleAt))
          .catch(error => {
            scheduleError = error.message;
            return false;
          });
        if (manual && prepared && result.status === "ready" && !pendingTopics.length) {
          result.message = "视频和预约时间已填好，请打开原发布页核对并提交预约。";
        } else {
          result.message += prepared ? " 请在原发布页核对后提交预约。" : " 预约时间未填好。" + (scheduleError || "请在原发布页设置预约时间后再提交。");
        }
      } else {
        result.message = `平台预约待确认。${result.message}`;
      }
    }
    if (session.data.publish_mode === "manual" && platformId === "bilibili" && task.bilibiliDeclaration) {
      const saved = await prepareBilibiliDeclaration(session.tabId, session.frameId, task.bilibiliDeclaration).catch(() => false);
      result.message += saved ? " B 站创作声明已填好。" : " B 站创作声明未填好，请在原投稿页核对。";
    }
    if (outcome.formIssue && result.status === "ready") result.message += " " + outcome.formIssue;
  } catch (error) {
    result = session.dispatchArmed
      ? { status: "uncertain", message: "发布页发生变化，未能确认结果。请先查看平台作品管理。" }
      : { status: error.beforeUpload && !session.uploadStarted ? "launch_failed" : "failed", message: String(error.message || error) };
  }
  result.message += topicSummary;
  for (let index = 0; index < 3; index += 1) {
    try {
      await saveSyncStatus(session, result);
      return;
    } catch (error) {
      console.warn("Workstation sync result could not be saved", error);
    }
    if (index < 2) await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

function reportProgress(session, message, status = "syncing") {
  return saveSyncStatus(session, { status, message })
    .catch(error => console.warn("Workstation sync progress could not be saved", error));
}

export async function reportWorkbenchProgress(attemptId, patch, sender) {
  const session = checkWorkbenchTarget(attemptId, sender);
  if (patch?.enterEditor === true) await enterEditor(session);
  if ((patch?.videoAccepted || patch?.handoffWaiting) && session.data.platform === "wechat" && session.uploadStarted) {
    releaseEditor(session);
  }
  if (patch?.resumePreview && session.data.platform === "wechat" && session.uploadStarted &&
      !session.previewResumed && ![...active.values()].some(item => item.editorTurn)) {
    // A backgrounded player may defer loading its metadata. Resume once
    // after competing editors finish, without reassigning the file.
    const tab = await withTabEditRetry(() => chrome.tabs.update(session.tabId, { active: true })).catch(() => null);
    session.previewResumed = Boolean(tab);
  }
  if ((patch?.status === "uploading" || patch?.status === "filling") && typeof patch.message === "string") {
    await reportProgress(session, patch.message);
  }
  return { ok: true };
}

async function saveSyncStatus(session, { status, message, work_id }) {
  const response = await fetch(session.endpoint, {
    method: "PATCH", headers: { "Content-Type": "application/json", "X-Zolytech-Profile": session.profile },
    body: JSON.stringify({ status, message: message.slice(0, 500), attempt_id: session.data.attempt_id, work_id }),
    redirect: "error", signal: AbortSignal.timeout(10000),
  });
  if (!response.ok && response.status !== 409) throw new Error(`状态回传失败 (${response.status})`);
}

async function checkPublishStatus(endpoint, profile, background, windowId) {
  const key = profile + "|" + endpoint;
  if (activeReadbacks.has(key)) return activeReadbacks.get(key);
  const pending = readAndSavePublication(endpoint, profile, background, windowId);
  activeReadbacks.set(key, pending);
  try {
    return await pending;
  } finally {
    activeReadbacks.delete(key);
  }
}

async function readAndSavePublication(endpoint, profile, background, windowId) {
  const headers = { "X-Zolytech-Sync": "1", "X-Zolytech-Profile": profile, "X-Zolytech-Maintenance": "1" };
  const response = await fetch(endpoint, { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
  const task = await response.json();
  if (!response.ok) throw Object.assign(new Error(task.detail || "无法读取作品编号"), { terminal: [404, 409].includes(response.status) });
  const reportNote = (message, completed = false) => fetch(endpoint.replace(/extension-publish-status$/, "readback-note"), {
    method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ message: String(message).slice(0, 240), attempt_id: task.attempt_id, completed }),
    redirect: "error", signal: AbortSignal.timeout(5000),
  }).catch(() => {});
  let observation;
  try {
    observation = await runBackgroundCreatorRead(
      () => readPublication(task, background, windowId), background ? 1 : 2, task.platform);
  } catch (error) {
    await reportNote(error.message || "官网作品状态读取失败");
    throw error;
  }
  const status = observation?.status;
  if (status) {
    const saved = await fetch(endpoint, {
      method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(observation),
      redirect: "error", signal: AbortSignal.timeout(8000),
    });
    if (!saved.ok) {
      const message = (await saved.json()).detail || "作品状态回传失败";
      await reportNote(message, [409, 422].includes(saved.status));
      throw new Error(message);
    }
  } else if (observation?.note) {
    await reportNote(observation.note, observation.completed === true);
  }
  return { ok: true, pending: !status, review: status === "review" };
}

export async function checkWorkbenchPublishStatus(taskId, sender, background = false) {
  const origin = new URL(sender.url ?? "about:blank").origin;
  if (!ORIGINS.has(origin) || sender.frameId !== 0 || !HEX_ID.test(taskId)) throw new Error("此页面无法核对作品状态");
  const { "workbench.accountProfile": profile = "" } = await chrome.storage.local.get("workbench.accountProfile");
  return checkPublishStatus(`${origin}/api/tasks/${taskId}/extension-publish-status`, profile, background, sender.tab?.windowId);
}

export function checkWorkbenchTarget(attemptId, sender) {
  const session = attemptId && [...active.values()].find(item => item.data?.attempt_id === attemptId);
  if (!session || sender.tab?.id !== session.tabId || sender.frameId !== session.frameId) {
    throw new Error("此页面无法读取该同步任务");
  }
  return session;
}

export async function getWorkbenchChunk(attemptId, index, sender, kind = "video") {
  const { origin, data } = checkWorkbenchTarget(attemptId, sender);
  const asset = { video: data.asset, cover: data.cover, secondaryCover: data.secondary_cover }[kind];
  if (!asset) throw new Error("找不到该任务的素材");
  const { id, size } = asset;
  if (!HEX_ID.test(id) || !Number.isInteger(index) || index < 0 || index >= Math.ceil(size / CHUNK_BYTES)) {
    throw new Error("视频分片无效");
  }
  const start = index * CHUNK_BYTES;
  const end = Math.min(start + CHUNK_BYTES, size) - 1;
  const response = await fetch(`${origin}/api/${kind === "video" ? "assets" : "covers"}/${id}`, {
    headers: { Range: `bytes=${start}-${end}` }, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 206 || response.headers.get("Content-Range") !== `bytes ${start}-${end}/${size}`) {
    throw new Error("从工作台读取视频失败，请重试");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== end - start + 1) throw new Error("工作台返回的视频分片不完整");
  const parts = [];
  for (let i = 0; i < bytes.length; i += 16384) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 16384)));
  }
  return { ok: true, chunk: btoa(parts.join("")) };
}

export async function getWorkbenchCoverPreview(attemptId, address, sender) {
  const { data } = checkWorkbenchTarget(attemptId, sender);
  if (!data.cover) throw new Error("此任务无需封面核验");
  const url = coverPreviewUrl(data.platform, address);
  const response = await fetch(url.href, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(8000) });
  return readCoverPreview(response);
}

export function coverPreviewUrl(platform, address) {
  const hosts = {
    xiaohongshu: ["xhscdn.com"], douyin: ["douyinpic.com", "byteimg.com", "douyincdn.com", "douyinstatic.com", "p0-creator-media-private.douyin.com"],
    bilibili: ["hdslb.com", "archive.biliimg.com"], wechat: ["finder.video.qq.com", "qpic.cn"],
  }[platform];
  const url = new URL(address);
  if (!hosts?.some(host => url.hostname === host || url.hostname.endsWith("." + host)) ||
      !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.port) {
    throw new Error(`无法核验此封面图片来源（${url.hostname || url.protocol}）`);
  }
  // Chromium upgrades insecure image addresses on the HTTPS editor. Make
  // the same upgrade when re-reading the saved preview for pixel comparison.
  url.protocol = "https:";
  return url;
}

async function readCoverPreview(response) {
  if (!response.ok) throw new Error(`官网封面图片读取失败（HTTP ${response.status}）`);
  const responseType = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() ?? "";
  const mediaType = responseType === "image/jpg" ? "image/jpeg" : responseType;
  const imageTypes = ["image/jpeg", "image/png", "image/webp", "image/avif"];
  const genericType = !mediaType || mediaType === "application/octet-stream";
  const maxBytes = 10 * 1024 * 1024;
  if ((!genericType && !imageTypes.includes(mediaType)) ||
      Number(response.headers.get("Content-Length")) > maxBytes || !response.body) {
    throw new Error("官网未返回可读取的封面图片");
  }
  const reader = response.body.getReader();
  const parts = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > maxBytes) throw new Error("官网封面图片过大");
      for (let i = 0; i < value.length; i += 16384) parts.push(String.fromCharCode(...value.subarray(i, i + 16384)));
    }
    const bytes = parts.join("");
    const verifiedType = genericType ? coverMediaType(bytes) : mediaType;
    if (!verifiedType) throw new Error("官网返回的封面文件不是可识别的图片");
    return { ok: true, chunk: btoa(bytes), mediaType: verifiedType };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export function coverMediaType(bytes) {
  if (bytes.startsWith("\xFF\xD8\xFF")) return "image/jpeg";
  if (bytes.startsWith("\x89PNG\r\n\x1A\n")) return "image/png";
  if (bytes.startsWith("RIFF") && bytes.slice(8, 12) === "WEBP") return "image/webp";
  if (bytes.slice(4, 8) === "ftyp" && /^avi[fs]$/.test(bytes.slice(8, 12))) return "image/avif";
  return "";
}
