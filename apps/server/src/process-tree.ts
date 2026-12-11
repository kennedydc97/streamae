import { spawnSync, type ChildProcess } from "node:child_process";

export function killProcessTree(child: ChildProcess | null | undefined): void {
  if (!child?.pid) return;
  const pid = child.pid;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    child.kill("SIGTERM");
  } catch {
    // already gone
  }
}
