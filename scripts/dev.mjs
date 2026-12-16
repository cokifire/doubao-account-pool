// 开发模式启动器（跨平台）。
//
// 背景：Windows 控制台默认代码页为 GBK(936)，而 Electron/Vite 等以 UTF-8 向
// stdout 写入中文日志。经 npm-run-all 管道转发后，终端会把 UTF-8 字节按 GBK
// 渲染，导致中文日志乱码（如「自动」显示成「鑷姩」）。
// 因此启动前先把共享控制台代码页切换为 UTF-8(65001)，仅对当前终端生效。
// macOS/Linux 无此问题，不需要处理。
import { spawnSync, spawn } from "node:child_process";
import { writeFileSync, unlinkSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PID_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", ".dev.pid");

if (process.platform === "win32") {
  try {
    spawnSync("chcp", ["65001"], { stdio: "ignore", shell: true });
  } catch {
    // 无控制台等场景下失败可忽略，仅影响日志显示，不阻断启动。
  }
}

function isAlive(pid) {
  if (process.platform === "win32") {
    // tasklist /FI 无论是否匹配，退出码都可能为 0，不能只看 status。
    // 匹配到进程时输出会包含该 PID；未匹配时输出为「没有运行的任务…」提示。
    const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], {
      encoding: "utf8"
    });
    return r.status === 0 && r.stdout.includes(String(pid));
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 同步等待（毫秒级）。启动期等待旧进程彻底退出、端口释放用，避免忙轮询。
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 按进程树整体终止（与 stop.mjs 同一套终止方式）。
function killTree(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // 进程已退出，忽略。
      }
    }
  }
}

// 判断 PID 当前对应进程的身份，用于启动时区分三种情况：
//   "ours"    —— 残留的本项目 dev 进程树根（可安全自动清理）
//   "other"   —— PID 已被系统复用为无关进程（不能误杀，只覆盖 PID 文件）
//   "unknown" —— 查询失败，无法确认（保守处理）
function classifyProcess(pid) {
  let out = null;
  if (process.platform === "win32") {
    // 优先 PowerShell（Win11 24H2 起已移除 wmic），失败退回 wmic。
    const ps = spawnSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`],
      { encoding: "utf8" }
    );
    if (ps.status === 0) {
      out = (ps.stdout || "").trim();
    } else {
      const wmic = spawnSync("wmic", [
        "process", "where", `ProcessId=${pid}`, "get", "CommandLine"
      ], { encoding: "utf8" });
      if (wmic.status === 0) out = wmic.stdout || "";
    }
  } else {
    try {
      out = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      out = null;
    }
  }

  if (out === null) return "unknown";
  // 本启动器固定以 `npm-run-all -p dev:renderer dev:electron` 启动子进程树，
  // 以此作为「确实是本项目 dev 进程」的指纹。
  return out.includes("npm-run-all") && out.includes("dev:electron") ? "ours" : "other";
}

// 等待进程退出，超时返回。taskkill /F 是同步的，这里再等进程/端口彻底释放，
// 避免新的 vite 端口被占用。
function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isAlive(pid)) {
    sleepSync(100);
  }
}

// 避免重复启动覆盖 PID 文件，导致旧进程变成无法精确停止的孤儿。
// 上次未正常关闭时，这里自动识别并清理残留，而不是直接报错阻断启动。
if (existsSync(PID_FILE)) {
  let oldPid = 0;
  try {
    oldPid = Number(readFileSync(PID_FILE, "utf8").trim());
  } catch {
    // 内容损坏，忽略，直接覆盖。
  }
  if (oldPid > 0 && isAlive(oldPid)) {
    const state = classifyProcess(oldPid);
    if (state === "ours") {
      console.error(`检测到残留的 dev 进程（PID ${oldPid}），自动停止后重新启动。`);
      killTree(oldPid);
      waitForExit(oldPid, 3000);
    } else if (state === "other") {
      console.error(`PID 文件中的进程 ${oldPid} 已不是本项目 dev 进程，忽略并继续启动。`);
    } else if (isAlive(oldPid)) {
      console.error(`检测到进程 ${oldPid} 仍在运行但无法确认身份，请先执行 npm stop 再启动。`);
      process.exit(1);
    }
  }
  try {
    unlinkSync(PID_FILE);
  } catch {
    // 已不存在，忽略。
  }
}

// `npm run dev -- --show-window` 只会把参数传给本脚本，不会自动透传到 electron 子进程。
// 这里转成环境变量交给 npm-run-all 的子进程，避免把 electron 专有参数塞给 vite。
// 用户也可以直接在终端设置 DOUBAO_SHOW_WINDOW=1，spawn 默认继承环境变量。
const showWindow = process.argv.slice(2).includes("--show-window");
const childEnv = showWindow
  ? { ...process.env, DOUBAO_SHOW_WINDOW: "1" }
  : process.env;

// Unix 下用 detached 建立独立进程组（组 ID == child.pid），使 `npm stop` 能按
// 进程组整体终止整棵 dev 进程树（vite + electron），而不是按进程名误杀。
// Windows 无进程组概念，改用 taskkill /T 按父进程树终止。
const child = spawn("npm-run-all", ["-p", "dev:renderer", "dev:electron"], {
  stdio: "inherit",
  shell: process.platform === "win32",
  env: childEnv,
  detached: process.platform !== "win32"
});

// 记录子进程（npm-run-all）PID，即整棵 dev 进程树的根，供 scripts/stop.mjs 精确停止。
writeFileSync(PID_FILE, String(child.pid));

function cleanup() {
  try {
    unlinkSync(PID_FILE);
  } catch {
    // PID 文件可能已被 stop 脚本删除，忽略。
  }
}

function shutdown() {
  killTree(child.pid);
  cleanup();
  process.exit(0);
}

child.on("error", (error) => {
  console.error("启动 dev 失败：", error);
  cleanup();
  process.exit(1);
});

child.on("exit", (code, signal) => {
  cleanup();
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});

// 兜底：终端 Ctrl+C / 外部终止时清理 PID 文件并停止子进程树。
process.on("exit", cleanup);
process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());
