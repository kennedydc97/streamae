const { spawnSync } = require("child_process");

function killProcessTree(child) {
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

module.exports = { killProcessTree };
