const config = globalThis.workbenchMaintenanceConfig;
const baseName = "Workbench background " + (config.key || "default");
// Never claim a Space that was left open or taken over by the user.
const occupied = new Set((await listTaskSpaces()).map(space => space.name));
let name = baseName;
for (let index = 2; occupied.has(name); index++) name = baseName + " " + index;
const task = await createTaskSpace(name, { profileId: config.profile });
try {
  const page = task.page("p1");
  await page.goto(config.origin + "/maintenance-space");
  const request = async (action, timeout, fields = {}) => {
    const id = await page.evaluate(({ action, fields }) => {
      const id = crypto.randomUUID();
      const receive = event => {
        if (event.source !== window || event.origin !== location.origin ||
            event.data?.source !== "zolytech-extension" || event.data.id !== id) return;
        window.removeEventListener("message", receive);
        window.workbenchMaintenanceResult = { id, result: event.data.result };
      };
      window.addEventListener("message", receive);
      window.postMessage({ source: "zolytech-workbench", id, action, ...fields }, location.origin);
      return id;
    }, { action, fields });
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const reply = await page.evaluate(id => {
        const reply = window.workbenchMaintenanceResult;
        return reply?.id === id ? reply : null;
      }, id);
      if (reply) return reply.result;
      await new Promise(resolve => setTimeout(resolve, action === "ping" ? 150 : 1000));
    }
    return { ok: false, error: "Background assistant timed out" };
  };
  const ready = assistant => assistant?.egoBound && assistant.profile === config.key &&
    assistant.extensionVersion === config.version && assistant.backgroundMaintenance;
  let assistant = await request("ping", 3000);
  if (!ready(assistant)) {
    if (!config.allowReload) throw new Error("Cannot reload the assistant during a publish job");
    const manager = await task.newPage();
    try {
      await manager.goto("chrome://extensions/");
      const button = () => {
        const items = document.querySelector("extensions-manager")?.shadowRoot
          ?.querySelector("extensions-item-list")?.shadowRoot?.querySelectorAll("extensions-item") ?? [];
        const matching = [...items].filter(item => item.data?.name === "卓力格工作台同步助手");
        return matching.length === 1 ? matching[0].shadowRoot?.querySelector("#dev-reload-button") : undefined;
      };
      // Keep installation and the folder picker on the account management path.
      await manager.waitForFunction(`Boolean((${button})())`, undefined, { timeout: 3500 });
      await manager.evaluate(`(${button})()?.click()`);
    } finally {
      await manager.close();
    }
    for (let i = 0; i < 4 && !ready(assistant); i++) {
      await page.reload();
      assistant = await request("ping", 2000);
    }
  }
  if (!ready(assistant)) throw new Error("Matching workbench assistant is unavailable");
  const result = await request("maintenance", 240000,
    { collectMetrics: config.collectMetrics, taskIds: config.taskIds });
  if (!result?.ok) throw new Error(result?.error || "Background job failed");
} finally {
  const space = (await listTaskSpaces()).find(item => item.id === task.spaceId);
  if (space && space.ownership !== "user" && space.ownership !== "agentDelegatedToUser") {
    await task.finish({ keep: [] });
  }
}
console.log("WORKBENCH_MAINTENANCE_DONE");
