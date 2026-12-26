"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function findPosixShell() {
  if (process.platform !== "win32") {
    return { cmd: "sh", baseArgs: [], toShellPath: (p) => p };
  }

  const gitBashCandidates = [
    "C:\\Program Files\\Git\\bin\\sh.exe",
    "C:\\Program Files\\Git\\usr\\bin\\sh.exe",
    "C:\\Program Files (x86)\\Git\\bin\\sh.exe",
  ];
  for (const candidate of gitBashCandidates) {
    if (fs.existsSync(candidate)) {
      return {
        cmd: candidate,
        baseArgs: [],
        toShellPath: (p) => {
          const resolved = path.resolve(p);
          const m = resolved.match(/^([A-Za-z]):\\(.*)$/);
          if (m) {
            return `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
          }
          return resolved.replace(/\\/g, "/");
        },
      };
    }
  }

  // Fallback to WSL sh
  return {
    cmd: "wsl",
    baseArgs: ["-e", "sh"],
    toShellPath: (p) => {
      const resolved = path.resolve(p);
      const m = resolved.match(/^([A-Za-z]):\\(.*)$/);
      if (m) {
        return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
      }
      return resolved.replace(/\\/g, "/");
    },
  };
}

const SHELL = findPosixShell();

function runSh(script, env = {}) {
  const args = [...SHELL.baseArgs, "-c", script];
  const res = spawnSync(SHELL.cmd, args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 20000,
  });
  if (res.error) throw res.error;
  return res;
}

function makeTempDir(prefix = "phantun-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeExec(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content.replace(/\r\n/g, "\n"), { mode: 0o755 });
  try {
    fs.chmodSync(filePath, 0o755);
  } catch (_) {
    // Windows chmod is a no-op for +x
  }
}

module.exports = {
  REPO_ROOT,
  SHELL,
  runSh,
  makeTempDir,
  writeExec,
};
