// Observe the single native editor submission. This does not send a request.
export function observeBilibiliSubmission(attempt, title, scheduledAt) {
  if (location.origin !== "https://member.bilibili.com" ||
      !/^\/platform\/upload\/video\/frame\/?$/.test(location.pathname)) return false;

  const previous = window.__zolytechBilibiliReceipt;
  previous?.stop();
  const nativeFetch = window.fetch;
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;
  let editorTask;
  for (let node = document.querySelector(".submit-actions"); node && !editorTask; node = node.parentElement) {
    const vm = node.__vue__;
    const candidate = vm?.$taskConfig?.get?.(vm.$taskConfig.currentTaskId);
    if (candidate?.archive?.title === title) editorTask = candidate;
  }
  const nativeReport = editorTask?.submitReport;
  const requests = new WeakSet();
  const expected = scheduledAt ? Date.parse(scheduledAt) / 1000 : 0;
  const state = { attempt, result: null, stop };
  const sayOfficialError = message => {
    if (!state.result && typeof message === "string" && message.trim() && message.trim() !== "0") {
      state.result = { officialMessage: message.trim().slice(0, 140) };
    }
  };
  let nativeSubmitStarted = false;
  function observeEditorReport(stage, event, detail) {
    if (editorTask.archive?.title === title) {
      if (stage === "start" && event === "click_submit") nativeSubmitStarted = true;
      if (nativeSubmitStarted && stage === "end" && ["submit_error", "check_params_error"].includes(event)) {
        sayOfficialError(detail?.extends?.error);
      }
    }
    return Reflect.apply(nativeReport, this, arguments);
  }
  const isSubmission = (address, method) => {
    try {
      const url = new URL(address, location.href);
      return String(method).toUpperCase() === "POST" && url.origin === location.origin &&
        /^\/x\/vu\/web\/add(?:\/v3)?\/?$/.test(url.pathname);
    } catch { return false; }
  };
  const readTiming = body => {
    try {
      const form = JSON.parse(body);
      if (form.title !== title) return null;
      const time = form.dtime ?? 0;
      return (typeof time === "string" && /^\d+$/.test(time)) || Number.isSafeInteger(time) ? Number(time) : null;
    } catch { return null; }
  };
  const record = (payload, timing) => {
    const code = typeof payload?.code === "string" && /^-?\d+$/.test(payload.code) ? Number(payload.code) : payload?.code;
    if (state.result || timing === null || !Number.isSafeInteger(code)) return;
    const id = payload.data?.bvid;
    if (code === 0 && typeof id === "string" && /^BV[A-Za-z0-9]{10}$/.test(id)) {
      state.result = { workId: id, timingMatches: timing === expected };
    } else if (code !== 0 && timing === expected) {
      sayOfficialError(payload.message ?? payload.msg);
      if (!state.result) sayOfficialError("投稿未受理，平台错误 " + code);
    }
  };
  function readFetch(input, init) {
    const request = input instanceof Request ? input : null;
    let content;
    if (isSubmission(request?.url ?? input, init?.method ?? request?.method ?? "GET")) {
      try { content = init?.body ?? request?.clone().text(); } catch {}
    }
    const result = Reflect.apply(nativeFetch, this, arguments);
    if (content !== undefined) {
      void result.then(async response => {
        const copy = response.clone();
        const timing = readTiming(await content);
        if (timing !== null) record(await copy.json(), timing);
        else void copy.body?.cancel().catch(() => {});
      }).catch(() => {});
    }
    return result;
  }
  function open(method, address) {
    if (isSubmission(address, method)) requests.add(this);
    else requests.delete(this);
    return Reflect.apply(nativeOpen, this, arguments);
  }
  function send(body) {
    const timing = requests.has(this) ? readTiming(body) : null;
    if (timing !== null) this.addEventListener("loadend", () => {
      try {
        record(this.responseType === "json" ? this.response : JSON.parse(this.responseText), timing);
      } catch {}
    }, { once: true });
    return Reflect.apply(nativeSend, this, arguments);
  }
  const timer = setTimeout(stop, 40000);
  function stop() {
    clearTimeout(timer);
    if (window.fetch === readFetch) window.fetch = nativeFetch;
    if (XMLHttpRequest.prototype.open === open) XMLHttpRequest.prototype.open = nativeOpen;
    if (XMLHttpRequest.prototype.send === send) XMLHttpRequest.prototype.send = nativeSend;
    if (editorTask?.submitReport === observeEditorReport) editorTask.submitReport = nativeReport;
    if (window.__zolytechBilibiliReceipt === state) delete window.__zolytechBilibiliReceipt;
  }
  window.__zolytechBilibiliReceipt = state;
  window.fetch = readFetch;
  XMLHttpRequest.prototype.open = open;
  XMLHttpRequest.prototype.send = send;
  if (typeof nativeReport === "function") editorTask.submitReport = observeEditorReport;
  return true;
}

export async function takeBilibiliSubmissionReceipt(attempt) {
  if (location.origin !== "https://member.bilibili.com") return null;
  const state = window.__zolytechBilibiliReceipt;
  if (state?.attempt !== attempt) return null;
  try {
    for (let index = 0; index < 28 && !state.result; index++) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    return state.result;
  } finally {
    state.stop();
  }
}
