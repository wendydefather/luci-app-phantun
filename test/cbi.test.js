"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadCbiModel } = require("./helpers/cbi-harness");

describe("LuCI CBI input validation (real phantun.lua in Lua VM)", () => {
  it("validates IPv4 addresses strictly (leading zeros, out-of-range, malformed)", () => {
    const cbi = loadCbiModel();
    assert.equal(cbi.validate("server", "tun_local", "192.168.201.1", "srv0").ok, true);
    assert.equal(cbi.validate("server", "tun_local", "0.0.0.0", "srv0").ok, true);
    assert.equal(cbi.validate("server", "tun_local", "255.255.255.255", "srv0").ok, true);

    for (const bad of [
      "",
      "192.168.01.1",
      "010.0.0.1",
      "256.1.1.1",
      "192.168.1.999",
      "192.168.1",
      "192.168.1.1.1",
      "not-an-ip",
    ]) {
      const r = cbi.validate("server", "tun_local", bad, "srv0");
      assert.equal(r.ok, false, `expected invalid IPv4 for ${JSON.stringify(bad)}`);
    }
  });

  it("validates server vs client local_port semantics and rejects leading zeros / out-of-range", () => {
    const cbi = loadCbiModel();

    // Server accepts plain port only
    assert.equal(cbi.validate("server", "local_port", "4567", "srv0").ok, true);
    assert.equal(cbi.validate("server", "local_port", "1", "srv0").ok, true);
    assert.equal(cbi.validate("server", "local_port", "65535", "srv0").ok, true);
    assert.equal(cbi.validate("server", "local_port", "0.0.0.0:4567", "srv0").ok, false);
    assert.equal(cbi.validate("server", "local_port", "127.0.0.1:4567", "srv0").ok, false);

    // Client accepts plain port OR IPv4:Port
    assert.equal(cbi.validate("client", "local_port", "4568", "cli0").ok, true);
    assert.equal(cbi.validate("client", "local_port", "0.0.0.0:4568", "cli0").ok, true);
    assert.equal(cbi.validate("client", "local_port", "192.168.1.1:4568", "cli0").ok, true);

    // Both reject leading zeros, 0, >65535, non-numeric, bad IP
    for (const bad of ["", "0", "04567", "65536", "-1", "4567.5", "abc", "999.1.1.1:4568", "127.0.0.1:04568"]) {
      assert.equal(cbi.validate("server", "local_port", bad, "srv0").ok, false, `server should reject ${bad}`);
      assert.equal(cbi.validate("client", "local_port", bad, "cli0").ok, false, `client should reject ${bad}`);
    }
  });

  it("validates remote_addr as strict IPv4:Port", () => {
    const cbi = loadCbiModel();
    assert.equal(cbi.validate("server", "remote_addr", "127.0.0.1:4568", "srv0").ok, true);
    assert.equal(cbi.validate("client", "remote_addr", "203.0.113.1:4567", "cli0").ok, true);

    for (const bad of [
      "",
      "4567",
      "127.0.0.1",
      "127.0.0.1:0",
      "127.0.0.1:04567",
      "127.0.0.1:65536",
      "999.0.0.1:4567",
      "127.00.0.1:4567",
      "example.com:4567",
    ]) {
      assert.equal(cbi.validate("client", "remote_addr", bad, "cli0").ok, false, `remote_addr should reject ${bad}`);
    }
  });

  it("validates tun_name boundaries (rejects bare 'phan-', >15 chars, invalid chars)", () => {
    const cbi = loadCbiModel();
    assert.equal(cbi.validate("server", "tun_name", "phan-srv0", "srv0").ok, true);
    assert.equal(cbi.validate("server", "tun_name", "phan-1234567890", "srv0").ok, true); // exactly 15 chars
    assert.equal(cbi.validate("server", "tun_name", "phan-a_b-9", "srv0").ok, true);

    for (const bad of [
      "",
      "phan-",
      "tun0",
      "phan-12345678901", // 16 chars
      "phan-bad name",
      "phan-a/b",
      "phan-a;id",
      "phan-a$b",
    ]) {
      assert.equal(cbi.validate("server", "tun_name", bad, "srv0").ok, false, `tun_name should reject ${JSON.stringify(bad)}`);
    }
  });

  it("validates threads datatype and rejects decimals, 0, and negatives", () => {
    const cbi = loadCbiModel();
    const meta = cbi.getOptionMeta("server", "threads");
    assert.equal(meta.datatype, "and(uinteger,min(1))");

    assert.equal(cbi.validate("server", "threads", "", "srv0").ok, true);
    assert.equal(cbi.validate("server", "threads", "1", "srv0").ok, true);
    assert.equal(cbi.validate("server", "threads", "4", "srv0").ok, true);

    for (const bad of ["0", "00", "-1", "1.5", "2.0", "abc"]) {
      assert.equal(cbi.validate("server", "threads", bad, "srv0").ok, false, `threads should reject ${bad}`);
    }
  });
});

