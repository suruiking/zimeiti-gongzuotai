import { verifyPublisherAccount, withTabEditRetry } from "./workbench-accounts.js";
import { readPublication } from "./publication.js";
import { observeBilibiliSubmission, takeBilibiliSubmissionReceipt } from "./bilibili-receipt.js";

export async function publishPlatformVideo({ tabId, frameId, data, uploadStarted, startedAt }, task, armDispatch) {
  const platform = data.platform;
  const topics = ["xiaohongshu", "bilibili"].includes(platform) ? task.tags ?? [] : [];
  const target = { tabId, frameIds: [frameId] };
  const scheduled = task.nativeScheduleAt ? chinaScheduleFields(task.nativeScheduleAt) : null;
  const inspectEditor = (click, editor) => chrome.scripting.executeScript({
    target,
    func: inspectPlatformVideo,
    args: [{ platform, title: task.title, description: topics.length ? task.description : task.publishDescription ?? task.description,
      topics, filename: task.video.name,
      attemptId: task.workbenchAttempt, coverId: task.cover?.id, coverProof: task.coverProof,
      coverTarget: task.coverTarget, secondaryCoverId: task.secondaryCover?.id,
      secondaryCoverProof: task.secondaryCoverProof, bilibiliDeclaration: task.bilibiliDeclaration, click, editor, scheduled }],
  }).then(([response]) => response?.result);
  const inspect = () => withTabEditRetry(() => inspectEditor(false));
  const leaveReady = message => ({ status: "ready", message });
  if (!uploadStarted) return leaveReady("没有确认本次视频已传入发布页，请在平台页面核对后发表。");
  if (scheduled) {
    try {
      if (!await preparePlatformSchedule(tabId, frameId, platform, task.nativeScheduleAt)) {
        return leaveReady("官网未保存预约时间，请打开发布页检查日期、时间和时区。");
      }
    } catch (error) {
      return leaveReady("官网未保存预约时间。" + error.message);
    }
  }
  if (platform === "bilibili" && task.bilibiliDeclaration &&
      !await prepareBilibiliDeclaration(tabId, frameId, task.bilibiliDeclaration)) {
    return leaveReady("B 站未保存本次选定的创作声明，请打开原投稿页核对。");
  }
  const deadline = Date.now() + (platform === "wechat" ? 300000 : 30000);
  let state;
  do {
    state = await inspect();
    if (state?.editor || !state?.waiting) break;
    await new Promise(resolve => setTimeout(resolve, 950));
  } while (Date.now() < deadline);
  if (state?.coverPending) return { status: "cover_pending", message: state.reason };
  if (!state?.editor) return leaveReady(state?.reason || "发布页已变化，请在平台页面核对后手动发表。");
  if (!await verifyPublisherAccount(tabId, platform, task.publishAccountId)) {
    return leaveReady("已填好文案。无法核对当前登录账号，请核对后手动发表。");
  }
  await armDispatch();
  const bilibiliReceipt = (func, args) => chrome.scripting.executeScript({ target, world: "MAIN", func, args })
    .then(([frame]) => frame?.result).catch(() => null);
  if (platform === "bilibili") {
    await bilibiliReceipt(observeBilibiliSubmission, [task.workbenchAttempt, task.title, task.nativeScheduleAt ?? null]);
  }
  const submittedAt = new Date().toISOString();
  let result;
  try {
    result = await inspectEditor(true, state.editor);
  } catch (error) {
    if (platform === "xiaohongshu" && await xiaohongshuSuccessPage(tabId)) result = { accepted: true };
    else if (platform !== "bilibili") throw error;
  }
  if (!result && platform === "xiaohongshu" && await xiaohongshuSuccessPage(tabId)) {
    result = { accepted: true };
  }
  const nativeReceipt = platform === "bilibili"
    ? await bilibiliReceipt(takeBilibiliSubmissionReceipt, [task.workbenchAttempt]) : null;
  if (result?.coverPending) return { status: "cover_pending", message: result.reason };
  if (result?.notClicked) return leaveReady("确认提交前平台表单发生变化，请核对后手动发表。");
  if (platform === "bilibili") {
    if (nativeReceipt?.workId && !nativeReceipt.timingMatches) return {
      status: "uncertain", work_id: nativeReceipt.workId,
      message: "B 站已返回稿件编号，但提交时间与工作台任务不一致，请核对稿件，避免重复投稿。",
    };
    if (!nativeReceipt?.workId && (nativeReceipt?.officialMessage || result?.officialMessage)) {
      return { ...leaveReady("B 站未受理投稿：" + (nativeReceipt?.officialMessage || result.officialMessage)), platformRejected: true };
    }
    // A generic success toast cannot prove the reservation time survived submission.
    const workId = nativeReceipt?.workId || resolveReceiptWorkId(platform, result?.receipts);
    if (workId && !scheduled) return {
      status: "submitted", work_id: workId, message: "B 站已受理并返回稿件编号，等待作品管理回执。",
    };
    try {
      const { windowId } = await chrome.tabs.get(tabId).catch(() => ({}));
      const receipt = await readPublication({
        platform, account_id: task.publishAccountId, title: task.title, work_id: workId,
        scheduled_at: task.nativeScheduleAt, submitted_at: submittedAt,
        created_at: scheduled ? startedAt : submittedAt, strict_creation: true,
      }, false, windowId);
      if (scheduled && receipt?.status === "submitted" && Math.abs(Date.parse(receipt.observed_at) - Date.parse(task.nativeScheduleAt)) < 60000) {
        return { status: "submitted", work_id: receipt.work_id, message: "已在 B 站作品管理核实预约时间，到点由平台发布。" };
      }
      if (!scheduled && ["published", "review"].includes(receipt?.status)) {
        return { status: "submitted", work_id: receipt.work_id, message: "已在 B 站作品管理找到稿件，工作台将更新发布状态。" };
      }
    } catch (error) {
      console.warn("B 站作品回执暂不可用", error.message);
    }
    return { status: "uncertain", ...(workId && { work_id: workId }), message: scheduled
      ? "已尝试提交 B 站预约，工作台将继续回查预约时间和作品编号。请勿重复投稿。"
      : "已尝试提交 B 站稿件，工作台将继续核对官方回执。请勿重复投稿。" };
  }
  if (result?.accepted) {
    const workId = resolveReceiptWorkId(platform, result.receipts);
    return { status: "submitted", ...(workId && { work_id: workId }), message: scheduled
      ? "平台已确认接收定时投稿，到点由平台发布。"
      : "平台已确认收到投稿，请在作品管理查看审核或发表结果。" };
  }
  return { status: "uncertain", message: "未读到平台确认，请先在平台作品管理核对结果。" };
}

