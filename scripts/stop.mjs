// 开发模式停止脚本（跨平台）。
//
// 读取 dev 启动器写入的 PID 文件，按进程树精确停止整棵 dev 进程
// （vite + electron），避免按进程名误杀其它 electron / node 进程。
import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PID_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", ".dev.pid");

let pid;
try {
  pid = Number(readFileSync(PID_FILE, "utf8").trim());
} catch {
  console.error("未找到运行中的 dev 进程（.dev.pid 不存在）。");
  process.exit(1);
}

if (!Number.isInteger(pid) || pid <= 0) {
  console.error("PID 文件内容无效，请删除 .dev.pid 后重试。");
  process.exit(1);
}

if (process.platform === "win32") {
  // 按父进程树结束（含子进程 vite / electron）。
  spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
} else {
  // dev 启动器用 detached 创建了独立进程组（组 ID == pid），按组整体终止。
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      console.error(`进程 ${pid} 不存在或已退出。`);
    }
  }
}

// 兜底清理 PID 文件（dev 启动器退出时也会清理，这里防止残留）。
try {
  unlinkSync(PID_FILE);
} catch {
  // 已删除或不存在，忽略。
}

console.log("已停止 dev 进程。");