describe("LuCI CBI conflict detection & auto-allocation", () => {
  it("allows swapping ports/IPs between two instances in a single form submission without ghost conflicts", () => {
    const existing = [
      { ".name": "srv0", ".type": "server", local_port: "4567", tun_name: "phan-srv0", tun_local: "192.168.201.1", tun_peer: "192.168.201.2" },
      { ".name": "srv1", ".type": "server", local_port: "4568", tun_name: "phan-srv1", tun_local: "192.168.202.1", tun_peer: "192.168.202.2" },
    ];
    const cbi = loadCbiModel({
      uciSections: existing,
      stagedSections: existing,
      formValues: {
        "cbid.phantun.srv0.local_port": "4568",
        "cbid.phantun.srv1.local_port": "4567",
        "cbid.phantun.srv0.tun_local": "192.168.202.1",
        "cbid.phantun.srv0.tun_peer": "192.168.202.2",
        "cbid.phantun.srv1.tun_local": "192.168.201.1",
        "cbid.phantun.srv1.tun_peer": "192.168.201.2",
      },
    });

    assert.equal(cbi.validate("server", "local_port", "4568", "srv0").ok, true);
    assert.equal(cbi.validate("server", "local_port", "4567", "srv1").ok, true);
    assert.equal(cbi.validate("server", "tun_local", "192.168.202.1", "srv0").ok, true);
    assert.equal(cbi.validate("server", "tun_local", "192.168.201.1", "srv1").ok, true);
  });

  it("allows reusing port/IP from a row being removed in the same submit", () => {
    const existing = [
      { ".name": "srv0", ".type": "server", local_port: "4567", tun_name: "phan-srv0", tun_local: "192.168.201.1", tun_peer: "192.168.201.2" },
      { ".name": "cli0", ".type": "client", local_port: "4568", tun_name: "phan-cli0", tun_local: "192.168.202.1", tun_peer: "192.168.202.2" },
    ];
    const cbi = loadCbiModel({
      uciSections: existing,
      stagedSections: existing,
      formValues: {
        "cbi.rts.phantun.srv0": "1",
        "cbid.phantun.cli0.local_port": "4567",
        "cbid.phantun.cli0.tun_local": "192.168.201.1",
        "cbid.phantun.cli0.tun_peer": "192.168.201.2",
      },
    });

    assert.equal(cbi.validate("client", "local_port", "4567", "cli0").ok, true);
    assert.equal(cbi.validate("client", "tun_local", "192.168.201.1", "cli0").ok, true);
  });

  it("does NOT let an invalid edit on another row mask conflict against its persisted UCI value", () => {
    const existing = [
      { ".name": "srv0", ".type": "server", local_port: "4567", tun_name: "phan-srv0", tun_local: "192.168.201.1", tun_peer: "192.168.201.2" },
      { ".name": "srv1", ".type": "server", local_port: "4568", tun_name: "phan-srv1", tun_local: "192.168.202.1", tun_peer: "192.168.202.2" },
    ];
    const cbi = loadCbiModel({
      uciSections: existing,
      stagedSections: existing,
      formValues: {
        // srv0 submitted invalid port/IP — its committed 4567 / 192.168.201.1 stays on disk
        "cbid.phantun.srv0.local_port": "invalid",
        "cbid.phantun.srv0.tun_local": "999.999.999.999",
        "cbid.phantun.srv1.local_port": "4567",
        "cbid.phantun.srv1.tun_local": "192.168.201.1",
      },
    });

    const portRes = cbi.validate("server", "local_port", "4567", "srv1");
    assert.equal(portRes.ok, false);
    assert.match(portRes.error, /Conflict.*srv0/);

    const ipRes = cbi.validate("server", "tun_local", "192.168.201.1", "srv1");
    assert.equal(ipRes.ok, false);
    assert.match(ipRes.error, /Conflict.*srv0/);
  });

  it("detects same-row tun_local == tun_peer and cross-instance tun_local <-> tun_peer conflicts", () => {
    const existing = [
      { ".name": "srv0", ".type": "server", local_port: "4567", tun_name: "phan-srv0", tun_local: "192.168.201.1", tun_peer: "192.168.201.2" },
      { ".name": "cli0", ".type": "client", local_port: "4568", tun_name: "phan-cli0", tun_local: "192.168.202.1", tun_peer: "192.168.202.2" },
    ];
    const cbi = loadCbiModel({
      uciSections: existing,
      formValues: {
        "cbid.phantun.cli0.tun_local": "192.168.202.1",
        "cbid.phantun.cli0.tun_peer": "192.168.202.1",
      },
    });

    // Same-row equality
    const sameRow = cbi.validate("client", "tun_local", "192.168.202.1", "cli0");
    assert.equal(sameRow.ok, false);
    assert.match(sameRow.error, /must be different/);

    // Cross-instance: cli0.tun_local collides with srv0.tun_peer
    cbi.setFormValues({
      "cbid.phantun.cli0.tun_local": "192.168.201.2",
      "cbid.phantun.cli0.tun_peer": "192.168.202.2",
    });
    const cross1 = cbi.validate("client", "tun_local", "192.168.201.2", "cli0");
    assert.equal(cross1.ok, false);
    assert.match(cross1.error, /Conflict.*srv0/);

    // Cross-instance: cli0.tun_peer collides with srv0.tun_local
    cbi.setFormValues({
      "cbid.phantun.cli0.tun_local": "192.168.202.1",
      "cbid.phantun.cli0.tun_peer": "192.168.201.1",
    });
    const cross2 = cbi.validate("client", "tun_peer", "192.168.201.1", "cli0");
    assert.equal(cross2.ok, false);
    assert.match(cross2.error, /Conflict.*srv0/);
  });

  it("normalizes ports (leading zeros & IP:Port) during conflict detection", () => {
    const existing = [
      { ".name": "cli0", ".type": "client", local_port: "0.0.0.0:04568", tun_name: "phan-cli0", tun_local: "192.168.202.1", tun_peer: "192.168.202.2" },
    ];
    const cbi = loadCbiModel({ uciSections: existing });
    const res = cbi.validate("server", "local_port", "4568", "srv0");
    assert.equal(res.ok, false);
    assert.match(res.error, /Conflict.*cli0/);
  });

  it("allocates distinct defaults across consecutive creations and paired subnets across empty rows", () => {
    const cbi = loadCbiModel();
    const s0 = cbi.createSection("server", "srv0");
    const s1 = cbi.createSection("server", "srv1");
    const c0 = cbi.createSection("client", "cli0");

    assert.deepEqual(s0, {
      stat: true,
      local_port: "4567",
      tun_name: "phan-srv0",
      tun_local: "192.168.201.1",
      tun_peer: "192.168.201.2",
    });
    assert.deepEqual(s1, {
      stat: true,
      local_port: "4568",
      tun_name: "phan-srv1",
      tun_local: "192.168.202.1",
      tun_peer: "192.168.202.2",
    });
    assert.deepEqual(c0, {
      stat: true,
      local_port: "4569",
      tun_name: "phan-cli0",
      tun_local: "192.168.203.1",
      tun_peer: "192.168.203.2",
    });

    // Empty rows during render should get distinct, paired subnets per section
    const r1Local = cbi.cfgvalue("server", "tun_local", "newA");
    const r1Peer = cbi.cfgvalue("server", "tun_peer", "newA");
    const r2Local = cbi.cfgvalue("server", "tun_local", "newB");
    const r2Peer = cbi.cfgvalue("server", "tun_peer", "newB");
    assert.equal(r1Local, "192.168.204.1");
    assert.equal(r1Peer, "192.168.204.2");
    assert.equal(r2Local, "192.168.205.1");
    assert.equal(r2Peer, "192.168.205.2");
  });

  it("wraps around port search to 1024..4566 when 4567..65535 are occupied and wraps subnet from 254 to 1", () => {
    // Occupy 192.168.201..254
    const uci = [];
    for (let third = 201; third <= 254; third++) {
      uci.push({
        ".name": `s${third}`,
        ".type": "server",
        local_port: String(third + 4400),
        tun_name: `phan-s${third}`,
        tun_local: `192.168.${third}.1`,
        tun_peer: `192.168.${third}.2`,
      });
    }
    const cbiSub = loadCbiModel({ uciSections: uci });
    assert.equal(cbiSub.cfgvalue("server", "tun_local", "wrapRow"), "192.168.1.1");
    assert.equal(cbiSub.cfgvalue("server", "tun_peer", "wrapRow"), "192.168.1.2");

    // Occupy all ports 4567..65535 (plus 1024 to verify skipping occupied low ports)
    const manyPorts = [{ ".name": "low", ".type": "server", local_port: "1024", tun_name: "phan-low", tun_local: "192.168.10.1", tun_peer: "192.168.10.2" }];
    for (let p = 4567; p <= 65535; p++) {
      manyPorts.push({ ".name": `p${p}`, ".type": "server", local_port: String(p) });
    }
    const cbiPort = loadCbiModel({ uciSections: manyPorts });
    assert.equal(cbiPort.cfgvalue("server", "local_port", "wrapPort"), "1025");
  });

  it("registers procd trigger in on_after_save, avoids racing before uci commit in luci-compat default mode, and falls back safely with </dev/null", () => {
    // 1. Direct "Save & Apply" in luci-compat default mode (apply_on_parse == nil) when unregistered:
    //    on_after_save registers trigger; on_after_commit & on_after_apply do NOT duplicate reload.
    const directApply = loadCbiModel({ ubusRegistered: false, registerTriggerSucceeds: true });
    const saveCalls = directApply.onAfterSave();
    assert.equal(saveCalls.length, 2);
    assert.match(saveCalls[0], /ubus call service list/);
    assert.equal(saveCalls[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");

    const commitCallsDefault = directApply.onAfterCommit();
    assert.deepEqual(commitCallsDefault, []);
    const applyCallsAfterSave = directApply.onAfterApply();
    assert.equal(applyCallsAfterSave.length, 1);
    assert.match(applyCallsAfterSave[0], /ubus call service list/);

    // 2. luci-compat default mode (apply_on_parse == nil) when register_trigger fails:
    //    on_after_commit fires BEFORE frontend XHR uci.apply commits to disk, so it MUST NOT
    //    race ahead with a background reload (which would read stale config).
    const deferredCommit = loadCbiModel({
      ubusRegistered: false,
      registerTriggerSucceeds: false,
      applyOnParse: undefined,
    });
    const failedSaveCalls = deferredCommit.onAfterSave();
    assert.equal(failedSaveCalls.length, 2);
    assert.match(failedSaveCalls[1], /register_trigger <\/dev\/null >\/dev\/null 2>&1$/);
    assert.deepEqual(deferredCommit.onAfterCommit(), []);
    // Once apply actually completes (on_after_apply), fallback reload runs with </dev/null
    const applyFallbackCalls = deferredCommit.onAfterApply();
    assert.equal(applyFallbackCalls.length, 2);
    assert.match(applyFallbackCalls[0], /ubus call service list/);
    assert.equal(applyFallbackCalls[1], "/etc/init.d/phantun reload </dev/null >/dev/null 2>&1 &");

    // 3. Synchronous commit mode (apply_on_parse == false) when register_trigger fails:
    //    commit already finished in parse(), so on_after_commit runs fallback reload with </dev/null.
    const syncCommit = loadCbiModel({
      ubusRegistered: false,
      registerTriggerSucceeds: false,
      applyOnParse: false,
    });
    syncCommit.onAfterSave();
    const syncCommitCalls = syncCommit.onAfterCommit();
    assert.equal(syncCommitCalls.length, 2);
    assert.match(syncCommitCalls[0], /ubus call service list/);
    assert.equal(syncCommitCalls[1], "/etc/init.d/phantun reload </dev/null >/dev/null 2>&1 &");

    // 4. Already registered service: none of the hooks invoke init script.
    const registered = loadCbiModel({ ubusRegistered: true, applyOnParse: false });
    const regSaveCalls = registered.onAfterSave();
    assert.equal(regSaveCalls.length, 1);
    assert.match(regSaveCalls[0], /ubus call service list/);
    const regCommitCalls = registered.onAfterCommit();
    assert.equal(regCommitCalls.length, 1);
    assert.match(regCommitCalls[0], /ubus call service list/);
    const regApplyCalls = registered.onAfterApply();
    assert.equal(regApplyCalls.length, 1);
    assert.match(regApplyCalls[0], /ubus call service list/);
  });
});
