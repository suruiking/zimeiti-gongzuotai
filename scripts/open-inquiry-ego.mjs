const name = "Inquiry Workbench";
const entry = (await listTaskSpaces()).find(space => space.name === name);
if (entry?.ownership === "agentDelegatedToUser") {
  throw new Error("Return control of the Inquiry Workbench tab before launching again.");
}

const task = !entry ? await taskSpace(name)
  : entry.ownership === "user" ? await claimTaskSpace(entry.id)
  : await taskSpace(entry.id);
const page = (await task.pages())[0] ?? await task.adopt((await task.tabs())[0].page);
const origin = "http://127.0.0.1:8000";
if (!(await page.url()).startsWith(`${origin}/`)) await page.goto(`${origin}/`);
await page.waitForSelector("#app", { timeout: 10000 });
console.log(`Ego Lite workbench ready: ${await page.url()}`);
