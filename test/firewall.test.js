"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { REPO_ROOT, SHELL, runSh, makeTempDir, writeExec } = require("./helpers/shell-env");

const FIREWALL_SH = path.join(REPO_ROOT, "phantun", "files", "etc", "phantun", "firewall.sh");

function createFw4Env(opts = {}) {
  const {
    fwRestartExitCode = 0,
    fwRestartMode = "normal", // "normal" | "missing_chain" | "stale_chain"
    initialUciLines = null,
    initialNftLive = "",
    mockFlock = false,
  } = opts;

  const dir = makeTempDir("phantun-fw4-");
  const binDir = path.join(dir, "bin");
  const nftablesDir = path.join(dir, "nftables.d");
  const sysNetDir = path.join(dir, "sysnet");
  const runDir = path.join(dir, "run");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(nftablesDir, { recursive: true });
  fs.mkdirSync(sysNetDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });

  const uciState = path.join(dir, "uci_state");
  const nftLive = path.join(dir, "nft_live");
  const restartCount = path.join(dir, "restart_count");
  const commitCount = path.join(dir, "commit_count");
  const loggerLog = path.join(dir, "logger.log");
  const flockLog = path.join(dir, "flock.log");
  const fwInit = path.join(dir, "firewall_init.sh");

  const defaultUciLines = [
    "firewall.@zone[0]=zone",
    "firewall.@zone[0].name='lan'",
    "firewall.@zone[2]=zone",
    "firewall.@zone[2].name='phantun'",
    "firewall.@zone[9]=zone",
    "firewall.@zone[9].name='phantun'",
    "firewall.@zone[11]=zone",
    "firewall.@zone[11].name='phantun-other'",
  ];
  fs.writeFileSync(uciState, (initialUciLines || defaultUciLines).join("\n") + "\n");
  fs.writeFileSync(nftLive, initialNftLive);
  fs.writeFileSync(restartCount, "0\n");
  fs.writeFileSync(commitCount, "0\n");
  fs.writeFileSync(loggerLog, "");
  fs.writeFileSync(flockLog, "");

  writeExec(
    path.join(binDir, "logger"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_LOGGER_LOG"
`
  );
  if (mockFlock) {
    writeExec(
      path.join(binDir, "flock"),
      `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_FLOCK_LOG"
exit 0
`
    );
  }
  writeExec(
    path.join(binDir, "nft"),
    `#!/bin/sh
if [ "$1" = "list" ] && [ "$2" = "table" ]; then
  cat "$MOCK_NFT_LIVE"
fi
`
  );
  writeExec(
    path.join(binDir, "uci"),
    `#!/bin/sh
if [ "$1" = "-q" ]; then shift; fi
cmd="$1"; shift
case "$cmd" in
  show)
    cat "$MOCK_UCI_STATE"
    ;;
  get)
    key="$1"
    # Match real OpenWrt uci get: space-join multi-value list entries
    val=$(awk -F= -v k="$key" '
      $1 == k {
        v = $2
        gsub(/^\\x27|\\x27$/, "", v)
        out = (out == "" ? v : out " " v)
      }
      END { if (out != "") print out }
    ' "$MOCK_UCI_STATE")
    if [ -n "$val" ]; then echo "$val"; exit 0; else exit 1; fi
    ;;
  set)
    key="\${1%%=*}"
    val="\${1#*=}"
    ekey=$(printf '%s' "$key" | sed 's/[.[\\*^$]/\\\\&/g')
    grep -v "^\${ekey}=" "$MOCK_UCI_STATE" > "$MOCK_UCI_STATE.tmp" || true
    printf "%s='%s'\\n" "$key" "$val" >> "$MOCK_UCI_STATE.tmp"
    mv "$MOCK_UCI_STATE.tmp" "$MOCK_UCI_STATE"
    ;;
  add_list)
    key="\${1%%=*}"
    val="\${1#*=}"
    printf "%s='%s'\\n" "$key" "$val" >> "$MOCK_UCI_STATE"
    ;;
  delete)
    key="$1"
    ekey=$(printf '%s' "$key" | sed 's/[.[\\*^$]/\\\\&/g')
    grep -v "^\${ekey}[.=]" "$MOCK_UCI_STATE" > "$MOCK_UCI_STATE.tmp" || true
    mv "$MOCK_UCI_STATE.tmp" "$MOCK_UCI_STATE"
    ;;
  commit)
    c=$(cat "$MOCK_COMMIT_COUNT")
    echo $((c + 1)) > "$MOCK_COMMIT_COUNT"
    ;;
