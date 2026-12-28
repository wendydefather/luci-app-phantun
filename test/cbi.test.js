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

  it("configures server and client TypedSections as anonymous = true with addremove = true", () => {
    const cbi = loadCbiModel();
    assert.deepEqual(cbi.getSectionMeta("server"), {
      template: "cbi/tblsection",
      addremove: true,
      anonymous: true,
      extedit: false,
      sectiontype: "server",
    });
    assert.deepEqual(cbi.getSectionMeta("client"), {
      template: "cbi/tblsection",
      addremove: true,
      anonymous: true,
      extedit: false,
      sectiontype: "client",
    });
  });

  it("auto-generates conflict-free UCI section names and defaults when clicking Add", () => {
    const cbi = loadCbiModel();

    const s0 = cbi.clickAdd("server");
    const s1 = cbi.clickAdd("server");
    const c0 = cbi.clickAdd("client");

    assert.deepEqual(s0, {
      section: "srv0",
      type: "server",
      enabled: "0",
      local_port: "4567",
      tun_name: "phan-srv0",
      tun_local: "192.168.201.1",
      tun_peer: "192.168.201.2",
      proceed: true,
    });
    assert.deepEqual(s1, {
      section: "srv1",
      type: "server",
      enabled: "0",
      local_port: "4568",
      tun_name: "phan-srv1",
      tun_local: "192.168.202.1",
      tun_peer: "192.168.202.2",
      proceed: true,
    });
    assert.deepEqual(c0, {
      section: "cli0",
      type: "client",
      enabled: "0",
      local_port: "4569",
      tun_name: "phan-cli0",
      tun_local: "192.168.203.1",
      tun_peer: "192.168.203.2",
      proceed: true,
    });
    assert.deepEqual(cbi.getSections("server"), ["srv0", "srv1"]);
    assert.deepEqual(cbi.getSections("client"), ["cli0"]);
  });

  it("avoids collisions with existing named, cross-type, and staged UCI sections when clicking Add", () => {
    const uciSections = [
      {
        ".name": "srv0",
        ".type": "server",
        enabled: "1",
        local_port: "4567",
        remote_addr: "127.0.0.1:4568",
        tun_name: "phan-srv0",
        tun_local: "192.168.201.1",
        tun_peer: "192.168.201.2",
      },
      {
        ".name": "srv1",
        ".type": "client", // cross-type section occupying 'srv1' name
        enabled: "1",
        local_port: "4568",
        remote_addr: "203.0.113.1:4567",
        tun_name: "phan-cli0",
        tun_local: "192.168.202.1",
        tun_peer: "192.168.202.2",
      },
      {
        ".name": "custom_srv",
        ".type": "server",
        enabled: "0",
        local_port: "4569",
        remote_addr: "127.0.0.1:4570",
        tun_name: "phan-srv1",
        tun_local: "192.168.203.1",
        tun_peer: "192.168.203.2",
      },
      {
        ".name": "cli0",
        ".type": "client",
        enabled: "0",
        local_port: "4570",
        remote_addr: "203.0.113.2:4567",
        tun_name: "phan-cli1",
        tun_local: "192.168.204.1",
        tun_peer: "192.168.204.2",
      },
    ];
    const stagedSections = [
      ...uciSections,
      {
        ".name": "srv2",
        ".type": "server",
        enabled: "0",
        local_port: "4571",
        tun_name: "phan-srv2",
        tun_local: "192.168.205.1",
        tun_peer: "192.168.205.2",
      },
    ];

    const cbi = loadCbiModel({ uciSections, stagedSections });
    const addedSrv = cbi.clickAdd("server");
    assert.deepEqual(addedSrv, {
      section: "srv3",
      type: "server",
      enabled: "0",
      local_port: "4572",
      tun_name: "phan-srv3",
      tun_local: "192.168.206.1",
      tun_peer: "192.168.206.2",
      proceed: true,
    });

    // Existing client named 'srv1' must remain intact (not overwritten as server)
    assert.equal(cbi.getSectionData("srv1").type, "client");

    const addedCli = cbi.clickAdd("client");
    assert.deepEqual(addedCli, {
      section: "cli1",
      type: "client",
      enabled: "0",
      local_port: "4573",
      tun_name: "phan-cli2",
      tun_local: "192.168.207.1",
      tun_peer: "192.168.207.2",
      proceed: true,
    });
  });

  it("remains fully compatible with pre-existing named sections (read, edit, conflict-check, toggle, delete)", () => {
    const existing = [
      {
        ".name": "hk_server",
        ".type": "server",
        enabled: "1",
        local_port: "4567",
        remote_addr: "127.0.0.1:4568",
        tun_name: "phan-hk0",
        tun_local: "192.168.201.1",
        tun_peer: "192.168.201.2",
      },
      {
        ".name": "office_client",
        ".type": "client",
        enabled: "0",
        local_port: "4568",
        remote_addr: "203.0.113.1:4567",
        tun_name: "phan-office0",
        tun_local: "192.168.202.1",
        tun_peer: "192.168.202.2",
      },
    ];
    const cbi = loadCbiModel({ uciSections: existing });

    // Read existing named sections under anonymous TypedSection
    assert.deepEqual(cbi.getSections("server"), ["hk_server"]);
    assert.deepEqual(cbi.getSections("client"), ["office_client"]);
    assert.equal(cbi.cfgvalue("server", "local_port", "hk_server"), "4567");
    assert.equal(cbi.cfgvalue("server", "tun_name", "hk_server"), "phan-hk0");
    assert.equal(cbi.cfgvalue("client", "local_port", "office_client"), "4568");

    // Edit & toggle existing named sections
    assert.equal(cbi.validate("server", "local_port", "5567", "hk_server").ok, true);
    cbi.writeOption("server", "local_port", "hk_server", "5567");
    cbi.writeOption("server", "enabled", "hk_server", "0");
    cbi.writeOption("client", "enabled", "office_client", "1");
    assert.equal(cbi.getSectionData("hk_server").local_port, "5567");
    assert.equal(cbi.getSectionData("hk_server").enabled, "0");
    assert.equal(cbi.getSectionData("office_client").enabled, "1");

    // Add a new server instance alongside named sections & verify cross-section conflict detection
    const added = cbi.clickAdd("server");
    assert.equal(added.section, "srv0");
    assert.equal(added.local_port, "4567"); // freed when hk_server moved to 5567
    assert.equal(added.tun_name, "phan-srv0");
    assert.equal(added.tun_local, "192.168.203.1");
    assert.equal(added.tun_peer, "192.168.203.2");

    const conflict = cbi.validate("server", "local_port", "5567", added.section);
    assert.equal(conflict.ok, false);
    assert.match(conflict.error, /Conflict.*hk_server/);

    // Delete existing named section and verify remaining sections are untouched
    assert.equal(cbi.removeSection("server", "hk_server"), true);
    assert.equal(cbi.getSectionData("hk_server"), null);
    assert.deepEqual(cbi.getSections("server"), ["srv0"]);
    assert.deepEqual(cbi.getSections("client"), ["office_client"]);
  });

  it("allocates distinct defaults across consecutive creations and paired subnets across empty rows", () => {
    const cbi = loadCbiModel();
    const s0 = cbi.createSection("server", "srv0");
    const s1 = cbi.createSection("server", "srv1");
    const c0 = cbi.createSection("client", "cli0");

    assert.deepEqual(s0, {
      stat: "srv0",
      section: "srv0",
      type: "server",
      enabled: "0",
      local_port: "4567",
      tun_name: "phan-srv0",
      tun_local: "192.168.201.1",
      tun_peer: "192.168.201.2",
    });
    assert.deepEqual(s1, {
      stat: "srv1",
      section: "srv1",
      type: "server",
      enabled: "0",
      local_port: "4568",
      tun_name: "phan-srv1",
      tun_local: "192.168.202.1",
      tun_peer: "192.168.202.2",
    });
    assert.deepEqual(c0, {
      stat: "cli0",
      section: "cli0",
      type: "client",
      enabled: "0",
      local_port: "4569",
      tun_name: "phan-cli0",
      tun_local: "192.168.203.1",
      tun_peer: "192.168.203.2",
    });

    // Reject invalid explicit section names without mutating UCI
    const bad = cbi.createSection("server", "bad-name");
    assert.equal(bad.stat, null);
    assert.equal(cbi.getSectionData("bad-name"), null);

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

  it("follows luci-compat Map.parse() lifecycle: retries register_trigger in on_after_commit without racing reload, and falls back once in on_after_apply", () => {
    // 1. luci-compat default mode (apply_on_parse == nil), unregistered, register_trigger succeeds on 1st try:
    //    cbi.lua triggers on_after_save -> on_after_commit ONLY (never on_after_apply).
    const defaultOk = loadCbiModel({ ubusRegistered: false, registerTriggerSucceeds: true });
    const seq1 = defaultOk.simulateSaveAndApply();
    assert.equal(seq1.apply, null, "Upstream cbi.lua does NOT invoke on_after_apply when apply_on_parse == nil");
    assert.equal(seq1.save.length, 2);
    assert.match(seq1.save[0], /ubus call service list/);
    assert.equal(seq1.save[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");
    assert.equal(seq1.commit.length, 1);
    assert.match(seq1.commit[0], /ubus call service list/);

    // 2. luci-compat default mode (apply_on_parse == nil), register_trigger fails on 1st attempt:
    //    on_after_commit retries idempotent register_trigger ONCE and MUST NOT race ahead with reload.
    const defaultRetry = loadCbiModel({ ubusRegistered: false, registerTriggerSucceeds: 2 });
    const seq2 = defaultRetry.simulateSaveAndApply();
    assert.equal(seq2.apply, null);
    assert.equal(seq2.save[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");
    assert.equal(seq2.commit.length, 2);
    assert.match(seq2.commit[0], /ubus call service list/);
    assert.equal(seq2.commit[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");
    assert.equal([...seq2.save, ...seq2.commit].some((c) => c.includes("reload")), false);

    // 3. luci-compat default mode (apply_on_parse == nil), register_trigger keeps failing:
    //    neither on_after_save nor on_after_commit starts a pre-commit background reload.
    const defaultFail = loadCbiModel({ ubusRegistered: false, registerTriggerSucceeds: false });
    const seq3 = defaultFail.simulateSaveAndApply();
    assert.equal(seq3.apply, null);
    assert.equal(seq3.commit[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");
    assert.equal([...seq3.save, ...seq3.commit].some((c) => c.includes("reload")), false);

    // 4. Synchronous mode (apply_on_parse == false), register_trigger fails:
    //    cbi.lua runs on_after_save -> on_after_commit -> on_after_apply;
    //    fallback background reload runs EXACTLY ONCE (only in on_after_apply, with </dev/null).
    const syncFail = loadCbiModel({
      ubusRegistered: false,
      registerTriggerSucceeds: false,
      applyOnParse: false,
    });
    const seq4 = syncFail.simulateSaveAndApply();
    assert.equal(seq4.save[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");
    assert.equal(seq4.commit[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");
    assert.equal(seq4.apply.length, 2);
    assert.match(seq4.apply[0], /ubus call service list/);
    assert.equal(seq4.apply[1], "/etc/init.d/phantun reload </dev/null >/dev/null 2>&1 &");
    const reloadCount = [...seq4.save, ...seq4.commit, ...seq4.apply].filter((c) =>
      c.includes("/etc/init.d/phantun reload")
    ).length;
    assert.equal(reloadCount, 1, "Must not trigger duplicate reload across on_after_commit + on_after_apply");

    // 5. Synchronous mode (apply_on_parse == false), register_trigger succeeds:
    //    0 fallback reloads triggered.
    const syncOk = loadCbiModel({
      ubusRegistered: false,
      registerTriggerSucceeds: true,
      applyOnParse: false,
    });
    const seq5 = syncOk.simulateSaveAndApply();
    assert.equal(seq5.save[1], "/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1");
    assert.equal(seq5.commit.length, 1);
    assert.equal(seq5.apply.length, 1);
    assert.equal([...seq5.save, ...seq5.commit, ...seq5.apply].some((c) => c.includes("reload")), false);

    // 6. Already registered service: none of the hooks invoke init script.
    const registered = loadCbiModel({ ubusRegistered: true, applyOnParse: false });
    const seq6 = registered.simulateSaveAndApply();
    assert.equal(seq6.save.length, 1);
    assert.equal(seq6.commit.length, 1);
    assert.equal(seq6.apply.length, 1);
  });
});
