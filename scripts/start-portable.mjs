import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

async function instanceAt(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/workbench-instance`, {
      redirect: "error", signal: AbortSignal.timeout(600),
    });
    return response.ok ? (await response.json()).instance : undefined;
  } catch {
    return undefined;
  }
}

function portInUse(port) {
  return new Promise(resolve => {
    const socket = connect(port, "127.0.0.1");
    const done = occupied => {
      socket.destroy();
      resolve(occupied);
    };
    socket.once("connect", () => done(true));
    socket.once("error", error => done(error.code !== "ECONNREFUSED"));
    socket.setTimeout(600, () => done(true));
  });
}

async function start() {
  if (!process.env.LOCALAPPDATA) throw new Error("无法找到 Windows 用户数据目录。");
  const data = resolve(process.env.WORKBENCH_DATA_DIR || join(process.env.LOCALAPPDATA, "ZolytechWorkbench"));
  mkdirSync(data, { recursive: true });
  const instance = createHash("sha256").update(data.toLowerCase()).digest("hex");
  const ports = [8000, 5173];
  const running = await Promise.all(ports.map(instanceAt));
  let port = ports[running.indexOf(instance)];

  if (!port) {
    const occupied = await Promise.all(ports.map(portInUse));
    port = ports[occupied.indexOf(false)];
    if (!port) throw new Error("本机 8000 和 5173 端口已被占用，请关闭占用端口的程序后重试。");

    const log = openSync(join(data, "server.log"), "a");
    let child;
    let serverError;
    try {
      const env = {
        ...process.env,
        PUBLISH_DATA_DIR: data,
        WORKBENCH_INSTANCE: instance,
        WORKBENCH_PORT: String(port),
      };
      delete env.PUBLISH_DATABASE_URL;
      child = spawn(join(root, "runtime", "python", "python.exe"), [
        "-I", "-m", "uvicorn", "app.main:app", "--app-dir", join(root, "backend"),
        "--host", "127.0.0.1", "--port", String(port),
      ], {
        cwd: root,
        detached: true,
        windowsHide: true,
        stdio: ["ignore", log, log],
        env,
      });
      child.once("error", error => { serverError = error; });
      child.unref();
    } finally {
      closeSync(log);
    }
    const deadline = Date.now() + 15000;
    while (await instanceAt(port) !== instance) {
      if (serverError) throw serverError;
      if (child.exitCode !== null || Date.now() >= deadline) {
        throw new Error(`本地服务启动失败，请查看 ${join(data, "server.log")}。`);
      }
      await delay(250);
    }
  }

  const response = await fetch(`http://127.0.0.1:${port}/api/accounts/default-douyin/open`, {
    method: "POST", headers: { "X-Zolytech-Account": "1" }, redirect: "error", signal: AbortSignal.timeout(110000),
  });
  if (!response.ok) throw new Error((await response.json()).detail || "无法打开工作台窗口。");
}

start().catch(error => {
  console.error(`工作台启动失败：${error.message}`);
  process.exitCode = 1;
});
