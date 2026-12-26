"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { REPO_ROOT } = require("./helpers/shell-env");

describe("Static, packaging, i18n, and repo hygiene checks", () => {
  it("has 1:1 i18n key alignment between Lua sources and zh_Hans PO file with matching %s placeholders", () => {
    const luaFiles = [
      path.join(REPO_ROOT, "luci-app-phantun", "luasrc", "controller", "phantun.lua"),
      path.join(REPO_ROOT, "luci-app-phantun", "luasrc", "model", "cbi", "phantun.lua"),
    ];
    const luaKeys = new Set();
    for (const file of luaFiles) {
      const raw = fs.readFileSync(file, "utf8");
      const norm = raw.replace(/"\s*\.\.\s*"/g, "");
      for (const m of norm.matchAll(/(?:translatef?|_\s*)\(\s*"([^"]+)"/g)) {
        luaKeys.add(m[1]);
      }
    }

    const poPath = path.join(REPO_ROOT, "luci-app-phantun", "po", "zh_Hans", "phantun.po");
    const poRaw = fs.readFileSync(poPath, "utf8");
    assert.match(poRaw, /"Language: zh_Hans\\n"/);

    const poMap = new Map();
    for (const m of poRaw.matchAll(/^msgid "(.+)"\nmsgstr "(.*)"$/gm)) {
      poMap.set(m[1], m[2]);
    }

    const missingInPo = [...luaKeys].filter((k) => !poMap.has(k));
    const unusedInPo = [...poMap.keys()].filter((k) => !luaKeys.has(k));
    assert.deepEqual(missingInPo, [], `Missing in PO: ${missingInPo.join(", ")}`);
    assert.deepEqual(unusedInPo, [], `Unused in PO: ${unusedInPo.join(", ")}`);

    // Check format placeholders (%s, %d, etc.) match between msgid and msgstr
    for (const [msgid, msgstr] of poMap.entries()) {
      assert.ok(msgstr.length > 0, `Empty translation for ${msgid}`);
      const srcFmt = msgid.match(/%[a-zA-Z]/g) || [];
      const dstFmt = msgstr.match(/%[a-zA-Z]/g) || [];
      assert.deepEqual(dstFmt, srcFmt, `Format specifier mismatch for "${msgid}"`);
    }
  });

  it("validates rpcd ACL JSON and ensures obsolete ucitrack JSON is removed", () => {
    const aclPath = path.join(REPO_ROOT, "luci-app-phantun", "root", "usr", "share", "rpcd", "acl.d", "luci-app-phantun.json");
    const acl = JSON.parse(fs.readFileSync(aclPath, "utf8"));
    assert.ok(acl["luci-app-phantun"]);
    assert.deepEqual(acl["luci-app-phantun"].read.uci, ["phantun"]);
    assert.deepEqual(acl["luci-app-phantun"].write.uci, ["phantun"]);

    const ucitrackPath = path.join(REPO_ROOT, "luci-app-phantun", "root", "usr", "share", "ucitrack", "luci-app-phantun.json");
    assert.equal(fs.existsSync(ucitrackPath), false, "Obsolete ucitrack JSON should be removed for USE_PROCD=1 init script");
  });

  it("verifies Makefile packaging invariants (SHA256 hashes, versioned PKG_SOURCE, static SOFT_FLOAT DEPENDS, +luci-compat)", () => {
    const coreMk = fs.readFileSync(path.join(REPO_ROOT, "phantun", "Makefile"), "utf8");
    const hashes = [...coreMk.matchAll(/PKG_HASH:=([0-9a-f]{64}|skip)/g)].map((m) => m[1]);
    assert.equal(hashes.filter((h) => h !== "skip").length, 8);
    assert.equal(hashes.filter((h) => h === "skip").length, 1);
    assert.match(coreMk, /^PKG_SOURCE:=\$\(PKG_NAME\)-\$\(PKG_VERSION\)-\$\(PHANTUN_ASSET\)$/m);
    assert.doesNotMatch(coreMk, /PHANTUN_ARCH_DEPENDS/, "Must not dynamically assign DEPENDS via PHANTUN_ARCH_DEPENDS");
    assert.match(
      coreMk,
      /^\s*DEPENDS:=\+kmod-tun\s+@(?:!SOFT_FLOAT|\(!arm\|\|!SOFT_FLOAT\))$/m,
      "Expected static Kconfig SOFT_FLOAT dependency in Package/phantun DEPENDS"
    );

    // Ensure SOFT_FLOAT / @!SOFT_FLOAT is NOT nested inside an ifeq ($(ARCH),arm) conditional block
    const lines = coreMk.split(/\r?\n/);
    let inArmBranch = false;
    let nestDepth = 0;
    const armBranchLines = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!inArmBranch) {
        if (/^(?:else\s+)?ifeq\s*\(\$\(ARCH\),arm\)/.test(trimmed)) {
          inArmBranch = true;
          nestDepth = 0;
        }
      } else {
        if (/^(?:ifeq|ifneq|ifdef|ifndef)\b/.test(trimmed)) {
          nestDepth++;
        } else if (/^else\b/.test(trimmed) && nestDepth === 0) {
          inArmBranch = false;
          continue;
        } else if (/^endif\b/.test(trimmed)) {
          if (nestDepth === 0) {
            inArmBranch = false;
            continue;
          }
          nestDepth--;
        }
        armBranchLines.push(line);
      }
    }
    assert.ok(armBranchLines.length > 0, "Expected an ifeq ($(ARCH),arm) branch in phantun/Makefile");
    assert.doesNotMatch(
      armBranchLines.join("\n"),
      /SOFT_FLOAT|DEPENDS/,
      "SOFT_FLOAT / DEPENDS must NOT be nested inside ifeq ($(ARCH),arm)"
    );

    assert.doesNotMatch(coreMk, /^PKG_LICENSE_FILES:=/m);

    const luciMk = fs.readFileSync(path.join(REPO_ROOT, "luci-app-phantun", "Makefile"), "utf8");
    assert.match(luciMk, /^LUCI_DEPENDS:=.*\+luci-compat/m);

    const initSh = fs.readFileSync(path.join(REPO_ROOT, "phantun", "files", "etc", "init.d", "phantun"), "utf8");
    assert.doesNotMatch(initSh, /PHANTUN_CONF=/);
  });

  it("ensures LF line endings in git index and executable git filemode (100755) on OpenWrt scripts", () => {
    const eolLines = execFileSync("git", ["ls-files", "--eol"], { cwd: REPO_ROOT, encoding: "utf8" })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);

    assert.ok(eolLines.length > 0, "Expected tracked files from git ls-files --eol");
    for (const line of eolLines) {
      const tabIdx = line.indexOf("\t");
      assert.ok(tabIdx > 0, `Unexpected git ls-files --eol output: ${line}`);
      const indexEol = line.slice(0, tabIdx).trim().split(/\s+/)[0];
      const rel = line.slice(tabIdx + 1);
      if (indexEol === "i/-text") continue;
      assert.ok(
        indexEol === "i/lf" || indexEol === "i/none",
        `Non-LF line endings in git index for ${rel} (${indexEol})`
      );
    }

    const modes = execFileSync(
      "git",
      ["ls-files", "-s", "phantun/files/etc/init.d/phantun", "phantun/files/etc/phantun/firewall.sh"],
      { cwd: REPO_ROOT, encoding: "utf8" }
    )
      .trim()
      .split(/\r?\n/);

    assert.equal(modes.length, 2);
    for (const line of modes) {
      assert.ok(line.startsWith("100755 "), `Expected 100755 mode, got: ${line}`);
    }
  });
});
