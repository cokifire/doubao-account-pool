import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile) as unknown as LocalExecFile;
const LOCAL_RESOLVE_TIMEOUT_MS = 120000;

type LocalExecFile = (
  command: string,
  args: string[],
  options: { timeout: number; windowsHide: boolean; maxBuffer: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface LocalResolverDependencies {
  scriptPath?: string;
  execFile?: LocalExecFile;
}

async function defaultScriptPath() {
  const electron = await import("electron");
  const app = electron.app || electron.default?.app;
  const root = app.isPackaged ? process.resourcesPath : app.getAppPath();
  return path.join(root, "scripts", "nowatermark_downloader.py");
}

export function parseLocalResolverOutput(stdout: string): string {
  const lines = stdout.trim().split(/\r?\n/).reverse();
  for (const line of lines) {
    try {
      const payload = JSON.parse(line) as { cleanVideoUrl?: unknown };
      if (typeof payload.cleanVideoUrl === "string") {
        const protocol = new URL(payload.cleanVideoUrl).protocol;
        if (protocol === "http:" || protocol === "https:") return payload.cleanVideoUrl;
      }
    } catch {
      // Python 进度输出不是 JSON，继续向前查找最终结果。
    }
  }
  return "";
}

function pythonCandidates(): Array<{ command: string; prefixArgs: string[] }> {
  if (process.platform === "win32") {
    return [{ command: "python", prefixArgs: [] }, { command: "py", prefixArgs: ["-3"] }];
  }
  const commands = process.platform === "darwin"
    ? ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "python3"]
    : ["python3"];
  return commands
    .filter((command) => !path.isAbsolute(command) || existsSync(command))
    .map((command) => ({ command, prefixArgs: [] }));
}

export async function resolveLocalCleanVideoUrl(
  shareUrl: string,
  dependencies: LocalResolverDependencies = {}
): Promise<string> {
  const run = dependencies.execFile || execFileAsync;
  const scriptPath = dependencies.scriptPath || await defaultScriptPath();
  const candidates = pythonCandidates();
  let result: { stdout: string; stderr: string } | undefined;
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      result = await run(
        candidate.command,
        [...candidate.prefixArgs, scriptPath, "--resolve-only", shareUrl],
        { timeout: LOCAL_RESOLVE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }
      );
      break;
    } catch (error) {
      lastError = error;
      if ((error as { code?: string })?.code !== "ENOENT") {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`本地去水印错误：${detail}。请确认已安装 Python 和 cryptography（pip install cryptography）。`);
      }
    }
  }
  if (!result) {
    const detail = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`本地去水印错误：${detail}。请确认已安装 Python 和 cryptography（pip install cryptography）。`);
  }

  const cleanVideoUrl = parseLocalResolverOutput(result.stdout);
  if (!cleanVideoUrl) {
    const detail = result.stderr.trim().slice(0, 300);
    throw new Error(`本地去水印错误：脚本没有返回有效视频地址${detail ? `，${detail}` : ""}`);
  }
  return cleanVideoUrl;
}
