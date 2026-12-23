const status = document.querySelector("#binding-status");
const params = new URLSearchParams(location.search);
try {
  const key = params.get("profile");
  const origin = params.get("origin");
  if (key === null || !/^(?:[a-f0-9]{32})?$/.test(key) ||
      !["http://127.0.0.1:8000", "http://127.0.0.1:5173"].includes(origin)) {
    throw new Error("账号配置参数无效");
  }
  const current = await chrome.storage.local.get(["workbench.accountProfile", "workbench.egoBound"]);
  if (current["workbench.egoBound"] && current["workbench.accountProfile"] !== key) {
    throw new Error("此浏览器配置已经绑定另一个账号");
  }
  await chrome.storage.local.set({
    "workbench.accountProfile": key,
    "workbench.egoBound": true,
    "workbench.backgroundQueue": true,
    "workbench.queueOrigin": origin,
  });
  status.dataset.state = "ready";
  status.textContent = "同步助手已连接";
} catch (error) {
  status.dataset.state = "error";
  status.textContent = error.message;
}
