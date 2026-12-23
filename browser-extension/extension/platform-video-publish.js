import { verifyPublisherAccount, withTabEditRetry } from "./workbench-accounts.js";

export async function publishPlatformVideo({ tabId, frameId, data, uploadStarted }, task, armDispatch) {
  const platform = data.platform;
  const topics = platform === "xiaohongshu" ? task.tags ?? [] : [];
  const target = { tabId, frameIds: [frameId] };
  const scheduled = task.nativeScheduleAt ? chinaScheduleFields(task.nativeScheduleAt) : null;
  const inspectEditor = (click, editor) => chrome.scripting.executeScript({
    target,
    func: inspectPlatformVideo,
    args: [{ platform, title: task.title, description: topics.length ? task.description : task.publishDescription ?? task.description,
      topics, filename: task.video.name,
      attemptId: task.workbenchAttempt, coverId: task.cover?.id, coverProof: task.coverProof, click, editor, scheduled }],
  }).then(([response]) => response?.result);
  const inspect = () => withTabEditRetry(() => inspectEditor(false));
  const leaveReady = message => ({ status: "ready", message });
  if (!uploadStarted) return leaveReady("没有确认本次视频已传入发布页，请在平台页面核对后发表。");
  if (scheduled) {
    const [configured] = await chrome.scripting.executeScript({
      target, func: configurePlatformSchedule, args: [platform, scheduled],
    });
    if (!configured?.result) return leaveReady("官网未保存预约时间，请打开发布页检查日期、时间和时区。");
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
  const result = await inspectEditor(true, state.editor);
  if (result?.coverPending) return { status: "cover_pending", message: result.reason };
  if (result?.accepted) {
    const workId = resolveReceiptWorkId(platform, result.receipts);
    return { status: "submitted", ...(workId && { work_id: workId }), message: scheduled
      ? "平台已确认接收定时投稿，到点由平台发布。"
      : "平台已确认收到投稿，请在作品管理查看审核或发表结果。" };
  }
  if (result?.notClicked) return { status: "ready", message: "确认提交前平台表单发生变化，请核对后手动发表。" };
  return { status: "uncertain", message: "未读到平台确认，请先在平台作品管理核对结果。" };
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
    for (const link of links) {
      try {
        const url = new URL(link);
        const match = url.origin === rules.origin && !url.username && !url.password && rules.path?.exec(url.pathname);
        if (match) ids.add(match[1]);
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
  if (platform === "wechat") {
    const label = exactOption(".weui-desktop-radio-group label", "定时");
    if (!label) return false;
    if (!label.querySelector("input:checked")) label.click();
    await tick();
    const publishTime = () => get('input[placeholder="请选择发表时间"]');
    const field = publishTime();
    if (!field) return false;
    const expected = `${scheduled.date} ${scheduled.time}`;
    if (field.value !== expected) {
      const panel = ".weui-desktop-picker__panel_day";
      if (!get(panel)) field.click();
      await tick();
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
        if (!arrow || arrow.disabled) return false;
        arrow.click();
        await tick();
        if (Math.abs(displayed() - wanted) >= Math.abs(current - wanted)) return false;
      }
      if (displayed() !== wanted) return false;
      const day = exactOption(`${panel} td a:not(.weui-desktop-picker__faded):not(.weui-desktop-picker__disabled)`,
        String(Number(scheduled.day)));
      if (!day) return false;
      day.click();
      await tick();
      if (!get(panel)) publishTime()?.click();
      const time = get('input[placeholder="请选择时间"]');
      if (!time) return false;
      if (!get(".weui-desktop-picker__time__hour")) time.click();
      await tick();
      for (const [unit, value] of [["hour", scheduled.hour], ["minute", scheduled.minute]]) {
        const option = exactOption(`.weui-desktop-picker__time__${unit} li:not(.weui-desktop-picker__disabled)`, value);
        if (!option) return false;
        option.click();
        await tick();
      }
      (root.querySelector("body") ?? document.body).click();
      await tick();
    }
    return Boolean(label.querySelector("input:checked") && publishTime()?.value === expected);
  }
  if (platform === "xiaohongshu") {
    const toggle = get(".post-time-wrapper .d-switch-simulator");
    if (!toggle) return false;
    if (toggle.classList.contains("unchecked")) toggle.click();
    await tick();
    const field = get(".post-time-wrapper .d-datepicker-input-filter input");
    if (!field || field.disabled) return false;
    const value = `${scheduled.date} ${scheduled.time}`;
    if (field.value !== value) {
      if (!get(".d-datepicker-body")) field.focus();
      await tick();
      const header = () => get(".d-datepicker-body .d-datepicker-selector")?.innerText.replace(/\s/g, "");
      const month = `${scheduled.year}年${Number(scheduled.month)}月`;
      if (header() !== month) {
        const next = get(".d-datepicker-body .d-datepicker-header > :nth-child(4) .d-clickable");
        if (!next) return false;
        next.click();
        await tick();
      }
      if (header() !== month) return false;
      const day = exactOption(".d-datepicker-body .d-datepicker-cell.d-clickable:not(.disabled)", String(Number(scheduled.day)));
      if (!day) return false;
      day.click();
      await tick();
      for (const [column, part] of [[1, scheduled.hour], [3, scheduled.minute]]) {
        const option = exactOption(`.d-datepicker-body .d-timepicker-timebar:nth-child(${column}) .d-timepicker-time.d-clickable:not(.disabled)`, part);
        if (!option) return false;
        option.click();
        await tick();
      }
      document.body.click();
      await tick();
    }
    return Boolean(get(".post-time-wrapper .d-switch-simulator.checked") &&
      get(".post-time-wrapper .d-datepicker-content")?.innerText.trim() === value);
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
export async function inspectPlatformVideo({ platform, title, description, topics = [], filename, attemptId, coverId, coverProof, click, editor, scheduled }) {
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
    const nodes = all("[data-zolytech-cover-attempt]").filter(node => node.getAttribute("data-zolytech-cover-attempt") === attemptId);
    const node = nodes.length === 1 ? nodes[0] : null;
    const source = node && (coverProof?.kind === "image" ? node.currentSrc || node.src : getComputedStyle(node).backgroundImage);
    if (!source || source !== coverProof?.signature) return { coverPending: true, reason: "封面待确认，请打开原发布页核对。" };
  }

  let titleField, descriptionField, button, assetKey;
  let topicKey = "";
  if (platform === "wechat") {
    titleField = one('input[placeholder*="填写短标题"]');
    descriptionField = one(".post-desc-box .input-editor[contenteditable]");
    const buttons = all(".form-btns button.weui-desktop-btn_primary").filter(item => exact(item, "发表"));
    if (buttons.length === 1) button = buttons[0];
    const media = one(".video-content video");
    assetKey = media?.readyState >= 2 && media.duration > 0 ? media.currentSrc || media.src : "";
    if (!assetKey) return loaded();
    const selected = all(".weui-desktop-radio-group input:checked").map(item => item.closest("label"));
    const field = one('input[placeholder="请选择发表时间"]');
    const correctTime = scheduled
      ? selected.some(label => exact(label, "定时")) && field?.value === `${scheduled.date} ${scheduled.time}`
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
      ? timing?.classList.contains("checked") && exact(one(".post-time-wrapper .d-datepicker-content"), scheduleText)
      : timing?.classList.contains("unchecked");
    if (!exact(scope, "公开可见") || !correctTime) return options();
    if (host?.getAttribute("submit-disabled") === "true" || host?.getAttribute("submit-loading") === "true") return options();
  } else {
    titleField = one('input[placeholder="请输入稿件标题"]');
    descriptionField = one(".ql-editor[contenteditable]");
    button = one(".submit-actions .submit-add");
    const video = one(".file-item-content-text");
    const name = video?.querySelector(".title-text")?.getAttribute("title");
    if (!video || name !== filename.replace(/\.[^.]+$/, "") || !exact(video.querySelector(".file-item-content-status-text"), "上传完成")) return loaded();
    assetKey = name;
    const category = one(".video-human-type");
    const categoryText = normalized(category?.innerText).replace(/^\*?分区/, "");
    const tags = all(".tag-pre-wrp .label-item-v2-container");
    const enabled = all(".time-container .switch-container").some(item => item.getAttribute("aria-checked") === "true" ||
      item.classList.contains("switch-container-active"));
    const validTime = scheduled ? enabled &&
      one(".time-container .date-picker-timezone-wrp .bcc-select-input-inner")?.value.includes("Beijing") &&
      exact(one(".time-container .date-picker-date .date-show"), scheduled.date) &&
      exact(one(".time-container .date-picker-timer .date-show"), scheduled.time) : !enabled;
    if (!categoryText || /请选择|选择分区/.test(categoryText) || !tags.length || !validTime) return options();
  }

  const expected = { wechat: "发表", xiaohongshu: "发布", bilibili: "立即投稿" }[platform];
  const messages = "[role='dialog'], [aria-modal='true'], .weui-desktop-dialog, .d-modal, .bcc-modal";
  const blockers = /上传失败|正在上传|上传中|正在转码|转码中|审核验证|安全验证|滑块验证|请先登录|填写必填项/;
  const rowIssues = all("[aria-invalid='true'], .bcc-input-error, .weui-desktop-form__input_error");
  if (!button || !exact(button, expected) || all(messages).length || rowIssues.length) return options();
  if (button.disabled || button.getAttribute("aria-disabled") === "true" ||
      button.getAttribute("aria-busy") === "true" || /disabled|loading/.test(button.className)) {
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
    window.__zolytechVideoEditor = { key, assetKey, button, topicKey };
    return { editor: key };
  }
  const previous = window.__zolytechVideoEditor;
  delete window.__zolytechVideoEditor;
  if (!previous || previous.key !== editor || previous.assetKey !== assetKey ||
      previous.button !== button || previous.topicKey !== topicKey) return notClicked;

  const receiptSelector = "[role='alert'], [role='status'], [aria-live], .weui-desktop-toast, .d-toast, .bcc-message, .submission-success, .publish-success";
  const success = /^(?:视频|笔记|稿件)?(?:定时发布成功|定时发表成功|定时投稿成功|预约成功|发布成功|发表成功|投稿成功|提交成功)(?:[！!。.]|等待审核|请等待审核)*$/;
  const receipts = () => new Set([...all(receiptSelector), ...(root === document ? [] : all(receiptSelector, document))]
    .filter(item => success.test(normalized(item.innerText)) ||
    [...item.children].some(child => visible(child) && child.tagName !== "A" && success.test(normalized(child.innerText)))));
  const existing = new Set(receipts());
  return new Promise(resolve => {
    const found = new Map();
    const attribute = { wechat: "data-object-id", xiaohongshu: "data-note-id", bilibili: "data-bvid" }[platform];
    let settled;
    const read = () => {
      for (const item of receipts()) {
        if (existing.has(item)) continue;
        const candidate = { id: item.getAttribute(attribute), links: all("a[href]", item).map(link => link.href) };
        const previous = found.get(item);
        found.set(item, { id: candidate.id || previous?.id, links: [...new Set([...(previous?.links ?? []), ...candidate.links])] });
      }
      if (found.size && !settled) settled = setTimeout(done, 1200);
    };
    const done = () => finish(found.size ? { accepted: true, receipts: [...found.values()] } : null);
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