export async function xiaohongshuSuccessPage(tabId) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.url) return false;
    const url = new URL(tab.url);
    if (url.origin !== "https://creator.xiaohongshu.com") return false;
    if (/^\/publish\/success\/?$/.test(url.pathname)) return true;
    if (!/^\/publish\/publish\/?$/.test(url.pathname)) return false;
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

export async function prepareBilibiliDeclaration(tabId, frameId, expected) {
  const [{ result } = {}] = await withTabEditRetry(() => chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] }, func: configureBilibiliDeclaration, args: [expected],
  }));
  return result === true;
}

export async function configureBilibiliDeclaration(expected) {
  if (location.origin !== "https://member.bilibili.com" ||
      !/^\/platform\/upload\/video\/frame\/?$/.test(location.pathname)) return false;
  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === "visible";
  const fields = () => [...document.querySelectorAll('input[placeholder*="创作声明"]')].filter(visible);
  const [field] = fields();
  if (!field || fields().length !== 1) return false;
  if (field.value.trim() === expected) return true;
  const options = () => [...(field.closest(".bcc-select")?.querySelectorAll(".bcc-option") ?? [])]
    .filter(node => visible(node) && node.innerText.trim() === expected);
  if (!options().length) {
    field.click();
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  const matches = options();
  if (matches.length !== 1) return false;
  matches[0].click();
  await new Promise(resolve => setTimeout(resolve, 150));
  const saved = fields();
  return saved.length === 1 && saved[0].value.trim() === expected;
}

export function resolveReceiptWorkId(platform, receipts = []) {
  const rules = {
    wechat: { id: /^[A-Za-z0-9_+/=-]{16,128}$/ },
    xiaohongshu: { id: /^[0-9a-f]{24}$/, origin: "https://www.xiaohongshu.com", path: /^\/(?:explore|discovery\/item)\/([0-9a-f]{24})\/?$/ },
    bilibili: { id: /^BV[A-Za-z0-9]{10}$/, origin: "https://www.bilibili.com", path: /^\/video\/(BV[A-Za-z0-9]{10})\/?$/ },
  }[platform];
  if (!rules) return undefined;
  const ids = new Set();
  for (const { id, links } of receipts) {
    if (typeof id === "string" && rules.id.test(id)) ids.add(id);
    for (const link of links ?? []) {
      try {
        const url = new URL(link);
        const match = url.origin === rules.origin && !url.username && !url.password && rules.path?.exec(url.pathname);
        if (match) ids.add(match[1]);
        if (platform === "bilibili" && url.origin === "https://member.bilibili.com" &&
            !url.username && !url.password && /^\/platform\/upload-manager\/archive-process\/?$/.test(url.pathname)) {
          const [bvid, ...duplicates] = url.searchParams.getAll("bvid");
          if (!duplicates.length && rules.id.test(bvid ?? "")) ids.add(bvid);
        }
      } catch { /* Ignore a malformed or unsupported link. */ }
    }
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

export function chinaScheduleFields(at) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(at));
  const { year, month, day, hour, minute } = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { year, month, day, hour, minute, date: `${year}-${month}-${day}`, time: `${hour}:${minute}` };
}

export async function preparePlatformSchedule(tabId, frameId, platform, at) {
  const scheduled = chinaScheduleFields(at);
  const attempts = platform === "bilibili" ? 1 : 3;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise(resolve => setTimeout(resolve, 800));
    if (attempt === 1) {
      // Some pickers only open on a real focus transition.
      const tab = await withTabEditRetry(() => chrome.tabs.update(tabId, { active: true }));
      if (Number.isInteger(tab?.windowId)) await chrome.windows.update(tab.windowId, { focused: true });
    }
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] }, func: configurePlatformSchedule,
      args: [platform, scheduled],
    });
    if (result === true) return true;
  }
  if (platform === "bilibili") return false;
  const [{ result: display } = {}] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] }, args: [platform],
    func: platform => {
      const root = platform === "wechat" ? document.querySelector("wujie-app")?.shadowRoot ?? document : document;
      const field = root.querySelector(platform === "wechat" ? 'input[placeholder="请选择发表时间"]' : ".post-time-wrapper .d-datepicker-input-filter input");
      return field?.value?.match(/^\d{4}-\d\d-\d\d[ T]\d\d:\d\d/)?.[0];
    },
  });
  if (display) throw new Error("官网当前显示 " + display + "，请核对预约时间。");
  return false;
}

