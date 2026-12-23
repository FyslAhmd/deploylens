import { execFile } from "node:child_process";

type CommandFailure = "not-found" | "permission-denied" | "timeout" | "output-limit" | "failed";

export type CommandResult =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; reason: CommandFailure };

export type CommandRunner = (file: string, args: readonly string[]) => Promise<CommandResult>;

interface CommandLimits {
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export function runCommand(
  file: string,
  args: readonly string[],
  { timeoutMs = 3000, maxOutputBytes = 2 * 1024 * 1024 }: CommandLimits = {},
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(file, [...args], {
      encoding: "utf8",
      shell: false,
      env: { ...process.env, LC_ALL: "C" },
      timeout: timeoutMs,
      maxBuffer: maxOutputBytes,
      killSignal: "SIGKILL",
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, stdout, stderr });
      } else if (error.code === "ENOENT") {
        resolve({ ok: false, reason: "not-found" });
      } else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        resolve({ ok: false, reason: "output-limit" });
      } else if (error.killed) {
        resolve({ ok: false, reason: "timeout" });
      } else if (error.code === "EACCES" || error.code === "EPERM"
        || /\b(?:permission denied|operation not permitted)\b/iu.test(stderr)) {
        resolve({ ok: false, reason: "permission-denied" });
      } else {
        resolve({ ok: false, reason: "failed" });
      }
    });
  });
}
