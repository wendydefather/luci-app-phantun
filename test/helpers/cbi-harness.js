"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { lua, lauxlib, lualib, to_luastring, to_jsstring } = require("fengari");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CBI_PATH = path.join(REPO_ROOT, "luci-app-phantun", "luasrc", "model", "cbi", "phantun.lua");

function serializeLua(val) {
  if (val === null || val === undefined) return "nil";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  if (typeof val === "string") {
    return (
      '"' +
      val
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r") +
      '"'
    );
  }
  if (Array.isArray(val)) {
    return "{" + val.map(serializeLua).join(",") + "}";
  }
  if (typeof val === "object") {
    const entries = Object.entries(val).map(([k, v]) => `[${serializeLua(k)}]=${serializeLua(v)}`);
    return "{" + entries.join(",") + "}";
  }
  throw new Error(`Unsupported value type: ${typeof val}`);
}

/**
 * Loads the real luci-app-phantun/luasrc/model/cbi/phantun.lua inside Fengari
 * (Lua VM) with realistic LuCI CBI, UCI, HTTP form, and sys.call mocks.
 */
function loadCbiModel(opts = {}) {
  const {
    uciSections = [],
    stagedSections = [],
    formValues = {},
    ubusRegistered = true,
    registerTriggerSucceeds = true,
    applyOnParse = undefined,
  } = opts;

  const cbiSource = fs.readFileSync(CBI_PATH, "utf8");
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);

  const registerTriggerRule =
    typeof registerTriggerSucceeds === "number"
      ? registerTriggerSucceeds
      : registerTriggerSucceeds
      ? 1
      : 0;

  const bootstrap = `
_G.__sys_calls = {}
_G.__ubus_registered = ${ubusRegistered ? "true" : "false"}
_G.__register_trigger_succeed_on = ${registerTriggerRule}
_G.__register_trigger_attempts = 0
_G.__form_values = ${serializeLua(formValues)}

local function make_cursor(initial_list)
  local order = {}
  local store = {}
  for _, item in ipairs(initial_list or {}) do
    local name = item[".name"]
    local copy = {}
    for k, v in pairs(item) do copy[k] = v end
    order[#order + 1] = name
    store[name] = copy
  end

  local cursor = {}
  function cursor:foreach(cfg, stype, cb)
    if cfg ~= "phantun" then return end
    for _, name in ipairs(order) do
      local s = store[name]
      if s and s[".type"] == stype then
        cb(s)
      end
    end
  end
  function cursor:get(cfg, sec, opt)
    if cfg ~= "phantun" then return nil end
    local s = store[sec]
    if not s then return nil end
    if opt == nil then return s[".type"] end
    return s[opt]
  end
  function cursor:set(cfg, sec, opt, val)
    if cfg ~= "phantun" then return false end
    if val == nil then
      if not store[sec] then
        order[#order + 1] = sec
        store[sec] = { [".name"] = sec, [".type"] = opt }
      else
        store[sec][".type"] = opt
      end
      return true
    end
    if not store[sec] then
      order[#order + 1] = sec
      store[sec] = { [".name"] = sec }
    end
    store[sec][opt] = val
    return true
  end
  local anon_seq = 0
  function cursor:add(cfg, stype)
    if cfg ~= "phantun" then return nil end
    anon_seq = anon_seq + 1
    local sec = string.format("cfg%06x", anon_seq)
    order[#order + 1] = sec
    store[sec] = { [".name"] = sec, [".type"] = stype, [".anonymous"] = true }
    return sec
  end
  function cursor:delete(cfg, sec, opt)
    if cfg ~= "phantun" then return false end
    if not store[sec] then return false end
    if opt == nil then
      store[sec] = nil
      return true
    end
    store[sec][opt] = nil
    return true
  end
  return cursor
end

local map_cursor = make_cursor(${serializeLua(uciSections)})
local staged_cursor = make_cursor(${serializeLua(stagedSections)})

package.preload["uci"] = function()
  return {
    cursor = function()
      return staged_cursor
    end,
  }
end

function translate(s) return s end
function translatef(fmt, ...) return string.format(fmt, ...) end

luci = {
  http = {
    formvalue = function(key)
      return _G.__form_values[key]
    end,
  },
  sys = {
    call = function(cmd)
      _G.__sys_calls[#_G.__sys_calls + 1] = cmd
      if cmd:find("ubus call service list", 1, true) then
        return _G.__ubus_registered and 0 or 1
      end
      if cmd:find("register_trigger", 1, true) then
        _G.__register_trigger_attempts = _G.__register_trigger_attempts + 1
        if _G.__register_trigger_succeed_on > 0 and _G.__register_trigger_attempts >= _G.__register_trigger_succeed_on then
          _G.__ubus_registered = true
          return 0
        end
        return 1
      end
      return 0
    end,
  },
}

Value = "Value"
Flag = "Flag"
TypedSection = "TypedSection"

AbstractSection = {}
function AbstractSection.create(self, section)
  local stat
  if section then
    stat = section:match("^[%w_]+$") and self.map:set(section, nil, self.sectiontype)
  else
    section = self.map:add(self.sectiontype)
    stat = section
  end
  if stat then
    for _, v in ipairs(self.children or {}) do
      if v.default ~= nil then
        self.map:set(section, v.option, v.default)
      end
    end
  end
  self.map.proceed = true
  return stat
end
function AbstractSection.parse_optionals(self, section)
  assert(type(section) == "string" and section ~= "", "parse_optionals expects string section id, got " .. type(section))
  return self.map:formvalue("cbi.opt." .. self.map.config .. "." .. section)
end

function Map(config, title, desc)
  local m = {
    config = config,
    title = title,
    description = desc,
    uci = map_cursor,
    sections = {},
    proceed = false,
    apply_on_parse = ${applyOnParse === undefined ? "nil" : applyOnParse ? "true" : "false"},
  }
  function m:formvalue(key)
    return luci.http.formvalue(key)
  end
  function m:get(section, option)
    return self.uci:get(self.config, section, option)
  end
  function m:set(section, option, value)
    if option == nil then
      return self.uci:set(self.config, section, value)
    end
    return self.uci:set(self.config, section, option, value)
  end
  function m:add(stype)
    return self.uci:add(self.config, stype)
  end
  function m:del(section, option)
    return self.uci:delete(self.config, section, option)
  end
  function m:section(cls, stype, stitle, sdesc)
    local s = {
      map = self,
      config = self.config,
      sectiontype = stype,
      title = stitle,
      description = sdesc,
      options = {},
      children = {},
      anonymous = false,
      addremove = false,
    }
    function s:cfgsections()
      local sections = {}
      self.map.uci:foreach(self.map.config, self.sectiontype, function(sec)
        sections[#sections + 1] = sec[".name"]
      end)
      return sections
    end
    function s:remove(section)
      return self.map:del(section)
    end
    function s:option(ocls, optname, otitle)
      local o = {
        map = self.map,
        section = self,
        option = optname,
        title = otitle,
        class = ocls,
      }
      function o:cbid(section)
        return "cbid." .. self.map.config .. "." .. section .. "." .. self.option
      end
      function o:cfgvalue(section)
        return self.map:get(section, self.option)
      end
      function o:write(section, value)
        return self.map:set(section, self.option, value)
      end
      self.options[optname] = o
      self.children[#self.children + 1] = o
      return o
    end
    self.sections[stype] = s
    return s
  end
  return m
end
`;

  function execLua(code, label = "chunk") {
    const status = lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(label));
    if (status !== lua.LUA_OK) {
      const err = to_jsstring(lua.lua_tostring(L, -1));
      throw new Error(`Lua compile error (${label}): ${err}`);
    }
    const callStatus = lua.lua_pcall(L, 0, lua.LUA_MULTRET, 0);
    if (callStatus !== lua.LUA_OK) {
      const err = to_jsstring(lua.lua_tostring(L, -1));
      throw new Error(`Lua runtime error (${label}): ${err}`);
    }
  }

  execLua(bootstrap, "bootstrap");
  execLua(`_G.__model = (function()\n${cbiSource}\nend)()`, "cbi/phantun.lua");

  function evalJson(luaExpr) {
    // Minimal JSON serializer in Lua for structured return values
    const helper = `
local function __to_json(v)
  local t = type(v)
  if v == nil then return "null"
  elseif t == "boolean" then return v and "true" or "false"
  elseif t == "number" then return tostring(v)
  elseif t == "string" then
    return '"' .. v:gsub('\\\\', '\\\\\\\\'):gsub('"', '\\\\"'):gsub('\\n', '\\\\n'):gsub('\\r', '\\\\r') .. '"'
  elseif t == "table" then
    local is_arr = true
    local max_i = 0
    for k, _ in pairs(v) do
      if type(k) ~= "number" or k < 1 or math.floor(k) ~= k then
        is_arr = false
        break
      end
      if k > max_i then max_i = k end
    end
    local parts = {}
    if is_arr then
      for i = 1, max_i do parts[#parts + 1] = __to_json(v[i]) end
      return "[" .. table.concat(parts, ",") .. "]"
    else
      for k, val in pairs(v) do
        parts[#parts + 1] = __to_json(tostring(k)) .. ":" .. __to_json(val)
      end
      return "{" .. table.concat(parts, ",") .. "}"
    end
  end
  return "null"
end
return __to_json((function() ${luaExpr} end)())
`;
    lua.lua_settop(L, 0);
    execLua(helper, "eval");
    const raw = to_jsstring(lua.lua_tostring(L, -1));
    return JSON.parse(raw);
  }

  return {
    setFormValues(newForm) {
      execLua(`_G.__form_values = ${serializeLua(newForm)}`, "setFormValues");
    },
    setUbusRegistered(flag) {
      execLua(`_G.__ubus_registered = ${flag ? "true" : "false"}`, "setUbusRegistered");
    },
    getSectionMeta(sectionType) {
      return evalJson(`
        local s = _G.__model.sections[${serializeLua(sectionType)}]
        return {
          template = s.template,
          addremove = s.addremove,
          anonymous = s.anonymous,
          extedit = s.extedit,
          sectiontype = s.sectiontype,
        }
      `);
    },
    getSections(sectionType) {
      return evalJson(`
        local s = _G.__model.sections[${serializeLua(sectionType)}]
        return s:cfgsections()
      `);
    },
    getSectionData(section) {
      return evalJson(`
        local u = _G.__model.uci
        local stype = u:get("phantun", ${serializeLua(section)})
        if not stype then return nil end
        return {
          section = ${serializeLua(section)},
          type = stype,
          enabled = u:get("phantun", ${serializeLua(section)}, "enabled"),
          local_port = u:get("phantun", ${serializeLua(section)}, "local_port"),
          remote_addr = u:get("phantun", ${serializeLua(section)}, "remote_addr"),
          tun_name = u:get("phantun", ${serializeLua(section)}, "tun_name"),
          tun_local = u:get("phantun", ${serializeLua(section)}, "tun_local"),
          tun_peer = u:get("phantun", ${serializeLua(section)}, "tun_peer"),
          threads = u:get("phantun", ${serializeLua(section)}, "threads"),
        }
      `);
    },
    writeOption(sectionType, optName, section, value) {
      return evalJson(`
        local o = _G.__model.sections[${serializeLua(sectionType)}].options[${serializeLua(optName)}]
        return o:write(${serializeLua(section)}, ${serializeLua(value)})
      `);
    },
    removeSection(sectionType, section) {
      return evalJson(`
        local s = _G.__model.sections[${serializeLua(sectionType)}]
        return s:remove(${serializeLua(section)})
      `);
    },
    getOptionMeta(sectionType, optName) {
      return evalJson(`
        local o = _G.__model.sections[${serializeLua(sectionType)}].options[${serializeLua(optName)}]
        return {
          datatype = o.datatype,
          rmempty = o.rmempty,
          placeholder = o.placeholder,
          title = o.title,
          description = o.description,
        }
      `);
    },
    validate(sectionType, optName, value, section) {
      return evalJson(`
        local o = _G.__model.sections[${serializeLua(sectionType)}].options[${serializeLua(optName)}]
        local res, err = o:validate(${serializeLua(value)}, ${serializeLua(section)})
        return { ok = (res ~= nil), value = res, error = err }
      `);
    },
    formvalue(sectionType, optName, section) {
      return evalJson(`
        local o = _G.__model.sections[${serializeLua(sectionType)}].options[${serializeLua(optName)}]
        return o:formvalue(${serializeLua(section)})
      `);
    },
    cfgvalue(sectionType, optName, section) {
      return evalJson(`
        local o = _G.__model.sections[${serializeLua(sectionType)}].options[${serializeLua(optName)}]
        return o:cfgvalue(${serializeLua(section)})
      `);
    },
    createSection(sectionType, section) {
      const res = evalJson(`
        local s = _G.__model.sections[${serializeLua(sectionType)}]
        local created = s:create(${serializeLua(section)})
        local u = _G.__model.uci
        local target = (type(created) == "string" and created ~= "") and created or nil
        return {
          stat = created,
          section = target,
          type = target and u:get("phantun", target) or nil,
          enabled = target and u:get("phantun", target, "enabled") or nil,
          local_port = target and u:get("phantun", target, "local_port") or nil,
          tun_name = target and u:get("phantun", target, "tun_name") or nil,
          tun_local = target and u:get("phantun", target, "tun_local") or nil,
          tun_peer = target and u:get("phantun", target, "tun_peer") or nil,
        }
      `);
      return {
        stat: res.stat ?? null,
        section: res.section ?? null,
        type: res.type ?? null,
        enabled: res.enabled ?? null,
        local_port: res.local_port ?? null,
        tun_name: res.tun_name ?? null,
        tun_local: res.tun_local ?? null,
        tun_peer: res.tun_peer ?? null,
      };
    },
    /**
     * Simulates upstream luci-compat TypedSection.parse() clicking the "Add"
     * button when s.anonymous == true: invokes s:create(nil, origin), verifies
     * the returned section ID is a string, and runs AbstractSection.parse_optionals.
     */
    clickAdd(sectionType, origin = null) {
      return evalJson(`
        local s = _G.__model.sections[${serializeLua(sectionType)}]
        assert(s.addremove == true, "clickAdd requires addremove = true")
        assert(s.anonymous == true, "clickAdd requires anonymous = true")
        local created = s:create(nil, ${serializeLua(origin)})
        assert(type(created) == "string" and created ~= "", "anonymous TypedSection.create must return string section id")
        AbstractSection.parse_optionals(s, created)
        local u = _G.__model.uci
        return {
          section = created,
          type = u:get("phantun", created),
          enabled = u:get("phantun", created, "enabled"),
          local_port = u:get("phantun", created, "local_port"),
          tun_name = u:get("phantun", created, "tun_name"),
          tun_local = u:get("phantun", created, "tun_local"),
          tun_peer = u:get("phantun", created, "tun_peer"),
          proceed = _G.__model.proceed,
        }
      `);
    },
    onAfterSave() {
      return evalJson(`
        _G.__sys_calls = {}
        if _G.__model.on_after_save then
          _G.__model:on_after_save()
        end
        return _G.__sys_calls
      `);
    },
    onAfterCommit() {
      return evalJson(`
        _G.__sys_calls = {}
        if _G.__model.on_after_commit then
          _G.__model:on_after_commit()
        end
        return _G.__sys_calls
      `);
    },
    onAfterApply() {
      return evalJson(`
        _G.__sys_calls = {}
        if _G.__model.on_after_apply then
          _G.__model:on_after_apply()
        end
        return _G.__sys_calls
      `);
    },
    /**
     * Simulates upstream luci-compat cbi.lua Map.parse() Save & Apply hook sequence:
     * - apply_on_parse == nil (default): runs on_after_save -> on_after_commit only
     *   (actual uci commit & apply are deferred to frontend XHR; on_after_apply is NOT called).
     * - apply_on_parse == false or true (synchronous): runs on_after_save ->
     *   on_after_commit -> on_after_apply.
     */
    simulateSaveAndApply() {
      const res = evalJson(`
        local function run_hook(name)
          _G.__sys_calls = {}
          if _G.__model[name] then
            _G.__model[name](_G.__model)
          end
          return _G.__sys_calls
        end
        local res = {
          save = run_hook("on_after_save"),
          commit = run_hook("on_after_commit"),
        }
        if _G.__model.apply_on_parse ~= nil then
          res.apply = run_hook("on_after_apply")
        end
        return res
      `);
      return {
        save: res.save,
        commit: res.commit,
        apply: res.apply ?? null,
      };
    },
  };
}

module.exports = { loadCbiModel };