// Uses only the website's date/time controls, inside the official editor.
export async function configurePlatformSchedule(platform, scheduled) {
  const pages = {
    wechat: ["https://channels.weixin.qq.com", /^\/(?:platform|micro\/content)\/post\/create\/?$/],
    xiaohongshu: ["https://creator.xiaohongshu.com", /^\/publish\/publish\/?$/],
    bilibili: ["https://member.bilibili.com", /^\/platform\/upload\/video\/frame\/?$/],
  };
  const page = pages[platform];
  if (!page || location.origin !== page[0] || !page[1].test(location.pathname)) return false;
  const root = platform === "wechat" ? document.querySelector("wujie-app")?.shadowRoot ?? document : document;
  const get = selector => {
    const matches = [...root.querySelectorAll(selector)].filter(node => node.getClientRects().length);
    return matches.length === 1 ? matches[0] : null;
  };
  const exactOption = (selector, value) => {
    const matches = [...root.querySelectorAll(selector)]
      .filter(node => node.getClientRects().length && node.innerText.trim() === value);
    return matches.length === 1 ? matches[0] : null;
  };
  const tick = () => new Promise(resolve => setTimeout(resolve, 100));
  const waitFor = async read => {
    for (let i = 0; i < 15; i++) {
      const value = read();
      if (value) return value;
      await tick();
    }
    return read();
  };
  if (platform === "wechat") {
    const label = exactOption(".weui-desktop-radio-group label", "定时");
    if (!label) return false;
    if (!label.querySelector("input:checked")) label.click();
    if (!await waitFor(() => get('input[placeholder="请选择发表时间"]'))) return false;
    const openPicker = async (findField, opened) => {
      for (let attempt = 0; attempt < 3 && !get(opened); attempt++) {
        const field = findField();
        if (!field) return;
        if (attempt === 0) {
          field.blur();
          field.focus();
        } else field.click();
        if (await waitFor(() => get(opened))) return;
      }
    };
    const publishTime = () => get('input[placeholder="请选择发表时间"]');
    const displayedValue = () => publishTime()?.value.trim().replace("T", " ").replace(/(\d{2}:\d{2}):00$/, "$1");
    const expected = `${scheduled.date} ${scheduled.time}`;
    const fill = async () => {
      const panel = ".weui-desktop-picker__panel_day";
      if (!publishTime()) return;
      await openPicker(publishTime, panel);
      const monthKey = text => {
        const parts = text.match(/(\d+)\s*年\s*(\d+)\s*月/);
        return parts ? Number(parts[1]) * 12 + Number(parts[2]) : 0;
      };
      const wanted = Number(scheduled.year) * 12 + Number(scheduled.month);
      const displayed = () => monthKey(get(`${panel} .weui-desktop-picker__panel__hd`)?.innerText ?? "");
      while (displayed() && displayed() !== wanted) {
        const current = displayed();
        const toward = current < wanted ? "right" : "left";
        const arrow = get(`${panel} button.weui-desktop-btn__icon__${toward}`);
        if (!arrow || arrow.disabled) return;
        arrow.click();
        await tick();
        if (Math.abs(displayed() - wanted) >= Math.abs(current - wanted)) return;
      }
      if (displayed() !== wanted) return;
      if (!displayedValue()?.startsWith(scheduled.date + " ")) {
        const day = exactOption(`${panel} td a:not(.weui-desktop-picker__faded):not(.weui-desktop-picker__disabled)`,
          String(Number(scheduled.day)));
        if (!day) return;
        day.click();
        await tick();
      }
      const findClock = () => get('input[placeholder="请选择时间"]');
      for (const [index, unit] of ["hour", "minute"].entries()) {
        const value = Number(scheduled[unit]);
        if (Number(displayedValue()?.split(" ")[1]?.split(":")[index]) === value) continue;
        await openPicker(publishTime, panel);
        const column = `.weui-desktop-picker__time__${unit}`;
        await openPicker(findClock, column);
        const options = [...root.querySelectorAll(`${column} li:not(.weui-desktop-picker__disabled):not([aria-disabled="true"])`)]
          .filter(node => node.getClientRects().length && /^\d{1,2}[时点分]?$/.test(node.innerText.trim()) &&
            Number.parseInt(node.innerText, 10) === value);
        if (options.length !== 1) return;
        options[0].scrollIntoView?.({ block: "nearest" });
        options[0].click();
        await tick();
      }
      (root.querySelector("body") ?? document.body).click();
      await tick();
    };
    for (let attempt = 0; attempt < 3 && displayedValue() !== expected; attempt++) {
      await fill();
    }
    await new Promise(resolve => setTimeout(resolve, 400));
    return Boolean(exactOption(".weui-desktop-radio-group label", "定时")?.querySelector("input:checked") &&
      displayedValue() === expected);
  }
  if (platform === "xiaohongshu") {
    const toggle = get(".post-time-wrapper .d-switch-simulator");
    if (!toggle) return false;
    if (toggle.classList.contains("unchecked")) toggle.click();
    const field = () => get(".post-time-wrapper .d-datepicker-input-filter input");
    const displayed = () => field()?.value?.trim() ?? "";
    const openCalendar = async () => {
      if (get(".d-datepicker-body")) return;
      field()?.focus();
      if (await waitFor(() => get(".d-datepicker-body"))) return;
      get(".post-time-wrapper .d-datepicker-content")?.click();
      await waitFor(() => get(".d-datepicker-body"));
    };
    if (!await waitFor(() => field() && !field().disabled)) return false;
    const value = `${scheduled.date} ${scheduled.time}`;
    if (displayed() !== value) {
      await openCalendar();
      const header = () => get(".d-datepicker-body .d-datepicker-selector")?.innerText.replace(/\s/g, "").replace("年0", "年");
      const month = `${scheduled.year}年${Number(scheduled.month)}月`;
      if (!await waitFor(header)) return false;
      if (header() !== month) {
        const next = get(".d-datepicker-body .d-datepicker-header > :nth-child(4) .d-clickable");
        if (!next) return false;
        next.click();
        await waitFor(() => header() === month);
      }
      if (header() !== month) return false;
      // Clicking the selected date clears it and switches off scheduling.
      if (!displayed().startsWith(scheduled.date + " ")) {
        const day = exactOption(".d-datepicker-body .d-datepicker-cell.d-clickable:not(.disabled)", String(Number(scheduled.day)));
        if (!day) return false;
        day.click();
        await tick();
        await openCalendar();
      }
      for (const [column, part] of [scheduled.hour, scheduled.minute].entries()) {
        if (displayed().slice(column === 0 ? -5 : -2, column === 0 ? -3 : undefined) === part) continue;
        await openCalendar();
        const readColumns = () => [...root.querySelectorAll(".d-datepicker-body .d-timepicker-timebar")]
          .filter(node => node.getClientRects().length && node.querySelector(".d-timepicker-time"));
        await waitFor(() => readColumns().length === 2);
        const columns = readColumns();
        if (columns.length !== 2) return false;
        const choices = [...columns[column].querySelectorAll(".d-timepicker-time.d-clickable:not(.disabled)")]
          .filter(node => /^\d{1,2}(?:\s*[时分])?$/.test(node.innerText.trim()) &&
            Number(node.innerText.replace(/\D/g, "")) === Number(part));
        if (choices.length !== 1) return false;
        choices[0].scrollIntoView({ block: "nearest" });
        choices[0].click();
        await tick();
      }
      field()?.blur();
      document.body.click();
      await tick();
    }
    await new Promise(resolve => setTimeout(resolve, 400));
    return Boolean(get(".post-time-wrapper .d-switch-simulator.checked") && displayed() === value);
  }

  const toggle = get(".time-container .switch-container");
  if (!toggle) return false;
  if (!toggle.classList.contains("switch-container-active")) toggle.click();
  await tick();
  const zone = get(".time-container .date-picker-timezone-wrp .bcc-select-input-inner");
  if (!zone) return false;
  if (!zone.value.includes("Beijing")) {
    zone.click();
    await tick();
    const china = [...document.querySelectorAll(".time-container .bcc-option")]
      .find(node => node.getClientRects().length && node.innerText.includes("Beijing"));
    if (!china) return false;
    china.click();
    await tick();
    if (!zone.value.includes("Beijing")) return false;
  }
  const date = get(".time-container .date-picker-date");
  const time = get(".time-container .date-picker-timer");
  if (!date || !time) return false;
  if (date.innerText.trim() !== scheduled.date) {
    date.click();
    await tick();
    const month = `${scheduled.year}年${Number(scheduled.month)}月`;
    const heading = () => get(".time-container .date-picker-nav-title")?.innerText.trim();
    if (heading() !== month) {
      const navigation = get(".time-container .date-picker-nav-wrp");
      const next = navigation && [...navigation.children].slice(
        [...navigation.children].findIndex(node => node.classList.contains("date-picker-nav-title")) + 1,
      ).find(node => node.matches("button, i, svg") || node.querySelector("i, svg"));
      if (!next) return false;
      next.click();
      await tick();
    }
    if (heading() !== month) return false;
    const candidates = [...document.querySelectorAll(".time-container .date-wrp .date-item, .time-container .date-wrp .date-item-selected")]
      .filter(node => node.getClientRects().length && !node.classList.contains("date-item-disabled") &&
        node.innerText.trim() === String(Number(scheduled.day)));
    if (candidates.length !== 1) return false;
    candidates[0].click();
    await tick();
  }
  if (time.innerText.trim() !== scheduled.time) {
    time.click();
    await tick();
    const pick = (column, value) => {
      const option = exactOption(`.time-container .time-picker-panel-select-wrp:nth-child(${column}) .time-picker-panel-select-item:not(.time-select-disabled)`, value);
      if (!option) return false;
      option.click();
      return true;
    };
    if (!pick(1, scheduled.hour)) return false;
    await tick();
    if (!pick(2, scheduled.minute)) return false;
    await tick();
    if (get(".time-container .time-picker-container")) {
      get(".time-container .section-title-content-main")?.click();
      await tick();
    }
  }
  return Boolean(zone.value.includes("Beijing") && date.innerText.trim() === scheduled.date && time.innerText.trim() === scheduled.time);
}

