(() => {
  if (!["http://127.0.0.1:8000", "http://127.0.0.1:5173"].includes(location.origin)) return;

  window.addEventListener("message", async (event) => {
    const request = event.data;
    if (event.source !== window || event.origin !== location.origin ||
        request?.source !== "zolytech-workbench" || !/^[\da-f-]{36}$/.test(request.id)) return;
    const type = {
      ping: "WORKBENCH_CAPABILITIES", sync: "WORKBENCH_SYNC", "publish-status": "WORKBENCH_PUBLISH_STATUS",
      "account-open": "WORKBENCH_ACCOUNT_OPEN", "account-status": "WORKBENCH_ACCOUNT_STATUS",
      "open-editor": "WORKBENCH_OPEN_EDITOR",
      maintenance: "WORKBENCH_MAINTENANCE",
      "wechat-metrics": "WORKBENCH_WECHAT_METRICS",
    }[request.action];
    if (typeof type !== "string") return;

    let result;
    try {
      result = await chrome.runtime.sendMessage({
        type, taskId: request.taskId, protocol: request.protocol, platform: request.platform,
        taskIds: request.taskIds, collectMetrics: request.collectMetrics,
      });
      result ??= { ok: false, error: "扩展没有返回结果，请重新加载工作台。" };
    } catch {
      result = { ok: false, error: "扩展无法连接，请重新加载扩展和工作台。" };
    }
    window.postMessage({ source: "zolytech-extension", id: request.id, result }, location.origin);
  });
})();
