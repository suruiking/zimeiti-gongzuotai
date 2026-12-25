import { verifyDouyinPublisher } from "./workbench-accounts.js";

const creator = "https://creator.douyin.com";

export function startDouyinUploadCapture(tabId, frameId, attemptId) {
  return chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] }, world: "MAIN",
    func: captureDouyinUpload, args: [attemptId],
  });
}

// Install before assigning the file. The creator page can fill the default resource
// timing buffer before the video upload has even started.
export function captureDouyinUpload(attemptId) {
  if (location.origin !== "https://creator.douyin.com" || location.pathname !== "/creator-micro/content/upload") return;
  window.__zolytechDouyinUpload?.stop();
  const startedAt = performance.now();
  const videoIds = new Set();
  let replaced = false;
  const record = entries => {
    for (const entry of entries) {
      if (entry.startTime < startedAt) continue;
      const url = new URL(entry.name, location.origin);
      if (url.origin !== location.origin || url.pathname !== "/web/api/media/video/transend/") continue;
      const ids = url.searchParams.getAll("video_id");
      if (ids.length === 1 && /^v[A-Za-z0-9_-]{12,100}$/.test(ids[0])) videoIds.add(ids[0]);
    }
  };
  const observer = new PerformanceObserver(list => record(list.getEntries()));
  observer.observe({ type: "resource" });
  const events = new AbortController();
  document.addEventListener("change", event => {
    if (event.isTrusted && event.target?.matches?.('input[type="file"]') &&
        [...event.target.files].some(file => file.type.startsWith("video/") || /\.mp4$/i.test(file.name))) replaced = true;
  }, { capture: true, signal: events.signal });
  document.addEventListener("drop", event => {
    if (event.isTrusted && event.dataTransfer?.files.length) replaced = true;
  }, { capture: true, signal: events.signal });
  const stop = () => {
    observer.disconnect();
    events.abort();
    clearTimeout(timeout);
  };
  const timeout = setTimeout(stop, 6 * 60 * 1000);
  window.__zolytechDouyinUpload = {
    attemptId, videoIds, stop,
    get replaced() { return replaced; },
    flush: () => record(observer.takeRecords()),
  };
}

export async function publishDouyinVideo(tabId, task, armDispatch) {
  const inspect = (click = false, videoId = "", setSchedule = false) => chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "MAIN",
    func: inspectDouyinEditor,
    args: [{
      title: task.title, description: task.tags?.length ? task.description : task.publishDescription ?? task.description,
      topics: task.tags, attemptId: task.workbenchAttempt, click, videoId,
      coverId: task.cover?.id, coverOrientation: task.coverOrientation, coverProof: task.coverProof,
      secondaryCoverId: task.secondaryCover?.id, secondaryCoverProof: task.secondaryCoverProof,
      scheduledAt: task.nativeScheduleAt, setSchedule,
    }],
  }).then(([response]) => response?.result);
  const deadline = Date.now() + 25000;
  let initial = await inspect(false, "", Boolean(task.nativeScheduleAt));
  while (initial?.waiting && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 700));
    initial = await inspect();
  }
  if (initial?.coverPending) return { status: "cover_pending", message: initial.reason };
  if (!initial?.videoId) {
    const reason = initial?.reason || "未找到抖音视频发布页。";
    if (task.nativeScheduleAt) return { status: "failed", message: `抖音预约未提交。${reason}` };
    return { status: "ready", message: `已填文案。${reason}请在抖音页面检查后手动发表。` };
  }
  if (!await verifyDouyinPublisher(tabId, task.publishAccountId)) {
    if (task.nativeScheduleAt) return { status: "failed", message: "抖音预约未提交。无法核对当前登录抖音号。" };
    return { status: "ready", message: "已填文案。无法核对当前登录抖音号，请先确认账号，再手动发表。" };
  }
  await armDispatch();
  const result = await inspect(true, initial.videoId);
  if (result?.coverPending) return { status: "cover_pending", message: result.reason };
  if (result?.notClicked) {
    if (task.nativeScheduleAt) return { status: "failed", message: `抖音预约未提交。${result.reason}` };
    return { status: "ready", message: `${result.reason}未点击发布，请在抖音页面检查后手动发表。` };
  }
  if (result?.workId) {
    return { status: "submitted", work_id: result.workId,
      message: task.nativeScheduleAt ? "抖音已确认预约，到点由抖音发布。" : "抖音已受理，已取得作品编号。" };
  }
  if (result?.scheduleMismatch) return { status: "failed", message: "抖音预约未提交。官网提交表单的时间与工作台不一致。" };
  return { status: "uncertain", message: "没有取得与本次视频匹配的抖音回执，请先查看作品管理。" };
}