// This runs in the content-script world of the official editor frame.
export async function inspectPlatformVideo({ platform, title, description, topics = [], filename, attemptId, coverId, coverProof,
  coverTarget, secondaryCoverId, secondaryCoverProof, bilibiliDeclaration, click, editor, scheduled }) {
  const page = {
    wechat: ["https://channels.weixin.qq.com", /^\/(?:platform|micro\/content)\/post\/create\/?$/],
    xiaohongshu: ["https://creator.xiaohongshu.com", /^\/publish\/publish\/?$/],
    bilibili: ["https://member.bilibili.com", /^\/platform\/upload\/video\/frame\/?$/],
  }[platform];
  const notClicked = { notClicked: true };
  if (!page || location.origin !== page[0] || !page[1].test(location.pathname)) return notClicked;
  const root = platform === "wechat" ? document.querySelector("wujie-app")?.shadowRoot ?? document : document;
  const upload = window.__zolytechVideoUpload;
  if (!upload || upload.attempt !== attemptId || upload.filename !== filename || upload.replaced ||
      (platform === "wechat" && upload.root !== root)) {
    return click ? notClicked : { reason: "无法核对发布页上的视频，请检查素材后手动发表。" };
  }

  const normalized = value => String(value ?? "").normalize("NFC").replace(/[\s\u200B\uFEFF]+/gu, "");
  const visible = element => !!element?.getClientRects().length && !element.closest('[hidden],[inert],[aria-hidden="true"]') &&
    getComputedStyle(element).visibility === "visible";
  const all = (selector, scope = root) => [...scope.querySelectorAll(selector)].filter(visible);
  const one = (selector, root) => {
    const matches = all(selector, root);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const exact = (element, text) => normalized(element?.innerText) === normalized(text);
  const fail = (reason, waiting = false) => click ? notClicked : { reason, waiting };
  const loaded = () => fail("还未确认视频上传完成，请在官方发布页检查素材。", true);
  const options = () => fail("平台要求核对发布时间、可见范围或投稿必填项，请在官方发布页处理。");
  if (coverId && platform !== "xiaohongshu") {
    const matchesCover = (selector, proof) => {
      const nodes = all(selector).filter(node => node.getAttribute("data-zolytech-cover-attempt") === attemptId);
      const node = nodes.length === 1 ? nodes[0] : null;
      const source = node && (proof?.kind === "image" ? node.currentSrc || node.src : getComputedStyle(node).backgroundImage);
      return Boolean(source && source === proof?.signature);
    };
    let verified;
    if (platform === "wechat") {
      const profile = ".vertical-cover-wrap img.vertical-img-size";
      const share = ".horizon-cover-wrap img.horizon-img-size";
      const shareFirst = coverTarget === "wechat_share";
      verified = matchesCover(shareFirst ? share : profile, coverProof) &&
        (!secondaryCoverId || matchesCover(shareFirst ? profile : share, secondaryCoverProof)) &&
        ![...root.querySelectorAll(".edit-cover-dialog")].some(dialog => /编辑(?:封面|个人主页卡片|分享卡片)/.test(dialog.innerText ?? ""));
    } else {
      verified = matchesCover("[data-zolytech-cover-attempt]", coverProof);
    }
    if (!verified) return { coverPending: true, reason: "封面待确认，请打开原发布页核对。" };
  }

  let titleField, descriptionField, button, assetKey;
  let topicKey = "";
  let declaration = "";
  if (platform === "wechat") {
    titleField = one('input[placeholder*="填写短标题"]');
    descriptionField = one(".post-desc-box .input-editor[contenteditable]");
    const buttons = all(".form-btns button.weui-desktop-btn_primary").filter(item => exact(item, "发表"));
    if (buttons.length === 1) button = buttons[0];
    const media = one(".video-content video");
    const uploadStatus = all(".video-content, .video-uploading").map(node => node.innerText).join("\n");
    assetKey = media?.readyState >= 1 && Number.isFinite(media.duration) && media.duration > 0 &&
      !/取消上传|正在上传|上传中|正在转码|转码中|上传失败/.test(uploadStatus) ? media.currentSrc || media.src : "";
    if (!assetKey) return loaded();
    const selected = all(".weui-desktop-radio-group input:checked").map(item => item.closest("label"));
    const field = one('input[placeholder="请选择发表时间"]');
    const correctTime = scheduled
      ? selected.some(label => exact(label, "定时")) &&
        field?.value.trim().replace("T", " ").replace(/(\d{2}:\d{2}):00$/, "$1") === `${scheduled.date} ${scheduled.time}`
      : selected.some(label => exact(label, "不定时"));
    if (!correctTime) return options();
    if (selected.some(label => /仅自己可见|私密|仅朋友/.test(label.innerText))) return options();
  } else if (platform === "xiaohongshu") {
    if (coverId) {
      const card = one(".cover-plugin-preview .cover > .default");
      const proof = window.__zolytechXhsCoverProof;
      if (!card || !proof || proof.attempt !== attemptId || proof.id !== coverId ||
          getComputedStyle(card).backgroundImage !== proof.signature || one(".cover-modal")) {
        return { coverPending: true, reason: "封面待确认。官网封面已经变化，请打开原发布页核对。" };
      }
    }
    titleField = one('input[placeholder*="填写标题"]');
    descriptionField = one(".tiptap.ProseMirror[contenteditable]");
    const host = one("xhs-publish-btn");
    const shadow = host && (host.shadowRoot || globalThis.chrome?.dom?.openOrClosedShadowRoot(host));
    button = shadow && one("button.ce-btn.bg-red", shadow);
    const uploaded = one(".video-plugin-title-action");
    const media = document.querySelector(".hide-view-for-exact video");
    assetKey = exact(uploaded, "重新上传") && media?.duration > 0 && (media.currentSrc || media.src);
    if (!assetKey) return loaded();
    const scope = one(".permission-card-select .d-select-description");
    const timing = one(".post-time-wrapper .d-switch-simulator");
    const scheduleText = `${scheduled?.date} ${scheduled?.time}`;
    const correctTime = scheduled
      ? timing?.classList.contains("checked") && one(".post-time-wrapper .d-datepicker-input-filter input")?.value === scheduleText
      : timing?.classList.contains("unchecked");
    if (!exact(scope, "公开可见") || !correctTime) return options();
    if (host?.getAttribute("submit-disabled") === "true" || host?.getAttribute("submit-loading") === "true") {
      return fail("小红书的提交按钮还未就绪，请在官网核对必填项。", true);
    }
  } else {
    titleField = one('input[placeholder="请输入稿件标题"]');
    descriptionField = one(".ql-editor[contenteditable]");
    button = one(".submit-actions .submit-add");
    const video = one(".file-item-content-text");
    const nameField = video?.querySelector(".title-text");
    const name = (nameField?.getAttribute("title") || nameField?.innerText || "").trim().normalize("NFC");
    const original = filename.normalize("NFC");
    if (!video || !exact(video.querySelector(".file-item-content-status-text"), "上传完成")) return loaded();
    if (!name || (name !== original && name !== original.replace(/\.mp4$/i, ""))) {
      return fail("B 站视频文件名与本次上传的素材不一致，请核对分 P 和文件名。");
    }
    assetKey = name;
    declaration = one('input[placeholder*="创作声明"]')?.value.trim() ?? "";
    if (!declaration || bilibiliDeclaration && declaration !== bilibiliDeclaration) {
      return fail("B 站创作声明需要确认。请在原投稿页核对声明，再确认提交。");
    }
    const category = one(".video-human-type");
    const categoryText = normalized(category?.innerText).replace(/^\*?分区/, "");
    const tags = all(".tag-pre-wrp .label-item-v2-container");
    const enabled = all(".time-container .switch-container").some(item => item.getAttribute("aria-checked") === "true" ||
      item.classList.contains("switch-container-active"));
    const validTime = scheduled ? enabled &&
      one(".time-container .date-picker-timezone-wrp .bcc-select-input-inner")?.value.includes("Beijing") &&
      exact(one(".time-container .date-picker-date .date-show"), scheduled.date) &&
      exact(one(".time-container .date-picker-timer .date-show"), scheduled.time) : !enabled;
    const missing = [];
    if (!categoryText || /请选择|选择分区/.test(categoryText)) missing.push("分区");
    if (!tags.length || topics.some(topic => !tags.some(tag =>
      normalized(tag.innerText).replace(/×$/u, "") === normalized(topic)))) missing.push("标签");
    if (!validTime) missing.push(scheduled ? "预约日期、时间或时区" : "立即投稿设置");
    if (missing.length) return fail("B 站投稿待确认：" + missing.join("、") + "未就绪。", true);
    topicKey = JSON.stringify([categoryText, tags.map(tag => normalized(tag.innerText))]);
  }

  if (platform === "wechat" && /标题包含特殊字符/.test((root.querySelector("body") ?? root).innerText ?? "")) {
    return fail("视频号短标题包含官网不支持的符号。请到原发布页检查短标题后再发表。");
  }
  const expected = { wechat: "发表", xiaohongshu: scheduled ? "定时发布" : "发布", bilibili: "立即投稿" }[platform];
  const messages = "[role='dialog'], [aria-modal='true'], .weui-desktop-dialog, .d-modal, .bcc-modal";
  const blockers = /上传失败|正在上传|上传中|正在转码|转码中|审核验证|安全验证|滑块验证|请先登录|填写必填项/;
  const rowIssues = all("[aria-invalid='true'], .bcc-input-error, .weui-desktop-form__input_error");
  const openDialogs = all(messages).filter(dialog => platform !== "wechat" ||
    [...dialog.getClientRects()].some(rect => rect.width !== 0 && rect.height !== 0));
  const buttonMatches = exact(button, expected) || platform === "bilibili" && scheduled && exact(button, "定时投稿");
  if (platform === "bilibili") {
    if (openDialogs.length) return fail("B 站投稿待确认：投稿页有未关闭的弹窗。", true);
    if (rowIssues.length) return fail("B 站投稿待确认：官网标出了未通过校验的表单项。", true);
    if (!button || !buttonMatches) return fail("B 站投稿待确认：未找到与发布方式匹配的投稿按钮。", true);
  }
  if (!button || !buttonMatches || openDialogs.length || rowIssues.length) return options();
  if (button.disabled || button.getAttribute("aria-disabled") === "true" ||
      button.getAttribute("aria-busy") === "true" || /disabled|loading/.test(button.className)) {
    if (platform === "bilibili") return fail("B 站投稿待确认：投稿按钮仍不可用。", true);
    return platform === "wechat" ? loaded() : options();
  }
  const editorBody = root === document ? document.body : root.querySelector("body");
  if (blockers.test(editorBody?.innerText ?? "")) return loaded();
  let bodyText = descriptionField?.value ?? descriptionField?.innerText;
  if (platform === "xiaohongshu" && topics.length && descriptionField) {
    const body = descriptionField.cloneNode(true);
    const anchors = [...body.querySelectorAll("a.tiptap-topic[data-topic]")];
    const nameKey = value => String(value ?? "").normalize("NFKC").trim().toLowerCase();
    const verified = anchors.map(anchor => {
      try {
        const { id, name } = JSON.parse(anchor.dataset.topic);
        return typeof id === "string" && /^[a-f0-9]{24}$/i.test(id) && name ? { id, name: nameKey(name) } : null;
      } catch { return null; }
    });
    if (verified.length !== topics.length || !topics.every((tag, index) => verified[index]?.name === nameKey(tag)) ||
        new Set(verified.map(item => item.id)).size !== topics.length) {
      return fail("小红书官网的话题关联与任务不一致，请先在发布页核对。");
    }
    anchors.forEach(anchor => anchor.remove());
    bodyText = body.textContent;
    topicKey = verified.map(item => item.id).join(",");
  }
  if (!titleField || titleField.value !== title || !descriptionField ||
      normalized(bodyText) !== normalized(description)) {
    return fail("标题或正文和预览不一致，请在官方发布页核对。");
  }
  if (!click) {
    const key = crypto.randomUUID();
    window.__zolytechVideoEditor = { key, assetKey, button, topicKey, declaration };
    return { editor: key };
  }
  const previous = window.__zolytechVideoEditor;
  delete window.__zolytechVideoEditor;
  if (!previous || previous.key !== editor || previous.assetKey !== assetKey ||
      previous.button !== button || previous.topicKey !== topicKey || previous.declaration !== declaration) return notClicked;

  const receiptSelector = "[role='alert'], [role='status'], [aria-live], .weui-desktop-toast, .d-toast, .bcc-message, .submission-success, .publish-success" +
    (platform === "bilibili" ? ", .bcc-tooltip, .bcc-dialog, [class*='toast'], [class*='Toast']" : "");
  const success = /^(?:视频|笔记|稿件)?(?:定时发布成功|定时发表成功|定时投稿成功|预约成功|发布成功|发表成功|投稿成功|提交成功)(?:[！!。.]|等待审核|请等待审核)*$/;
  const notices = () => [...all(receiptSelector), ...(root === document ? [] : all(receiptSelector, document))];
  const receipts = () => new Set(notices()
    .filter(item => success.test(normalized(item.innerText)) ||
    [...item.children].some(child => visible(child) && child.tagName !== "A" && success.test(normalized(child.innerText)))));
  const attribute = { wechat: "data-object-id", xiaohongshu: "data-note-id", bilibili: "data-bvid" }[platform];
  const receiptData = item => ({ id: item.getAttribute(attribute), links: all("a[href]", item).map(link => link.href) });
  const receiptKey = (item, data) => JSON.stringify([normalized(item.innerText), data]);
  const existing = new Map([...receipts()].map(item => [item, receiptKey(item, receiptData(item))]));
  const rejection = /投稿失败|提交失败|预约失败|定时投稿失败|请勿重复投稿|请勿重复提交|投稿过于频繁|定时[时间投稿]*.{0,12}(?:无效|过期|过早|不符合)|(?:请先|请至少|必填|不能为空).{0,14}(?:标题|分区|标签|封面|声明)|(?:单日|每日|每天).{0,28}(?:投递|投稿).{0,14}(?:稿件|上限)/;
  const noticeText = node => (node.innerText ?? "").trim();
  const previousNotices = new Map(notices().map(node => [node, noticeText(node)]));
  return new Promise(resolve => {
    const found = new Map();
    let settled;
    const read = () => {
      for (const item of receipts()) {
        const candidate = receiptData(item);
        if (existing.get(item) === receiptKey(item, candidate)) continue;
        const previous = found.get(item);
        found.set(item, { id: candidate.id || previous?.id, links: [...new Set([...(previous?.links ?? []), ...candidate.links])] });
      }
      if (platform === "bilibili" && !found.size) {
        const failure = notices().map(node => [node, noticeText(node)]).find(([node, text]) =>
          text && text.length <= 160 && text !== previousNotices.get(node) && rejection.test(text));
        if (failure) return finish({ officialMessage: failure[1] });
      }
      if (found.size && !settled) settled = setTimeout(done, 1200);
    };
    const done = () => {
      if (found.size) return finish({ accepted: true, receipts: [...found.values()] });
      if (platform === "bilibili") {
        const action = all(messages).map(noticeText).find(text =>
          text.length <= 160 && /确认(?:定时)?投稿|安全验证|滑块验证|短信验证/.test(text));
        if (action) return finish({ officialMessage: action });
      }
      finish(null);
    };
    const observer = new MutationObserver(read);
    const timer = setTimeout(done, 14000);
    const finish = result => {
      clearTimeout(timer);
      clearTimeout(settled);
      observer.disconnect();
      resolve(result);
    };
    observer.observe(document.body, { attributes: true, childList: true, characterData: true, subtree: true });
    if (root !== document) observer.observe(root, { attributes: true, childList: true, characterData: true, subtree: true });
    button.click();
    read();
  });
}