esac
`
  );
  writeExec(
    fwInit,
    `#!/bin/sh
if (echo leak >&9) 2>/dev/null; then
  echo "FD 9 LEAKED TO FIREWALL INIT" >&2
  exit 98
fi
c=$(cat "$MOCK_RESTART_COUNT")
echo $((c + 1)) > "$MOCK_RESTART_COUNT"
if [ "$MOCK_FW_RESTART_EXIT" != "0" ]; then
  exit "$MOCK_FW_RESTART_EXIT"
fi
case "$MOCK_FW_RESTART_MODE" in
  missing_chain)
    printf 'table inet fw4 {\\n}\\n' > "$MOCK_NFT_LIVE"
    ;;
  stale_chain)
    printf 'table inet fw4 {\\n  chain input_phantun {\\n  }\\n}\\n' > "$MOCK_NFT_LIVE"
    ;;
  *)
    if grep -q "^firewall\\.phantun=" "$MOCK_UCI_STATE"; then
      printf 'table inet fw4 {\\n  chain input_phantun {\\n  }\\n}\\n' > "$MOCK_NFT_LIVE"
    else
      printf 'table inet fw4 {\\n}\\n' > "$MOCK_NFT_LIVE"
    fi
    ;;
esac
`
  );

  return {
    dir,
    uciState,
    nftLive,
    restartCount,
    commitCount,
    loggerLog,
    flockLog,
    run(action) {
      const shBin = SHELL.toShellPath(binDir);
      const shScript = SHELL.toShellPath(FIREWALL_SH);
      const argPart = action === "" ? "" : ` ${action}`;
      return runSh(`PATH="${shBin}:$PATH" "${shScript}"${argPart}`, {
        MOCK_UCI_STATE: SHELL.toShellPath(uciState),
        MOCK_NFT_LIVE: SHELL.toShellPath(nftLive),
        MOCK_RESTART_COUNT: SHELL.toShellPath(restartCount),
        MOCK_COMMIT_COUNT: SHELL.toShellPath(commitCount),
        MOCK_LOGGER_LOG: SHELL.toShellPath(loggerLog),
        MOCK_FLOCK_LOG: SHELL.toShellPath(flockLog),
        MOCK_FW_RESTART_EXIT: String(fwRestartExitCode),
        MOCK_FW_RESTART_MODE: fwRestartMode,
        PHANTUN_FW_INIT: SHELL.toShellPath(fwInit),
        PHANTUN_NFTABLES_D: SHELL.toShellPath(nftablesDir),
        PHANTUN_SYS_NET_DIR: SHELL.toShellPath(sysNetDir),
        PHANTUN_RUN_DIR: SHELL.toShellPath(runDir),
      });
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("firewall.sh fw4 path", () => {
  it("cleans legacy anonymous @zone[N] (including >7), creates named firewall.phantun with list device 'phan-*', is idempotent, and flushes cleanly", () => {
    const env = createFw4Env();
    try {
      // 1. Insert
      let res = env.run("insert");
      assert.equal(res.status, 0, res.stderr);
      const uciAfterInsert = fs.readFileSync(env.uciState, "utf8");
      assert.match(uciAfterInsert, /^firewall\.phantun='zone'$/m);
      assert.match(uciAfterInsert, /^firewall\.phantun\.device='phan-\*'$/m);
      assert.doesNotMatch(uciAfterInsert, /firewall\.@zone\[2\]/);
      assert.doesNotMatch(uciAfterInsert, /firewall\.@zone\[9\]/);
      assert.match(uciAfterInsert, /firewall\.@zone\[11\]\.name='phantun-other'/);
      assert.equal(fs.readFileSync(env.restartCount, "utf8").trim(), "1");
      assert.equal(fs.readFileSync(env.commitCount, "utf8").trim(), "1");

      // 2. Idempotent second insert (0 extra restarts, 0 extra commits)
      res = env.run("insert");
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(env.restartCount, "utf8").trim(), "1");
      assert.equal(fs.readFileSync(env.commitCount, "utf8").trim(), "1");

      // 3. Flush
      res = env.run("flush");
      assert.equal(res.status, 0, res.stderr);
      assert.doesNotMatch(fs.readFileSync(env.uciState, "utf8"), /^firewall\.phantun/m);
      assert.equal(fs.readFileSync(env.restartCount, "utf8").trim(), "2");

      // 4. Idempotent second flush
      res = env.run("flush");
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(env.restartCount, "utf8").trim(), "2");
    } finally {
      env.cleanup();
    }
  });
  it("detects multi-value list device mismatch via space-joined uci get and resets device list cleanly", () => {
    const env = createFw4Env({
      mockFlock: true,
      initialUciLines: [
        "firewall.phantun='zone'",
        "firewall.phantun.name='phantun'",
        "firewall.phantun.input='ACCEPT'",
        "firewall.phantun.output='ACCEPT'",
        "firewall.phantun.forward='ACCEPT'",
        "firewall.phantun.device='eth0'",
        "firewall.phantun.device='phan-*'",
      ],
      initialNftLive: "table inet fw4 {\n  chain input_phantun {\n  }\n}\n",
    });
    try {
      const res = env.run("insert");
      assert.equal(res.status, 0, res.stderr);
      // Must NOT skip because space-joined device is "eth0 phan-*" != "phan-*"
      assert.equal(fs.readFileSync(env.commitCount, "utf8").trim(), "1");
      assert.equal(fs.readFileSync(env.restartCount, "utf8").trim(), "1");
      const uciAfter = fs.readFileSync(env.uciState, "utf8");
      assert.doesNotMatch(uciAfter, /firewall\.phantun\.device='eth0'/);
      assert.match(uciAfter, /^firewall\.phantun\.device='phan-\*'$/m);
      // Verify independent flock (FD 9) was acquired
      assert.equal(fs.readFileSync(env.flockLog, "utf8").trim(), "9");
    } finally {
      env.cleanup();
    }
  });

  it("returns 1 and logs error when firewall restart fails or live nft ruleset is missing/stale", () => {
    // 1. /etc/init.d/firewall restart returns non-zero
    const envFail = createFw4Env({ fwRestartExitCode: 2 });
    try {
      const res = envFail.run("insert");
      assert.equal(res.status, 1);
      assert.match(fs.readFileSync(envFail.loggerLog, "utf8"), /firewall restart FAILED/);
    } finally {
      envFail.cleanup();
    }

    // 2. firewall restart returns 0, but live nft table is missing chain input_phantun on insert
    const envMissing = createFw4Env({ fwRestartMode: "missing_chain" });
    try {
      const res = envMissing.run("insert");
      assert.equal(res.status, 1);
      assert.match(fs.readFileSync(envMissing.loggerLog, "utf8"), /not found in live nft ruleset/);
    } finally {
      envMissing.cleanup();
    }

    // 3. firewall restart returns 0, but live nft table still contains chain input_phantun after flush
    const envStale = createFw4Env({
      fwRestartMode: "stale_chain",
      initialUciLines: ["firewall.phantun='zone'", "firewall.phantun.name='phantun'"],
      initialNftLive: "table inet fw4 {\n  chain input_phantun {\n  }\n}\n",
    });
    try {
      const res = envStale.run("flush");
      assert.equal(res.status, 1);
      assert.match(fs.readFileSync(envStale.loggerLog, "utf8"), /still present in live nft ruleset/);
    } finally {
      envStale.cleanup();
    }
  });

  it("exits with status 1 on invalid or missing CLI arguments", () => {
    const env = createFw4Env();
    try {
      const resInvalid = env.run("bogus");
      assert.equal(resInvalid.status, 1);
      assert.match(resInvalid.stdout + resInvalid.stderr, /Usage:/);

      const resEmpty = env.run("");
      assert.equal(resEmpty.status, 1);
      assert.match(resEmpty.stdout + resEmpty.stderr, /Usage:/);
    } finally {
      env.cleanup();
    }
  });
});

describe("firewall.sh legacy iptables path", () => {
  it("uses -w lock flag, inserts FORWARD/INPUT/OUTPUT rules, and flushes ONLY exact '--comment phantun' rules on phan-* interfaces", () => {
    const dir = makeTempDir("phantun-ipt-");
    try {
      const binDir = path.join(dir, "bin");
      const sysNetDir = path.join(dir, "sysnet");
      const nonExistentNftDir = path.join(dir, "no-nftables-d");
      const runDir = path.join(dir, "run");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(path.join(sysNetDir, "phan-srv0"), { recursive: true });
      fs.mkdirSync(path.join(sysNetDir, "phan-"), { recursive: true });
      fs.mkdirSync(path.join(sysNetDir, "eth0"), { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });

      const iptLog = path.join(dir, "ipt.log");
      const iptState = path.join(dir, "ipt.rules");
      fs.writeFileSync(iptLog, "");
      // Pre-seed tricky custom rules that MUST NOT be deleted on flush
      fs.writeFileSync(
        iptState,
        [
          '-A FORWARD -i eth0 -m comment --comment "my phantun rule" -j ACCEPT',
          '-A FORWARD -i eth0 -m comment --comment "phantun" -j ACCEPT',
          '-A FORWARD -i phan- -m comment --comment "phantun" -j ACCEPT',
          '-A FORWARD -i phan-srv0 -m comment --comment "phantun-custom" -j ACCEPT',
          '-A FORWARD -i phan-srv0 -o eth0 -m comment --comment "phantun" -j ACCEPT',
          '-A INPUT -i phan-srv0 -m comment --comment "unclosed quote',
          '-A OUTPUT -o phan-srv0 -m comment --comment "phantun" -j ACCEPT',
        ].join("\n") + "\n"
      );

      writeExec(path.join(binDir, "logger"), "#!/bin/sh\nexit 0\n");
      writeExec(
        path.join(binDir, "iptables"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_IPT_LOG"
# Verify -w is always passed
if [ "$1" != "-w" ]; then
  echo "MISSING -w FLAG: $*" >&2
  exit 99
fi
shift
op="$1"; chain="$2"; shift 2
case "$op" in
  -S)
    grep "^-A \${chain} " "$MOCK_IPT_STATE" || true
    ;;
  -C)
    rule="-A \${chain} $*"
    grep -Fxq "$rule" "$MOCK_IPT_STATE"
    ;;
  -I)
    rule="-A \${chain} $*"
    printf '%s\\n' "$rule" >> "$MOCK_IPT_STATE"
    ;;
  -D)
    # Remove matching rule (with or without quotes around phantun)
    dir="$1"; iface="$2"
    awk -v c="$chain" -v d="$dir" -v ifc="$iface" '
      $0 == ("-A " c " " d " " ifc " -m comment --comment phantun -j ACCEPT") ||
      $0 == ("-A " c " " d " " ifc " -m comment --comment \\"phantun\\" -j ACCEPT") { next }
      { print }
    ' "$MOCK_IPT_STATE" > "$MOCK_IPT_STATE.tmp"
    mv "$MOCK_IPT_STATE.tmp" "$MOCK_IPT_STATE"
    ;;
esac
`
      );

      const shBin = SHELL.toShellPath(binDir);
      const shScript = SHELL.toShellPath(FIREWALL_SH);
      const env = {
        MOCK_IPT_LOG: SHELL.toShellPath(iptLog),
        MOCK_IPT_STATE: SHELL.toShellPath(iptState),
        PHANTUN_NFTABLES_D: SHELL.toShellPath(nonExistentNftDir),
        PHANTUN_SYS_NET_DIR: SHELL.toShellPath(sysNetDir),
        PHANTUN_RUN_DIR: SHELL.toShellPath(runDir),
      };

      // Insert
      let res = runSh(`PATH="${shBin}:$PATH" "${shScript}" insert`, env);
      assert.equal(res.status, 0, res.stderr);
      const rulesAfterInsert = fs.readFileSync(iptState, "utf8");
      assert.match(rulesAfterInsert, /^-A FORWARD -i phan-srv0 -m comment --comment phantun -j ACCEPT$/m);
      assert.match(rulesAfterInsert, /^-A FORWARD -o phan-srv0 -m comment --comment phantun -j ACCEPT$/m);
      assert.match(rulesAfterInsert, /^-A INPUT -i phan-srv0 -m comment --comment phantun -j ACCEPT$/m);
      assert.match(rulesAfterInsert, /^-A OUTPUT -o phan-srv0 -m comment --comment phantun -j ACCEPT$/m);
      assert.doesNotMatch(rulesAfterInsert, /eth0 -m comment --comment phantun -j ACCEPT/);
      // Bare 'phan-' directory in sysfs MUST NOT receive inserted rules
      assert.doesNotMatch(rulesAfterInsert, /-i phan- -m comment --comment phantun -j ACCEPT/);
      assert.doesNotMatch(rulesAfterInsert, /-o phan- -m comment --comment phantun -j ACCEPT/);
      assert.doesNotMatch(fs.readFileSync(iptLog, "utf8"), /-(?:i|o) phan- /);

      // Every iptables invocation used -w
      const logLines = fs.readFileSync(iptLog, "utf8").trim().split("\n");
      assert.ok(logLines.length > 0);
      for (const line of logLines) {
        assert.ok(line.startsWith("-w "), `Expected -w flag in: ${line}`);
      }

      // Flush
      res = runSh(`PATH="${shBin}:$PATH" "${shScript}" flush`, env);
      assert.equal(res.status, 0, res.stderr);
      const rulesAfterFlush = fs.readFileSync(iptState, "utf8");

      // All helper-managed rules (including quoted OUTPUT rule) must be removed
      assert.doesNotMatch(rulesAfterFlush, /^-A FORWARD -i phan-srv0 -m comment --comment "?phantun"? -j ACCEPT$/m);
      assert.doesNotMatch(rulesAfterFlush, /^-A FORWARD -o phan-srv0 -m comment --comment "?phantun"? -j ACCEPT$/m);
      assert.doesNotMatch(rulesAfterFlush, /^-A INPUT -i phan-srv0 -m comment --comment "?phantun"? -j ACCEPT$/m);
      assert.doesNotMatch(rulesAfterFlush, /^-A OUTPUT -o phan-srv0 -m comment --comment "?phantun"? -j ACCEPT$/m);

      // All 6 tricky custom rules (including non-phan-* eth0 and bare phan-) must remain untouched
      assert.match(rulesAfterFlush, /"my phantun rule"/);
      assert.match(rulesAfterFlush, /-A FORWARD -i eth0 -m comment --comment "phantun" -j ACCEPT/);
      assert.match(rulesAfterFlush, /-A FORWARD -i phan- -m comment --comment "phantun" -j ACCEPT/);
      assert.match(rulesAfterFlush, /"phantun-custom"/);
      assert.match(rulesAfterFlush, /-i phan-srv0 -o eth0/);
      assert.match(rulesAfterFlush, /"unclosed quote/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates non-zero exit code when an earlier iptables chain insert fails even if later chains succeed", () => {
    const dir = makeTempDir("phantun-ipt-partial-");
    try {
      const binDir = path.join(dir, "bin");
      const sysNetDir = path.join(dir, "sysnet");
      const nonExistentNftDir = path.join(dir, "no-nftables-d");
      const runDir = path.join(dir, "run");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(path.join(sysNetDir, "phan-srv0"), { recursive: true });
      fs.mkdirSync(runDir, { recursive: true });

      const iptLog = path.join(dir, "ipt.log");
      fs.writeFileSync(iptLog, "");

      writeExec(path.join(binDir, "logger"), "#!/bin/sh\nexit 0\n");
      writeExec(
        path.join(binDir, "iptables"),
        `#!/bin/sh
printf '%s\\n' "$*" >> "$MOCK_IPT_LOG"
shift # -w
op="$1"; chain="$2"; dir_flag="$3"
if [ "$op" = "-C" ]; then
  exit 1
fi
if [ "$op" = "-I" ] && [ "$chain" = "FORWARD" ] && [ "$dir_flag" = "-i" ]; then
  exit 1
fi
exit 0
`
      );

      const shBin = SHELL.toShellPath(binDir);
      const shScript = SHELL.toShellPath(FIREWALL_SH);
      const res = runSh(`PATH="${shBin}:$PATH" "${shScript}" insert`, {
        MOCK_IPT_LOG: SHELL.toShellPath(iptLog),
        PHANTUN_NFTABLES_D: SHELL.toShellPath(nonExistentNftDir),
        PHANTUN_SYS_NET_DIR: SHELL.toShellPath(sysNetDir),
        PHANTUN_RUN_DIR: SHELL.toShellPath(runDir),
      });

      assert.equal(res.status, 1, "Expected exit code 1 when FORWARD -i insert fails");
      const log = fs.readFileSync(iptLog, "utf8");
      assert.match(log, /-w -I FORWARD -i phan-srv0/);
      assert.match(log, /-w -I FORWARD -o phan-srv0/);
      assert.match(log, /-w -I INPUT -i phan-srv0/);
      assert.match(log, /-w -I OUTPUT -o phan-srv0/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
