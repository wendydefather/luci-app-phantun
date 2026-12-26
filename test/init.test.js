"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { REPO_ROOT, SHELL, runSh, makeTempDir, writeExec } = require("./helpers/shell-env");

const INIT_SCRIPT = path.join(REPO_ROOT, "phantun", "files", "etc", "init.d", "phantun");

function buildInitTestHarness(
  dir,
  { fw4 = true, instances = [], ubusRegistered = false, ubusExitCode = 0, runningInstances = [] } = {}
) {
  const binDir = path.join(dir, "bin");
  const sysNetDir = path.join(dir, "sysnet");
  const runDir = path.join(dir, "run");
  const nftablesDir = path.join(dir, fw4 ? "nftables.d" : "no-nftables-d");
  const procdLockFile = path.join(dir, "procd.lock");
  const procdInstancesFile = path.join(dir, "procd_instances");
  const procdStagedFile = path.join(dir, "procd_staged");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(sysNetDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  if (fw4) fs.mkdirSync(nftablesDir, { recursive: true });

  const fwLog = path.join(dir, "fw.log");
  const procdLog = path.join(dir, "procd.log");
  const loggerLog = path.join(dir, "logger.log");
  fs.writeFileSync(fwLog, "");
  fs.writeFileSync(procdLog, "");
  fs.writeFileSync(loggerLog, "");
  fs.writeFileSync(
    procdInstancesFile,
    runningInstances.length > 0 ? runningInstances.join("\n") + "\n" : ""
  );
  fs.writeFileSync(procdStagedFile, "");

  const mockFw = path.join(dir, "mock_fw.sh");
  writeExec(
    mockFw,
    `#!/bin/sh
printf '%s\\n' "$1" >> "${SHELL.toShellPath(fwLog)}"
`
  );
  writeExec(
    path.join(binDir, "logger"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${SHELL.toShellPath(loggerLog)}"
`
  );
  writeExec(
    path.join(binDir, "ubus"),
    `#!/bin/sh
if [ "$1" = "call" ] && [ "$2" = "service" ] && [ "$3" = "list" ]; then
  if [ "\${MOCK_UBUS_EXIT:-0}" != "0" ]; then
    exit "$MOCK_UBUS_EXIT"
  fi
  if [ "$MOCK_UBUS_REGISTERED" = "1" ]; then
    printf '{"phantun":{"instances":{}}}\\n'
  else
    printf '{}\\n'
  fi
fi
`
  );
  if (fw4) {
    writeExec(path.join(binDir, "nft"), "#!/bin/sh\nexit 0\n");
  }

  // Generate UCI config_get / config_get_bool / config_foreach sh stub
  const sectionsByType = { server: [], client: [] };
  const getters = [];
  for (const inst of instances) {
    sectionsByType[inst.type].push(inst.name);
    for (const [k, v] of Object.entries(inst)) {
      if (k === "name" || k === "type") continue;
      getters.push(`    "${inst.name}:${k}") eval "$var=\\"${String(v)}\\"" ;;`);
    }
  }

  const stub = `
config_load() { :; }
config_get() {
  local var="$1" sec="$2" opt="$3" def="$4"
  eval "$var=\\"$def\\""
  case "\${sec}:\${opt}" in
${getters.join("\n")}
  esac
}
config_get_bool() {
  config_get "$@"
}
config_foreach() {
  local fn="$1" stype="$2" arg="$3" s
  if [ "$stype" = "server" ]; then
    for s in ${sectionsByType.server.join(" ")}; do "$fn" "$s" "$arg"; done
  elif [ "$stype" = "client" ]; then
    for s in ${sectionsByType.client.join(" ")}; do "$fn" "$s" "$arg"; done
  fi
}
procd_lock() {
  local lock="$PROCD_LOCK_FILE"
  if command -v flock >/dev/null 2>&1; then
    exec 1000>"$lock"
    flock 1000
  else
    # Emulate OpenWrt procd_lock (FD 1000) when flock is unavailable (e.g. Git Bash):
    # block while any other live process still holds FD 1000 open on $lock.
    local waited=0 fd p target held
    while [ "$waited" -lt 40 ]; do
      held=0
      for fd in /proc/[0-9]*/fd/1000; do
        [ -L "$fd" ] || continue
        p="\${fd#/proc/}"
        p="\${p%%/*}"
        [ "$p" = "$$" ] && continue
        target=$(readlink "$fd" 2>/dev/null || true)
        if [ "$target" = "$lock" ]; then
          held=1
          break
        fi
      done
      [ "$held" -eq 0 ] && break
      sleep 0.2
      waited=$((waited + 1))
    done
    exec 1000>"$lock"
  fi
}
procd_open_service() {
  : > "$PROCD_STAGED_FILE"
  printf 'OPEN_SERVICE:%s:%s\\n' "$1" "$2" >> "${SHELL.toShellPath(procdLog)}"
}
procd_close_service() {
  local method="\${1:-set}"
  service_triggers
  printf 'CLOSE_SERVICE:%s\\n' "$method" >> "${SHELL.toShellPath(procdLog)}"
  if [ "$method" = "set" ]; then
    cp "$PROCD_STAGED_FILE" "$PROCD_INSTANCES_FILE"
  elif [ "$method" = "add" ]; then
    if [ -s "$PROCD_STAGED_FILE" ]; then
      cat "$PROCD_STAGED_FILE" >> "$PROCD_INSTANCES_FILE"
    fi
  fi
}
rc_procd() {
  local method="set"
  [ -n "$2" ] && method="add"
  procd_open_service "phantun" "/etc/init.d/phantun"
  "$@"
  procd_close_service "$method"
}
procd_open_instance() {
  printf '%s\\n' "$1" >> "$PROCD_STAGED_FILE"
  printf 'OPEN:%s\\n' "$1" >> "${SHELL.toShellPath(procdLog)}"
}
procd_set_param() { printf 'SET:%s\\n' "$*" >> "${SHELL.toShellPath(procdLog)}"; }
procd_append_param() { printf 'APPEND:%s\\n' "$*" >> "${SHELL.toShellPath(procdLog)}"; }
procd_close_instance() { printf 'CLOSE\\n' >> "${SHELL.toShellPath(procdLog)}"; }
procd_add_reload_trigger() { printf 'TRIGGER:%s\\n' "$*" >> "${SHELL.toShellPath(procdLog)}"; }
stop() { procd_lock; stop_service "$@"; : > "$PROCD_INSTANCES_FILE"; }
start() { procd_lock; rc_procd start_service "$@"; }
`;

  const stubFile = path.join(dir, "rc_stub.sh");
  writeExec(stubFile, stub);

  return {
    binDir,
    sysNetDir,
    runDir,
    nftablesDir,
    procdLockFile,
    procdInstancesFile,
    mockFw,
    fwLog,
    procdLog,
    loggerLog,
    stubFile,
    exec(actionShell, extraEnv = {}) {
      const shBin = SHELL.toShellPath(binDir);
      const env = {
        PROCD_LOCK_FILE: SHELL.toShellPath(procdLockFile),
        PROCD_INSTANCES_FILE: SHELL.toShellPath(procdInstancesFile),
        PROCD_STAGED_FILE: SHELL.toShellPath(procdStagedFile),
        MOCK_UBUS_REGISTERED: ubusRegistered ? "1" : "0",
        MOCK_UBUS_EXIT: String(ubusExitCode),
        PHANTUN_FIREWALL_HELPER: SHELL.toShellPath(mockFw),
        PHANTUN_SYS_NET_DIR: SHELL.toShellPath(sysNetDir),
        PHANTUN_RUN_DIR: SHELL.toShellPath(runDir),
        PHANTUN_NFTABLES_D: SHELL.toShellPath(nftablesDir),
        PHANTUN_IPT_WAIT_TRIES: "2",
        PHANTUN_RELOAD_WAIT_TRIES: "2",
        ...extraEnv,
      };
      return runSh(
        `PATH="${shBin}:$PATH"; . "${SHELL.toShellPath(stubFile)}"; . "${SHELL.toShellPath(INIT_SCRIPT)}"; ${actionShell}`,
        env
      );
    },
  };
}

describe("init.d/phantun lifecycle & validation", () => {
  it("exits immediately and flushes firewall when no instances are enabled", () => {
    const dir = makeTempDir("phantun-init-empty-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: true,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "0",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });
      const t0 = Date.now();
      const res = h.exec("start_service");
      const elapsedMs = Date.now() - t0;
      assert.equal(res.status, 0, res.stderr);
      assert.ok(elapsedMs < 3000, `Expected fast exit, took ${elapsedMs}ms`);
      assert.equal(fs.readFileSync(h.fwLog, "utf8").trim(), "flush");
      assert.equal(fs.readFileSync(h.procdLog, "utf8").trim(), "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects bare 'phan-', duplicate tun_name, invalid ports/IPs, and ignores invalid threads while starting valid instances", () => {
    const dir = makeTempDir("phantun-init-val-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: true,
        instances: [
          {
            name: "good_srv",
            type: "server",
            enabled: "1",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
            threads: "00", // invalid -> ignored, instance still starts
          },
          {
            name: "bare_tun",
            type: "server",
            enabled: "1",
            local_port: "4569",
            remote_addr: "127.0.0.1:4570",
            tun_name: "phan-",
            tun_local: "192.168.202.1",
            tun_peer: "192.168.202.2",
          },
          {
            name: "dup_tun",
            type: "client",
            enabled: "1",
            local_port: "4571",
            remote_addr: "203.0.113.1:4567",
            tun_name: "phan-srv0", // duplicate of good_srv
            tun_local: "192.168.203.1",
            tun_peer: "192.168.203.2",
          },
          {
            name: "bad_port",
            type: "server",
            enabled: "1",
            local_port: "0.0.0.0:4572", // server only accepts plain port
            remote_addr: "127.0.0.1:4573",
            tun_name: "phan-srv2",
            tun_local: "192.168.204.1",
            tun_peer: "192.168.204.2",
          },
          {
            name: "good_cli",
            type: "client",
            enabled: "1",
            local_port: "0.0.0.0:4568",
            remote_addr: "203.0.113.1:4567",
            tun_name: "phan-cli0",
            tun_local: "192.168.205.1",
            tun_peer: "192.168.205.2",
            threads: "2",
          },
        ],
      });

      const res = h.exec("start_service");
      assert.equal(res.status, 0, res.stderr);
      const procd = fs.readFileSync(h.procdLog, "utf8");
      const logs = fs.readFileSync(h.loggerLog, "utf8");

      assert.match(procd, /OPEN:phantun_server_good_srv/);
      assert.match(procd, /OPEN:phantun_client_good_cli/);
      assert.doesNotMatch(procd, /bare_tun/);
      assert.doesNotMatch(procd, /dup_tun/);
      assert.doesNotMatch(procd, /bad_port/);
      assert.match(procd, /APPEND:command --threads 2/);
      assert.doesNotMatch(procd, /--threads 00/);

      assert.match(logs, /bare_tun.*must start with 'phan-' and have a suffix/);
      assert.match(logs, /dup_tun.*duplicate tun_name 'phan-srv0'/);
      assert.match(logs, /bad_port.*invalid local_port/);
      assert.match(logs, /good_srv.*invalid threads '00'/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does NOT flush firewall in the middle of fw4 reload_service or restart (no double firewall restart)", () => {
    const dir = makeTempDir("phantun-init-reload-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: true,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "1",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });
      let res = h.exec("reload_service");
      assert.equal(res.status, 0, res.stderr);
      let fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["insert"]);

      // Manual restart() must reuse reload_service()
      fs.writeFileSync(h.fwLog, "");
      res = h.exec("restart");
      assert.equal(res.status, 0, res.stderr);
      fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["insert"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flushes firewall exactly once during fw4 reload_service when all instances are disabled", () => {
    const dir = makeTempDir("phantun-init-reload-disabled-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: true,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "0",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });
      const res = h.exec("reload_service");
      assert.equal(res.status, 0, res.stderr);
      const fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["flush"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flushes then re-inserts firewall rules during legacy iptables reload_service", () => {
    const dir = makeTempDir("phantun-init-ipt-reload-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: false,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "1",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });
      // Legacy iptables reload_service must NOT set PHANTUN_KEEP_FW=1:
      // stop flushes first, then start spawns background waiter which applies insert.
      const res = h.exec("reload_service; sleep 3");
      assert.equal(res.status, 0, res.stderr);
      const fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["flush", "insert"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes inherited procd_lock FD 1000 in legacy iptables background waiter so subsequent stop does not block", () => {
    const dir = makeTempDir("phantun-init-procd-lock-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: false,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "1",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });

      // Process 1: `start` acquires procd_lock (FD 1000) and spawns a 5s background waiter.
      const startRes = h.exec("start", { PHANTUN_IPT_WAIT_TRIES: "5" });
      assert.equal(startRes.status, 0, startRes.stderr);

      const pidFile = path.join(h.runDir, "phantun-fw-wait.pid");
      assert.equal(fs.existsSync(pidFile), true, "Expected background waiter PID file");

      // Process 2: immediately run `stop`, which acquires procd_lock (FD 1000) BEFORE
      // calling stop_service/_cancel_fw_wait. If FD 1000 leaked to the background waiter,
      // `stop` would block for ~5s and the waiter would write back `insert`.
      const t0 = Date.now();
      const stopRes = h.exec("stop");
      const stopMs = Date.now() - t0;
      assert.equal(stopRes.status, 0, stopRes.stderr);
      assert.ok(stopMs < 2500, `stop blocked on procd_lock FD 1000 (took ${stopMs}ms)`);

      const fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["flush"]);
      assert.equal(fs.existsSync(pidFile), false);
      assert.equal(fs.existsSync(path.join(h.runDir, "phantun-fw-wait.token")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels legacy iptables background waiter on stop_service so it never writes back insert", () => {
    const dir = makeTempDir("phantun-init-ipt-cancel-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: false,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "1",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });

      // Start background waiter (sysfs has no phan-srv0 so it sleeps), immediately stop,
      // then wait past IPT_WAIT_TRIES (2s) to verify no stale 'insert' write-back occurs.
      const res = h.exec("start_service; stop_service; sleep 3");
      assert.equal(res.status, 0, res.stderr);
      const fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["flush"]);
      assert.equal(fs.existsSync(path.join(h.runDir, "phantun-fw-wait.pid")), false);
      assert.equal(fs.existsSync(path.join(h.runDir, "phantun-fw-wait.token")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs a warning when legacy iptables background waiter times out and still invokes insert", () => {
    const dir = makeTempDir("phantun-init-ipt-timeout-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: false,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "1",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });

      const res = h.exec("start_service; sleep 3");
      assert.equal(res.status, 0, res.stderr);
      const fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["insert"]);
      assert.match(fs.readFileSync(h.loggerLog, "utf8"), /Timed out waiting for all TUN interfaces/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers a trigger-only procd entry using 'add', returns non-zero on ubus failure, and never clears running instances", () => {
    const dir1 = makeTempDir("phantun-init-reg-new-");
    const dir2 = makeTempDir("phantun-init-reg-dup-");
    const dir3 = makeTempDir("phantun-init-reg-err-");
    try {
      // 1. Unregistered in ubus -> uses procd_close_service "add" and preserves any running instances
      const h1 = buildInitTestHarness(dir1, {
        fw4: true,
        ubusRegistered: false,
        runningInstances: ["phantun_server_existing"],
      });
      const r1 = h1.exec("register_trigger");
      assert.equal(r1.status, 0, r1.stderr);
      const procd1 = fs.readFileSync(h1.procdLog, "utf8");
      assert.match(procd1, /OPEN_SERVICE:phantun:\/etc\/init\.d\/phantun/);
      assert.match(procd1, /TRIGGER:phantun/);
      assert.match(procd1, /CLOSE_SERVICE:add/);
      assert.doesNotMatch(procd1, /CLOSE_SERVICE:set/);
      assert.doesNotMatch(procd1, /OPEN:phantun_/);
      assert.equal(fs.readFileSync(h1.fwLog, "utf8").trim(), "");
      assert.equal(fs.readFileSync(h1.procdInstancesFile, "utf8").trim(), "phantun_server_existing");

      // 2. Already registered in ubus -> no-op
      const h2 = buildInitTestHarness(dir2, {
        fw4: true,
        ubusRegistered: true,
        runningInstances: ["phantun_server_srv0"],
      });
      const r2 = h2.exec("register_trigger");
      assert.equal(r2.status, 0, r2.stderr);
      assert.equal(fs.readFileSync(h2.procdLog, "utf8").trim(), "");
      assert.equal(fs.readFileSync(h2.procdInstancesFile, "utf8").trim(), "phantun_server_srv0");

      // 3. Transient ubus failure (non-zero exit) -> return 1 and never touch procd or running instances
      const h3 = buildInitTestHarness(dir3, {
        fw4: true,
        ubusRegistered: false,
        ubusExitCode: 7,
        runningInstances: ["phantun_server_live"],
      });
      const r3 = h3.exec("register_trigger");
      assert.notEqual(r3.status, 0, "register_trigger must fail when ubus call service list fails");
      assert.equal(fs.readFileSync(h3.procdLog, "utf8").trim(), "");
      assert.equal(fs.readFileSync(h3.procdInstancesFile, "utf8").trim(), "phantun_server_live");
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
      fs.rmSync(dir3, { recursive: true, force: true });
    }
  });

  it("serializes stop_service with independent flock (FD 9) and exports PHANTUN_FW_LOCKED=1 to firewall.sh", () => {
    const dir = makeTempDir("phantun-init-fwlock-");
    try {
      const h = buildInitTestHarness(dir, { fw4: true });
      const flockLog = path.join(dir, "flock.log");
      const lockStateLog = path.join(dir, "lock_state.log");
      fs.writeFileSync(flockLog, "");
      fs.writeFileSync(lockStateLog, "");

      writeExec(
        path.join(h.binDir, "flock"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "${SHELL.toShellPath(flockLog)}"
exit 0
`
      );
      writeExec(
        h.mockFw,
        `#!/bin/sh
printf '%s:locked=%s\\n' "$1" "\${PHANTUN_FW_LOCKED:-0}" >> "${SHELL.toShellPath(lockStateLog)}"
`
      );

      const res = h.exec("stop_service");
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(flockLog, "utf8").trim(), "9");
      assert.equal(fs.readFileSync(lockStateLog, "utf8").trim(), "flush:locked=1");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("acquires flock 9 in both parent and waiter when TUN is pre-ready, clears external PHANTUN_FW_LOCKED=1, and leaves no stale PID file", () => {
    const dir1 = makeTempDir("phantun-init-ready-clean-");
    const dir2 = makeTempDir("phantun-init-ready-env-");
    try {
      const inst = [
        {
          name: "srv0",
          type: "server",
          enabled: "1",
          local_port: "4567",
          remote_addr: "127.0.0.1:4568",
          tun_name: "phan-srv0",
          tun_local: "192.168.201.1",
          tun_peer: "192.168.201.2",
        },
      ];

      // 1. Clean environment (NO PHANTUN_FW_LOCKED preset):
      //    parent acquires flock 9 for _cancel_fw_wait and _spawn_legacy_fw_waiter,
      //    and background waiter acquires flock 9 for _apply_legacy_fw.
      const h1 = buildInitTestHarness(dir1, { fw4: false, instances: inst });
      fs.mkdirSync(path.join(h1.sysNetDir, "phan-srv0"), { recursive: true });
      const flockLog1 = path.join(dir1, "flock.log");
      const lockStateLog1 = path.join(dir1, "lock_state.log");
      fs.writeFileSync(flockLog1, "");
      fs.writeFileSync(lockStateLog1, "");
      writeExec(
        path.join(h1.binDir, "flock"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "${SHELL.toShellPath(flockLog1)}"
exit 0
`
      );
      writeExec(
        h1.mockFw,
        `#!/bin/sh
printf '%s\\n' "$1" >> "${SHELL.toShellPath(h1.fwLog)}"
printf '%s:locked=%s\\n' "$1" "\${PHANTUN_FW_LOCKED:-0}" >> "${SHELL.toShellPath(lockStateLog1)}"
`
      );

      const res1 = h1.exec("start_service; sleep 1");
      assert.equal(res1.status, 0, res1.stderr);
      assert.deepEqual(fs.readFileSync(h1.fwLog, "utf8").trim().split("\n").filter(Boolean), ["insert"]);
      const flockCalls1 = fs.readFileSync(flockLog1, "utf8").trim().split("\n").filter(Boolean);
      // Expect 3 flock 9 acquisitions: _cancel_fw_wait (parent) + _spawn_legacy_fw_waiter (parent) + _apply_legacy_fw (waiter)
      assert.deepEqual(flockCalls1, ["9", "9", "9"]);
      assert.equal(fs.readFileSync(lockStateLog1, "utf8").trim(), "insert:locked=1");
      assert.equal(fs.existsSync(path.join(h1.runDir, "phantun-fw-wait.pid")), false);
      assert.equal(fs.existsSync(path.join(h1.runDir, "phantun-fw-wait.token")), false);
      assert.doesNotMatch(fs.readFileSync(h1.loggerLog, "utf8"), /Timed out/);

      // 2. External environment with PHANTUN_FW_LOCKED=1:
      //    background waiter must unset PHANTUN_FW_LOCKED and still acquire flock 9.
      const h2 = buildInitTestHarness(dir2, { fw4: false, instances: inst });
      fs.mkdirSync(path.join(h2.sysNetDir, "phan-srv0"), { recursive: true });
      const flockLog2 = path.join(dir2, "flock.log");
      const lockStateLog2 = path.join(dir2, "lock_state.log");
      fs.writeFileSync(flockLog2, "");
      fs.writeFileSync(lockStateLog2, "");
      writeExec(
        path.join(h2.binDir, "flock"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "${SHELL.toShellPath(flockLog2)}"
exit 0
`
      );
      writeExec(
        h2.mockFw,
        `#!/bin/sh
printf '%s\\n' "$1" >> "${SHELL.toShellPath(h2.fwLog)}"
printf '%s:locked=%s\\n' "$1" "\${PHANTUN_FW_LOCKED:-0}" >> "${SHELL.toShellPath(lockStateLog2)}"
`
      );

      const res2 = h2.exec("start_service; sleep 1", { PHANTUN_FW_LOCKED: "1" });
      assert.equal(res2.status, 0, res2.stderr);
      assert.deepEqual(fs.readFileSync(h2.fwLog, "utf8").trim().split("\n").filter(Boolean), ["insert"]);
      assert.equal(fs.readFileSync(flockLog2, "utf8").trim(), "9");
      assert.equal(fs.readFileSync(lockStateLog2, "utf8").trim(), "insert:locked=1");
      assert.equal(fs.existsSync(path.join(h2.runDir, "phantun-fw-wait.pid")), false);
      assert.equal(fs.existsSync(path.join(h2.runDir, "phantun-fw-wait.token")), false);
      assert.doesNotMatch(fs.readFileSync(h2.loggerLog, "utf8"), /Timed out/);
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  it("restores SIGTERM before start in reload_service so background waiter does not inherit SIG_IGN", () => {
    const dir = makeTempDir("phantun-init-sigterm-");
    try {
      const h = buildInitTestHarness(dir, {
        fw4: false,
        instances: [
          {
            name: "srv0",
            type: "server",
            enabled: "1",
            local_port: "4567",
            remote_addr: "127.0.0.1:4568",
            tun_name: "phan-srv0",
            tun_local: "192.168.201.1",
            tun_peer: "192.168.201.2",
          },
        ],
      });

      // Run reload_service with a 10s waiter (phan-srv0 absent in sysfs), then immediately
      // send SIGTERM to the spawned waiter PID and confirm it exits promptly (did NOT inherit SIG_IGN).
      const res = h.exec(
        `reload_service
pid=$(cat "${SHELL.toShellPath(path.join(h.runDir, "phantun-fw-wait.pid"))}")
[ -n "$pid" ] || { echo "NO_PID"; exit 11; }
kill -0 "$pid" 2>/dev/null || { echo "ALREADY_DEAD"; exit 12; }
kill -TERM "$pid" 2>/dev/null || true
tries=0
while kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 20 ]; do
  sleep 0.1
  tries=$((tries + 1))
done
if kill -0 "$pid" 2>/dev/null; then
  kill -KILL "$pid" 2>/dev/null || true
  echo "IGNORED_SIGTERM"
  exit 13
fi
echo "TERMINATED_BY_SIGTERM"
`,
        { PHANTUN_IPT_WAIT_TRIES: "10" }
      );

      assert.equal(res.status, 0, `stdout=${res.stdout} stderr=${res.stderr}`);
      assert.match(res.stdout, /TERMINATED_BY_SIGTERM/);
      const fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["flush"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
