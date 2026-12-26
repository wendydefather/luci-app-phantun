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
  self.map.uci:set("phantun", section, self.sectiontype)
  return true
end

function Map(config, title, desc)
  local m = {
    config = config,
    title = title,
    description = desc,
    uci = map_cursor,
    sections = {},
    apply_on_parse = ${applyOnParse === undefined ? "nil" : applyOnParse ? "true" : "false"},
  }
  function m:get(section, option)
    return self.uci:get(self.config, section, option)
  end
  function m:section(cls, stype, stitle, sdesc)
    local s = {
      map = self,
      sectiontype = stype,
      title = stitle,
      description = sdesc,
      options = {},
    }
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
      self.options[optname] = o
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
      return evalJson(`
        local s = _G.__model.sections[${serializeLua(sectionType)}]
        local stat = s:create(${serializeLua(section)})
        local u = _G.__model.uci
        return {
          stat = stat,
          local_port = u:get("phantun", ${serializeLua(section)}, "local_port"),
          tun_name = u:get("phantun", ${serializeLua(section)}, "tun_name"),
          tun_local = u:get("phantun", ${serializeLua(section)}, "tun_local"),
          tun_peer = u:get("phantun", ${serializeLua(section)}, "tun_peer"),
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
