import { dirname, resolve } from "node:path";
import { cp, mkdir, readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const installedPlaywright = process.env.WORKBENCH_PLAYWRIGHT;
const { chromium } = await import(installedPlaywright
  ? pathToFileURL(installedPlaywright).href
  : "../.data/qa/node_modules/playwright/index.mjs");

const sourceExtension = resolve(process.env.WORKBENCH_EXTENSION);
const profile = resolve(process.env.WORKBENCH_PROFILE);
const digest = createHash("sha256");
for (const name of (await readdir(sourceExtension, { recursive: true, withFileTypes: true }))
  .filter(entry => entry.isFile()).map(entry => resolve(entry.parentPath, entry.name)).sort()) {
  digest.update(name.slice(sourceExtension.length));
  digest.update(await readFile(name));
}
// A new unpacked path gives updated code a fresh extension worker registration.
// The browser account profile and its signed-in websites stay in the same directory.
const extension = resolve(dirname(profile), ".sync-extension-runtime", digest.digest("hex").slice(0, 16));
await mkdir(extension, { recursive: true });
await cp(sourceExtension, extension, { recursive: true, force: true });
const context = await chromium.launchPersistentContext(profile, {
  channel: "chromium",
  headless: false,
  viewport: null,
  chromiumSandbox: Boolean(installedPlaywright),
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});

try {
  const worker = context.serviceWorkers().find(candidate => candidate.url().startsWith("chrome-extension://"))
    ?? await context.waitForEvent("serviceworker", { predicate: candidate => candidate.url().startsWith("chrome-extension://"), timeout: 10000 });
  const profileKey = process.env.WORKBENCH_ACCOUNT_KEY ?? "";
  const destination = new URL(process.env.WORKBENCH_PAGE);
  await worker.evaluate(({ key, origin }) => chrome.storage.local.set({
    "workbench.accountProfile": key, "workbench.backgroundQueue": true, "workbench.queueOrigin": origin,
  }), { key: profileKey, origin: destination.origin });
  if (!["sync_batch", "open_editor", "check_publish"].some(key => destination.searchParams.has(key))) {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(destination.href);
    if (profileKey) await page.getByText("当前账号窗口", { exact: false }).waitFor({ timeout: 10000 });
  }
  if (process.env.WORKBENCH_CONTACT_PAGE) {
    const contact = await context.newPage();
    await contact.goto(process.env.WORKBENCH_CONTACT_PAGE, { waitUntil: "domcontentloaded" }).catch(error => {
      console.warn("The Douyin profile tab did not finish loading:", error.message);
    });
  }
  const version = await worker.evaluate(() => chrome.runtime.getManifest().version);
  await new Promise(resolve => setTimeout(resolve, 3500));
  const queueStatus = await worker.evaluate(() => chrome.storage.session.get('workbench.queueStatus'));
  console.log('Queue worker status: ' + JSON.stringify(queueStatus['workbench.queueStatus'] ?? null));
  console.log(`Workbench ready with extension ${version}. Keep this window open while using Chrome.`);
  await new Promise(resolve => context.once("close", resolve));
} finally {
  await context.close().catch(() => {});
}
