const config = globalThis.workbenchAccountConfig;

async function installAssistant(manager) {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = fileURLToPath(new URL("./Select-EgoExtensionFolder.ps1", import.meta.url));
  const picker = spawn(config.powershell, [
    "-NoProfile", "-NonInteractive", "-Sta", "-File", script,
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let diagnostics = "";
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  picker.stdout.on("data", chunk => {
    output += chunk;
    if (output.includes("READY")) ready(true);
  });
  picker.stderr.on("data", chunk => { diagnostics += chunk; });
  const completed = new Promise(resolve => {
    picker.on("error", error => { diagnostics += error.message; });
    picker.once("close", code => { ready(false); resolve(code === 0); });
  });
  const timeout = setTimeout(() => picker.kill(), 11000);
  try {
    if (!await started) throw new Error("Folder chooser automation could not start");
    await manager.evaluate(() => {
      document.querySelector("extensions-manager").shadowRoot.querySelector("extensions-toolbar")
        .shadowRoot.querySelector("#loadUnpacked").click();
    });
    if (!await completed) throw new Error("Folder chooser was not confirmed");
  } catch (error) {
    throw new Error(error.message + (diagnostics ? ": " + diagnostics.trim() : ""));
  } finally {
    clearTimeout(timeout);
    if (picker.exitCode === null) picker.kill();
  }
}

const name = config.key ? "Workbench account " + config.key : "Inquiry Workbench";
const availableProfiles = await profiles();
if (!availableProfiles.some(profile => profile.id === config.profile)) {
  console.log("WORKBENCH_EGO_MISSING_PROFILE");
  throw new Error("Ego account profile unavailable");
}
const entry = (await listTaskSpaces()).find(space => space.name === name);
if (entry && entry.profileId !== config.profile) throw new Error("Wrong account profile");
if (entry?.ownership === "agentDelegatedToUser") {
  console.error("WORKBENCH_EGO_ACCOUNT_IN_USE");
  throw new Error("Account space is in use");
}
let task = !entry ? await createTaskSpace(name, { profileId: config.profile })
  : entry.ownership === "user" ? await claimTaskSpace(entry.id) : await useTaskSpace(entry.id);
const pages = await task.pages();
let workbench = (await task.tabs()).find(tab => tab.url?.startsWith(config.origin + "/"))?.page;
if (!workbench) {
  workbench = pages.find(page => page.label === "p1" && !entry) ?? await task.newPage();
  await workbench.goto(config.destination);
}
function requestWorkbench(action, timeout) {
  return workbench.evaluate(({ action, timeout }) => new Promise(resolve => {
    const id = crypto.randomUUID();
    const listener = event => {
      if (event.source === window && event.origin === location.origin &&
          event.data?.source === "zolytech-extension" && event.data?.id === id) {
        clearTimeout(timer);
        window.removeEventListener("message", listener);
        resolve(event.data.result);
      }
    };
    window.addEventListener("message", listener);
    const timer = setTimeout(() => { window.removeEventListener("message", listener); resolve(null); }, timeout);
    window.postMessage({ source: "zolytech-workbench", id, action, protocol: 2 }, location.origin);
  }), { action, timeout });
}
const ping = () => requestWorkbench("ping", 1500);
let capabilities = await ping();
if (!capabilities?.egoBound) {
  await workbench.reload();
  capabilities = await ping();
}
const matches = assistant => assistant?.egoBound && assistant.extensionVersion === config.version &&
  assistant.profile === config.key && assistant.queueOrigin === config.origin &&
  assistant.publishRevision === config.publishRevision;
if (!matches(capabilities)) {
  const extensionTab = (await task.tabs()).find(tab => tab.url === "chrome://extensions/" || tab.url === "ego://extensions/");
  const manager = extensionTab?.page ?? await task.newPage();
  if (!extensionTab) await manager.goto("chrome://extensions/");
  const read = () => manager.evaluate(() => {
    const root = document.querySelector("extensions-manager")?.shadowRoot
      ?.querySelector("extensions-item-list")?.shadowRoot;
    return [...(root?.querySelectorAll("extensions-item") ?? [])]
      .filter(item => item.data?.name === "卓力格工作台同步助手")
      .map(item => ({ id: item.id, version: item.data.version, enabled: item.shadowRoot?.querySelector("#enableToggle")?.checked }));
  });
  const press = (id, selector) => manager.evaluate(({ id, selector }) => {
    const items = document.querySelector("extensions-manager").shadowRoot
      .querySelector("extensions-item-list").shadowRoot.querySelectorAll("extensions-item");
    const control = [...items].find(item => item.id === id)?.shadowRoot?.querySelector(selector);
    if (!control) throw new Error("Workbench extension control unavailable: " + selector);
    control.click();
  }, { id, selector });
  const initial = await read();
  let selected = initial.find(item => item.version === config.version);
  const enabled = initial.filter(item => item.enabled);
  const previous = enabled[0];
  const ensureDeveloperMode = async () => {
    await manager.evaluate(() => {
      const toolbar = document.querySelector("extensions-manager").shadowRoot.querySelector("extensions-toolbar").shadowRoot;
      const mode = toolbar.querySelector("#devMode");
      if (!mode.checked) mode.click();
    });
    await manager.waitForFunction(() => {
      const toolbar = document.querySelector("extensions-manager")?.shadowRoot?.querySelector("extensions-toolbar")?.shadowRoot;
      return Boolean(toolbar?.querySelector("#loadUnpacked")?.getBoundingClientRect().width);
    });
  };
  let previousDisabled = false;
  let replacementEnabled = false;
  try {
    if (enabled.length > 1) throw new Error("Multiple active copies of workbench extension");
    await ensureDeveloperMode();
    const reload = selected?.enabled ? selected : !selected ? previous : null;
    if (reload) {
      // Reload an unpacked extension in place when the same folder was updated.
      await press(reload.id, "#dev-reload-button");
      for (let i = 0; i < 8; i++) {
        selected = (await read()).find(item => item.id === reload.id && item.version === config.version);
        if (selected) break;
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
    if (!selected) {
      // A new portable folder has a different unpacked extension ID.
      await installAssistant(manager);
      for (let i = 0; i < 16 && !selected; i++) {
        selected = (await read()).find(item => item.version === config.version);
        if (!selected) await new Promise(resolve => setTimeout(resolve, 250));
      }
      if (!selected) throw new Error("Required extension version was not listed");
      replacementEnabled = Boolean(selected.enabled);
    }
    if (previous && previous.id !== selected.id) {
      await press(previous.id, "#enableToggle");
      previousDisabled = true;
    }
    if (!selected.enabled) {
      await press(selected.id, "#enableToggle");
      replacementEnabled = previous?.id !== selected.id;
    }
    if (previous && previous.id !== selected.id) {
      await manager.waitForFunction((id) => {
        const list = document.querySelector("extensions-manager").shadowRoot
          .querySelector("extensions-item-list").shadowRoot;
        const old = [...list.querySelectorAll("extensions-item")].find(item => item.id === id);
        return old?.shadowRoot?.querySelector("#enableToggle")?.checked === false;
      }, previous.id, { timeout: 3000 });
    }
    await manager.goto("chrome-extension://" + selected.id + "/bind-ego.html?" +
      new URLSearchParams({ profile: config.key, origin: config.origin })).catch(error => {
      // Ego does not expose this extension page to CDP.
      if (!/Session with given id not found|blocks CDP access/.test(error.message)) throw error;
    });
    await workbench.reload();
    for (let attempt = 0; attempt < 6; attempt++) {
      capabilities = await ping();
      if (matches(capabilities)) break;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (!matches(capabilities)) throw new Error("Extension connection and publish revision could not be verified");
  } catch (error) {
    if (previousDisabled || replacementEnabled && previous) {
      await manager.goto("chrome://extensions/").catch(() => {});
      if (replacementEnabled) await press(selected.id, "#enableToggle").catch(() => {});
      if (previousDisabled) await press(previous.id, "#enableToggle").catch(() => {});
    }
    console.error(initial.length ? "WORKBENCH_EGO_UPGRADE_FAILED" : "WORKBENCH_EGO_INSTALL_FAILED", error.message);
    await task.finish({ keep: (await task.pages()).map(page => page.label) }).catch(() => {});
    throw error;
  }
}
const official = config.contact || config.studio;
let officialPage;
if (official) {
  const target = new URL(official);
  const existing = (await task.tabs()).find(tab => {
    try { return config.contact ? tab.url === official : new URL(tab.url).origin === target.origin; }
    catch { return false; }
  });
  officialPage = existing?.page ?? await task.newPage();
  if (!existing) await officialPage.goto(official);
  await officialPage.cdp("Page.bringToFront", {}).catch(() => {});
}
const keep = (await task.tabs()).filter(tab => tab.label &&
  !tab.url?.startsWith("chrome-extension://") && tab.url !== "chrome://extensions/" && tab.url !== "ego://extensions/")
  .map(tab => tab.label);
if (officialPage && !config.background && config.powershell) {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const script = fileURLToPath(new URL("./Show-EgoAccountSpace.ps1", import.meta.url));
  const id = task.spaceId;
  await task.handOff();
  try {
    const opened = spawnSync(config.powershell, [
      "-NoProfile", "-NonInteractive", "-Sta", "-File", script, "-SpaceName", name,
    ], { windowsHide: true, timeout: 5500 });
    if (opened.status === 0) console.log("WORKBENCH_EGO_FOREGROUND");
  } finally {
    task = await takeOverTaskSpace(id);
  }
}
await task.finish({ keep });
console.log("WORKBENCH_EGO_READY");
