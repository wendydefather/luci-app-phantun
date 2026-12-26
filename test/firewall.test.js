"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { REPO_ROOT, SHELL, runSh, makeTempDir, writeExec } = require("./helpers/shell-env");

const FIREWALL_SH = path.join(REPO_ROOT, "phantun", "files", "etc", "phantun", "firewall.sh");

function createFw4Env() {
  const dir = makeTempDir("phantun-fw4-");
  const binDir = path.join(dir, "bin");
  const nftablesDir = path.join(dir, "nftables.d");
  const sysNetDir = path.join(dir, "sysnet");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(nftablesDir, { recursive: true });
  fs.mkdirSync(sysNetDir, { recursive: true });

  const uciState = path.join(dir, "uci_state");
  const nftLive = path.join(dir, "nft_live");
  const restartCount = path.join(dir, "restart_count");
  const commitCount = path.join(dir, "commit_count");
  const fwInit = path.join(dir, "firewall_init.sh");

  fs.writeFileSync(
    uciState,
    [
      "firewall.@zone[0]=zone",
      "firewall.@zone[0].name='lan'",
      "firewall.@zone[2]=zone",
      "firewall.@zone[2].name='phantun'",
      "firewall.@zone[9]=zone",
      "firewall.@zone[9].name='phantun'",
      "firewall.@zone[11]=zone",
      "firewall.@zone[11].name='phantun-other'",
    ].join("\n") + "\n"
  );
  fs.writeFileSync(nftLive, "");
  fs.writeFileSync(restartCount, "0\n");
  fs.writeFileSync(commitCount, "0\n");

  writeExec(path.join(binDir, "logger"), "#!/bin/sh\nexit 0\n");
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
    val=$(awk -F= -v k="$key" '$1 == k { v = $2; gsub(/^\\x27|\\x27$/, "", v); print v }' "$MOCK_UCI_STATE" | tail -n 1)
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
c=$(cat "$MOCK_RESTART_COUNT")
echo $((c + 1)) > "$MOCK_RESTART_COUNT"
if grep -q "^firewall\\.phantun=" "$MOCK_UCI_STATE"; then
  printf 'table inet fw4 {\\n  chain input_phantun {\\n  }\\n}\\n' > "$MOCK_NFT_LIVE"
else
  printf 'table inet fw4 {\\n}\\n' > "$MOCK_NFT_LIVE"
fi
`
  );

  return {
    dir,
    uciState,
    restartCount,
    commitCount,
    run(action) {
      const shBin = SHELL.toShellPath(binDir);
      const shScript = SHELL.toShellPath(FIREWALL_SH);
      return runSh(`PATH="${shBin}:$PATH" "${shScript}" ${action}`, {
        MOCK_UCI_STATE: SHELL.toShellPath(uciState),
        MOCK_NFT_LIVE: SHELL.toShellPath(nftLive),
        MOCK_RESTART_COUNT: SHELL.toShellPath(restartCount),
        MOCK_COMMIT_COUNT: SHELL.toShellPath(commitCount),
        PHANTUN_FW_INIT: SHELL.toShellPath(fwInit),
        PHANTUN_NFTABLES_D: SHELL.toShellPath(nftablesDir),
        PHANTUN_SYS_NET_DIR: SHELL.toShellPath(sysNetDir),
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
});

describe("firewall.sh legacy iptables path", () => {
  it("uses -w lock flag, inserts FORWARD/INPUT/OUTPUT rules, and flushes ONLY exact '--comment phantun' rules without harming custom rules", () => {
    const dir = makeTempDir("phantun-ipt-");
    try {
      const binDir = path.join(dir, "bin");
      const sysNetDir = path.join(dir, "sysnet");
      const nonExistentNftDir = path.join(dir, "no-nftables-d");
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(path.join(sysNetDir, "phan-srv0"), { recursive: true });
      fs.mkdirSync(path.join(sysNetDir, "eth0"), { recursive: true });

      const iptLog = path.join(dir, "ipt.log");
      const iptState = path.join(dir, "ipt.rules");
      fs.writeFileSync(iptLog, "");
      // Pre-seed tricky custom rules that MUST NOT be deleted on flush
      fs.writeFileSync(
        iptState,
        [
          '-A FORWARD -i eth0 -m comment --comment "my phantun rule" -j ACCEPT',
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

      // All 4 tricky custom rules must remain untouched
      assert.match(rulesAfterFlush, /"my phantun rule"/);
      assert.match(rulesAfterFlush, /"phantun-custom"/);
      assert.match(rulesAfterFlush, /-i phan-srv0 -o eth0/);
      assert.match(rulesAfterFlush, /"unclosed quote/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