export async function prepareDouyinSchedule(tabId, scheduledAt) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: "MAIN", func: inspectDouyinEditor,
    args: [{ scheduledAt, setSchedule: true, scheduleOnly: true }],
  });
  return result?.scheduled === true;
}

// Runs in the official editor. Observe the native submission; never issue a platform publish request here.
export async function inspectDouyinEditor({ title, description, topics = [], attemptId, click, videoId,
  scheduledAt, setSchedule = false, scheduleOnly = false, coverId, coverOrientation, coverProof, secondaryCoverId, secondaryCoverProof }) {
  const origin = "https://creator.douyin.com";
  const blocked = (reason, waiting = false) => ({ reason, waiting: !click && waiting, notClicked: !!click });
  if (location.origin !== origin || location.pathname !== "/creator-micro/content/post/video") return blocked("未找到抖音视频发布页。");
  const visible = element => !!element?.getClientRects().length && !element.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(element).visibility === "visible";
  const squash = text => String(text ?? "").normalize("NFC").replace(/[\s\u200B\uFEFF]+/gu, "");
  const labels = [...document.querySelectorAll("label")].filter(visible);
  const isChecked = label => label?.hasAttribute("data-checked")
    ? label.getAttribute("data-checked") === "true" : Boolean(label?.querySelector("input:checked"));
  const selected = name => labels.some(label => squash(label.innerText) === name && isChecked(label));
  const when = scheduledAt ? new Date(scheduledAt) : null;
  if (when) {
    const delay = when.getTime() - Date.now();
    if (!Number.isFinite(delay) || delay < 7200000 || delay > 14 * 86400000 || when.getSeconds() || when.getMilliseconds()) {
      return blocked("抖音定时发布需选 2 小时后至 14 天内的时间。");
    }
    const modes = labels.filter(label => squash(label.innerText) === "定时发布");
    if (modes.length !== 1) return blocked("未找到抖音的定时发布选项。");
    const [mode] = modes;
    const dateFields = () => [...document.querySelectorAll('input[placeholder="日期和时间"][format="yyyy-MM-dd HH:mm"]')]
      .filter(visible);
    const pad = number => String(number).padStart(2, "0");
    const dateText = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`;
    if (setSchedule) {
      if (!isChecked(mode)) mode.click();
      for (let i = 0; i < 10 && !dateFields().length; i++) await new Promise(resolve => setTimeout(resolve, 80));
      const inputs = dateFields();
      if (inputs.length !== 1 || inputs[0].disabled || inputs[0].readOnly) return blocked("未找到可填写的抖音预约时间。");
      const [input] = inputs;
      input.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, dateText);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      input.blur();
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    if (!isChecked(mode) || dateFields().length !== 1 || dateFields()[0].value !== dateText || selected("立即发布")) {
      return blocked("未能核对抖音发布页的预约时间。");
    }
    if (scheduleOnly) return { scheduled: true };
  }
  const coverMatches = (proof, landscape) => {
    if (!proof?.signature) return false;
    const horizontal = /横(?:版)?封面\s*4\s*[:：]\s*3/;
    const vertical = /竖(?:版)?封面\s*3\s*[:：]\s*4/;
    const shape = landscape ? horizontal : vertical;
    const opposite = landscape ? vertical : horizontal;
    const cards = [...document.querySelectorAll(".coverControl-CjlzqC, [class*='coverControl']")].filter(card =>
      visible(card) && shape.test(card.textContent) && !opposite.test(card.textContent));
    if (cards.length !== 1) return false;
    const card = cards[0];
    // The site can rebuild a card after the upload check. Match the verified
    // source in its own current card, even if the underlying DOM node changed.
    const selector = proof.kind === "image" ? "img[src]" : "[style*='background-image']";
    const nodes = [...card.querySelectorAll(selector)];
    if (proof.kind === "background") nodes.push(card);
    return nodes.some(node => {
      // Douyin renders the cover as an aria-hidden decorative image.
      // Its parent card has already passed the interactive visibility check.
      if (!node.getClientRects().length || node.closest("[hidden],[inert]") ||
          getComputedStyle(node).visibility !== "visible") return false;
      const source = proof.kind === "image" ? node.currentSrc || node.src : getComputedStyle(node).backgroundImage;
      return source === proof.signature;
    });
  };
  const landscape = coverOrientation === "landscape";
  const missing = [
    ...(coverId && !coverMatches(coverProof, landscape) ? [landscape ? "横版" : "竖版"] : []),
    ...(secondaryCoverId && !coverMatches(secondaryCoverProof, !landscape) ? [landscape ? "竖版" : "横版"] : []),
  ];
  if (missing.length) {
    return { coverPending: true, reason: `抖音${missing.join("、")}封面复核时与已核验图片不一致，请打开原发布页核对。` };
  }
  const fields = [...document.querySelectorAll('input[placeholder*="填写作品标题"]')].filter(visible);
  const editors = [...document.querySelectorAll('.editor-comp-publish[contenteditable="true"]')].filter(visible);
  const buttons = [...document.querySelectorAll("button")].filter(button =>
    visible(button) && button.innerText.trim() === "发布" && !button.disabled && button.getAttribute("aria-disabled") !== "true" &&
    [...button.classList].some(name => name.startsWith("primary-")));
  const dialogs = [...document.querySelectorAll('[role="dialog"], .semi-modal, .dy-creator-content-modal-content')]
    .filter(dialog => visible(dialog) &&
      // The completed cover editor can remain mounted with a full-size rectangle.
      !dialog.classList?.contains("dy-creator-content-modal-content-animate-hide") &&
      [...dialog.getClientRects()].some(rect => rect.width > 0 && rect.height > 0));
  if (dialogs.length) {
    const verification = dialogs.some(dialog => /(?:安全验证|滑块验证|人机验证|短信验证|扫码登录|实名认证)/.test(dialog.innerText ?? ""));
    return verification
      ? blocked("抖音需要在官方页面完成验证。")
      : blocked("抖音发布页仍有弹窗，请核对提示。", true);
  }
  if (fields.length !== 1 || fields[0].value !== title) return blocked("无法核对本次作品标题。");
  if (editors.length !== 1) return blocked("无法核对本次作品简介。");
  const [editor] = editors;
  let submissionCaption = description;
  if (topics.length) {
    const mentions = [...editor.querySelectorAll('[data-mention="#"]')];
    const topicKey = text => squash(text.normalize("NFKC")).replace(/^#/, "").toLowerCase();
    if (mentions.length !== topics.length || mentions.some((node, index) => topicKey(node.innerText) !== topicKey(topics[index]))) {
      return blocked("无法核对本次作品的抖音官网话题。");
    }
    const copy = editor.cloneNode(true);
    for (const mention of copy.querySelectorAll('[data-mention="#"]')) mention.remove();
    if (squash(copy.textContent) !== squash(description)) return blocked("无法核对本次作品简介。");
    submissionCaption = editor.innerText;
  } else if (squash(editor.innerText) !== squash(description)) return blocked("无法核对本次作品简介。");
  if (!selected("公开")) return blocked("当前可见范围未选公开。");
  if (!when && !selected("立即发布")) return blocked("当前发布时间未选立即发布。");
  const pageText = document.body.innerText;
  if (/上传失败|转码失败/.test(pageText)) return blocked("抖音提示上传或转码失败。");
  if (buttons.length !== 1 || /取消上传|文件解析中/.test(pageText)) return blocked("抖音发布按钮还未就绪。", true);
  const upload = window.__zolytechDouyinUpload;
  if (!upload || upload.attemptId !== attemptId) return blocked("未能记录本次视频的上传过程。");
  if (upload.replaced) return blocked("发布页上的视频已被替换。");
  upload.flush();
  if (!upload.videoIds.size) return blocked("尚未收到本次视频的转码记录。", true);
  if (upload.videoIds.size !== 1) return blocked("本次上传对应多个视频，无法安全确定要发表的作品。");
  const uploaded = [...upload.videoIds][0];
  if (!click) return { videoId: uploaded };
  if (uploaded !== videoId) return blocked("待上传的视频记录已变化。");
  upload.stop();

  const publishPath = "/web/api/media/aweme/create_v2/";
  const nativeFetch = window.fetch;
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  const matchingXhr = new WeakSet();
  const isPublication = (url, method) => {
    try {
      const target = new URL(url, origin);
      return String(method).toUpperCase() === "POST" && target.origin === origin && target.pathname === publishPath;
    } catch { return false; }
  };
  const matchesMaterial = body => {
    try {
      const { item } = JSON.parse(body);
      const details = item?.common;
      const timing = when ? String(details?.timing) === String(when.getTime() / 1000)
        : [0, "0"].includes(details?.timing);
      return details?.video_id === uploaded && details.item_title === title && squash(details.caption) === squash(submissionCaption) &&
        [0, "0"].includes(details.visibility_type) && timing &&
        [4, "4"].includes(details.media_type) && !item.assistant?.is_preview;
    } catch { return false; }
  };
  const receiptId = raw => {
    try {
      const parsed = JSON.parse(raw.replace(/("(?:aweme_id|item_id|awemeId|itemId)"\s*:\s*)([1-9]\d{14,21})(?=\s*[,}])/g, '$1"$2"'));
      if (![0, "0"].includes(parsed.status_code)) return "";
      const data = parsed.data;
      const ids = new Set([parsed, data, parsed.aweme, parsed.aweme_info, data?.aweme, data?.aweme_info]
        .flatMap(item => [item?.aweme_id, item?.item_id, item?.awemeId, item?.itemId])
        .filter(id => typeof id === "string" && /^[1-9]\d{14,21}$/.test(id)));
      return ids.size === 1 ? [...ids][0] : "";
    } catch { return ""; }
  };
  let settle;
  const receipt = new Promise(resolve => { settle = resolve; });
  const fetchObserver = function (input, init) {
    const request = input instanceof Request ? input : null;
    const publication = isPublication(request?.url ?? input, init?.method ?? request?.method ?? "GET");
    let content;
    if (publication) {
      try { content = init?.body ?? request?.clone().text(); } catch {}
    }
    const response = when && publication
      ? Promise.resolve(content).then(body => {
        if (matchesMaterial(body)) return Reflect.apply(nativeFetch, this, arguments);
        settle({ scheduleMismatch: true });
        throw new Error("抖音预约表单与工作台任务不一致");
      })
      : Reflect.apply(nativeFetch, this, arguments);
    if (content !== undefined) {
      void response.then(async reply => {
        if (!reply.ok || !matchesMaterial(await content)) return;
        const id = receiptId(await reply.clone().text());
        if (id) settle({ workId: id });
      }).catch(() => {});
    }
    return response;
  };
  const openObserver = function (method, url) {
    if (isPublication(url, method)) matchingXhr.add(this);
    else matchingXhr.delete(this);
    return Reflect.apply(nativeOpen, this, arguments);
  };
  const sendObserver = function (body) {
    if (when && matchingXhr.has(this) && !matchesMaterial(body)) {
      settle({ scheduleMismatch: true });
      throw new Error("抖音预约表单与工作台任务不一致");
    }
    if (matchingXhr.has(this) && matchesMaterial(body)) {
      this.addEventListener("loadend", () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          if (this.responseType && this.responseType !== "text") return;
          const raw = this.responseText;
          const id = receiptId(raw);
          if (id) settle({ workId: id });
        } catch {}
      }, { once: true });
    }
    return Reflect.apply(nativeSend, this, arguments);
  };
  const timer = setTimeout(() => settle(null), 16000);
  try {
    window.fetch = fetchObserver;
    XMLHttpRequest.prototype.open = openObserver;
    XMLHttpRequest.prototype.send = sendObserver;
    buttons[0].click();
    return await receipt;
  } finally {
    clearTimeout(timer);
    if (window.fetch === fetchObserver) window.fetch = nativeFetch;
    if (XMLHttpRequest.prototype.open === openObserver) XMLHttpRequest.prototype.open = nativeOpen;
    if (XMLHttpRequest.prototype.send === sendObserver) XMLHttpRequest.prototype.send = nativeSend;
  }
}
