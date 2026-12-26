"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { REPO_ROOT, SHELL, runSh, makeTempDir, writeExec } = require("./helpers/shell-env");

const INIT_SCRIPT = path.join(REPO_ROOT, "phantun", "files", "etc", "init.d", "phantun");

function buildInitTestHarness(dir, { fw4 = true, instances = [] } = {}) {
  const binDir = path.join(dir, "bin");
  const sysNetDir = path.join(dir, "sysnet");
  const runDir = path.join(dir, "run");
  const nftablesDir = path.join(dir, fw4 ? "nftables.d" : "no-nftables-d");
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
procd_open_instance() { printf 'OPEN:%s\\n' "$1" >> "${SHELL.toShellPath(procdLog)}"; }
procd_set_param() { printf 'SET:%s\\n' "$*" >> "${SHELL.toShellPath(procdLog)}"; }
procd_append_param() { printf 'APPEND:%s\\n' "$*" >> "${SHELL.toShellPath(procdLog)}"; }
procd_close_instance() { printf 'CLOSE\\n' >> "${SHELL.toShellPath(procdLog)}"; }
procd_add_reload_trigger() { :; }
stop() { stop_service; }
start() { start_service; }
`;

  const stubFile = path.join(dir, "rc_stub.sh");
  writeExec(stubFile, stub);

  return {
    binDir,
    sysNetDir,
    runDir,
    nftablesDir,
    mockFw,
    fwLog,
    procdLog,
    loggerLog,
    stubFile,
    exec(actionShell) {
      const shBin = SHELL.toShellPath(binDir);
      const env = {
        PHANTUN_FIREWALL_HELPER: SHELL.toShellPath(mockFw),
        PHANTUN_SYS_NET_DIR: SHELL.toShellPath(sysNetDir),
        PHANTUN_RUN_DIR: SHELL.toShellPath(runDir),
        PHANTUN_NFTABLES_D: SHELL.toShellPath(nftablesDir),
        PHANTUN_IPT_WAIT_TRIES: "2",
        PHANTUN_RELOAD_WAIT_TRIES: "2",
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

  it("does NOT flush firewall in the middle of fw4 reload_service (no double firewall restart)", () => {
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
      const res = h.exec("reload_service");
      assert.equal(res.status, 0, res.stderr);
      const fwCalls = fs.readFileSync(h.fwLog, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(fwCalls, ["insert"]);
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
});
