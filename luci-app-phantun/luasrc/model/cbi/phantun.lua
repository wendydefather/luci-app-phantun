-- SPDX-License-Identifier: GPL-2.0-only
-- Phantun CBI model
-- Provides a multi-instance table view for server and client configurations.
-- Includes global conflict detection for ports, TUN names and TUN IP addresses.

local m, sv_section, cl_section

-- ============================================================================
-- Map (top-level form object)
-- ============================================================================
m = Map("phantun",
	translate("Phantun"),
	translate("Phantun is a UDP-over-TCP tunnel. " ..
	          "Add server and/or client instances below. " ..
	          "TUN interface names MUST begin with <code>phan-</code>."))

-- Per-Map allocation cache (scoped to this Map/request, never module-global)
-- so multiple new rows in the same request receive distinct, conflict-free
-- defaults while keeping tun_local / tun_peer paired per section.
m._alloc = {
	section = {},
	port    = {},
	tun     = {},
	subnet  = {},
}

-- ============================================================================
-- Validation primitives
-- ============================================================================

local function is_valid_ipv4(ip)
	if type(ip) ~= "string" then return false end
	local a, b, c, d = ip:match("^(%d+)%.(%d+)%.(%d+)%.(%d+)$")
	if not a then return false end
	for _, oct in ipairs({ a, b, c, d }) do
		if #oct > 1 and oct:sub(1, 1) == "0" then return false end
		local n = tonumber(oct)
		if not n or n < 0 or n > 255 then return false end
	end
	return true
end

local function is_valid_port(p)
	if type(p) ~= "string" then return false end
	if not p:match("^%d+$") then return false end
	if #p > 1 and p:sub(1, 1) == "0" then return false end
	local n = tonumber(p)
	return n ~= nil and n >= 1 and n <= 65535
end

local function is_valid_ipv4_port(addr)
	if type(addr) ~= "string" then return false end
	local ip, port = addr:match("^([^:]+):(%d+)$")
	if not ip or not port then return false end
	return is_valid_ipv4(ip) and is_valid_port(port)
end

local function is_valid_tun_name(name)
	if type(name) ~= "string" or name == "" then return false end
	if #name > 15 then return false end
	return name:match("^phan%-[A-Za-z0-9_%-]+$") ~= nil
end

-- Extract and normalize the numeric port (stripping leading zeros) from either
-- "4567" or "IP:4567".
local function extract_port(val)
	if type(val) ~= "string" or val == "" then return nil end
	local port = val:match(":(%d+)$") or val:match("^(%d+)$")
	if not port then return nil end
	local n = tonumber(port)
	if not n then return nil end
	return tostring(n)
end

local function is_valid_listen_for_type(val, stype)
	if stype == "client" then
		return is_valid_port(val) or is_valid_ipv4_port(val)
	end
	return is_valid_port(val)
end

-- ============================================================================
-- Effective UCI + HTTP form view helpers
-- ============================================================================

-- Return true if the section is being deleted in the current form submission.
local function is_section_removed(section)
	if not luci or not luci.http then return false end
	local rv = luci.http.formvalue("cbi.rts.phantun." .. section)
	return rv ~= nil and rv ~= ""
end

-- Read the effective value of (section, field):
--   1. If the section is marked for removal in this POST, treat as nil.
--   2. Prefer the submitted HTTP form value when present AND valid (according
--      to optional is_valid_fn). If another row submitted an invalid value,
--      fall back to its persisted UCI value so an invalid edit cannot mask
--      a conflict against the still-committed value.
--   3. Fall back to the map's UCI cursor, then staged fallback table.
local function get_effective_value(section, field, fallback_section_tbl, is_valid_fn)
	if is_section_removed(section) then
		return nil
	end
	if luci and luci.http then
		local fv = luci.http.formvalue("cbid.phantun." .. section .. "." .. field)
		if fv ~= nil then
			if not is_valid_fn or is_valid_fn(fv) then
				return fv
			end
		end
	end
	local mv = m.uci:get("phantun", section, field)
	if mv ~= nil then
		return mv
	end
	if fallback_section_tbl then
		return fallback_section_tbl[field]
	end
	return nil
end

-- Collect all known (section_name, section_type, raw_section_tbl) entries
-- across m.uci and staged delta (/tmp/.uci), deduplicated by section name.
local function list_all_instances()
	local seen = {}
	local list = {}

	local function scan(c)
		for _, stype in ipairs({ "server", "client" }) do
			c:foreach("phantun", stype, function(s)
				local name = s[".name"]
				if name and not seen[name] and not is_section_removed(name) then
					seen[name] = true
					list[#list + 1] = { name = name, stype = stype, raw = s }
				end
			end)
		end
	end

	scan(m.uci)

	pcall(function()
		local raw = require("uci")
		local cs  = raw.cursor("/etc/config", "/tmp/.uci")
		if cs then scan(cs) end
	end)

	return list
end

-- Collect all values currently used for `field` across existing instances
-- (using effective values) plus any per-Map pending allocations.
local function collect_used(field, extra_alloc_map, exclude_section, transform, validator_factory)
	local used = {}
	for _, inst in ipairs(list_all_instances()) do
		if inst.name ~= exclude_section then
			local vfn = validator_factory and validator_factory(inst.stype) or nil
			local v = get_effective_value(inst.name, field, inst.raw, vfn)
			if v and v ~= "" then
				if transform then v = transform(v) end
				if v and v ~= "" then used[v] = true end
			end
		end
	end
	if extra_alloc_map then
		for sec, val in pairs(extra_alloc_map) do
			if sec ~= exclude_section and val then
				if type(val) == "table" then
					for _, item in ipairs(val) do
						if item and item ~= "" then used[item] = true end
					end
				elseif val ~= "" then
					local v = transform and transform(val) or val
					if v and v ~= "" then used[v] = true end
				end
			end
		end
	end
	return used
end

-- ============================================================================
-- Per-section auto-fill allocators
-- ============================================================================

local function section_exists(name)
	if m._alloc.section[name] then
		return true
	end
	if m.uci:get("phantun", name) ~= nil then
		return true
	end
	local exists_in_staged = false
	pcall(function()
		local raw = require("uci")
		local cs  = raw.cursor("/etc/config", "/tmp/.uci")
		if cs and cs:get("phantun", name) ~= nil then
			exists_in_staged = true
		end
	end)
	return exists_in_staged
end

local function next_free_section(prefix)
	local n = 0
	while section_exists(prefix .. n) do
		n = n + 1
	end
	return prefix .. n
end

local function next_free_port(section, base)
	if section and m._alloc.port[section] then
		return m._alloc.port[section]
	end
	local used = collect_used("local_port", m._alloc.port, section, extract_port,
		function(stype)
			return function(v) return is_valid_listen_for_type(v, stype) end
		end)
	local chosen = nil
	for p = base, 65535 do
		if not used[tostring(p)] then
			chosen = tostring(p)
			break
		end
	end
	if not chosen then
		for p = 1024, base - 1 do
			if not used[tostring(p)] then
				chosen = tostring(p)
				break
			end
		end
	end
	local res = chosen or tostring(base)
	if section then m._alloc.port[section] = res end
	return res
end

local function next_free_tun(section, prefix)
	if section and m._alloc.tun[section] then
		return m._alloc.tun[section]
	end
	local used = collect_used("tun_name", m._alloc.tun, section, nil,
		function() return is_valid_tun_name end)
	local n = 0
	while used["phan-" .. prefix .. n] do
		n = n + 1
	end
	local res = "phan-" .. prefix .. n
	if section then m._alloc.tun[section] = res end
	return res
end

local function next_free_subnet(section, base)
	if section and m._alloc.subnet[section] then
		return m._alloc.subnet[section][1], m._alloc.subnet[section][2]
	end
	local ip_validator_factory = function() return is_valid_ipv4 end
	local used_local = collect_used("tun_local", m._alloc.subnet, section, nil, ip_validator_factory)
	local used_peer  = collect_used("tun_peer",  m._alloc.subnet, section, nil, ip_validator_factory)
	local third = base
	local checked = 0
	while checked < 254 do
		if third > 254 then third = 1 end  -- wrap around, skip 0 and 255
		local local_ip = "192.168." .. third .. ".1"
		local peer_ip  = "192.168." .. third .. ".2"
		if not used_local[local_ip] and not used_peer[local_ip]
		   and not used_local[peer_ip] and not used_peer[peer_ip] then
			if section then m._alloc.subnet[section] = { local_ip, peer_ip } end
			return local_ip, peer_ip
		end
		third   = third + 1
		checked = checked + 1
	end
	-- Exhausted (254 subnets all occupied) — fall back to base values
	local fb_local = "192.168." .. base .. ".1"
	local fb_peer  = "192.168." .. base .. ".2"
	if section then m._alloc.subnet[section] = { fb_local, fb_peer } end
	return fb_local, fb_peer
end

-- ============================================================================
-- Conflict detection helpers
-- Checks uniqueness across ALL server and client instances using effective
-- (valid submitted form -> m.uci -> staged) values so valid edits/swaps within
-- one submit never cause false ghost conflicts, while invalid edits on another
-- row cannot mask conflicts against its persisted UCI value.
-- ============================================================================

local function format_conflict(field_label, inst)
	if inst.stype == "server" then
		return translatef("Conflict: [%s] is already used by server instance '%s'",
			field_label, inst.name)
	end
	return translatef("Conflict: [%s] is already used by client instance '%s'",
		field_label, inst.name)
end

local function find_conflict(fields, value, current_section, field_label, transform, validator_factory)
	if value == nil or value == "" then return nil end
	local target = transform and transform(value) or value
	if not target or target == "" then return nil end

	local field_list = (type(fields) == "table") and fields or { fields }
	local label = field_label or field_list[1]

	for _, inst in ipairs(list_all_instances()) do
		if inst.name ~= current_section then
			local vfn = validator_factory and validator_factory(inst.stype) or nil
			for _, f in ipairs(field_list) do
				local other = get_effective_value(inst.name, f, inst.raw, vfn)
				if other and other ~= "" then
					local norm_other = transform and transform(other) or other
					if norm_other == target then
						return format_conflict(label, inst)
					end
				end
			end
		end
	end
	return nil
end

-- ============================================================================
-- Reusable helper: attach common fields to a TypedSection.
-- kind: "srv" for server instances, "cli" for client instances.
-- ============================================================================
local function add_common_fields(s, kind)
	local is_client  = (kind == "cli")
	local tun_prefix = is_client and "cli" or "srv"

	-- enabled (toggle)
	local o_enabled = s:option(Flag, "enabled", translate("Enabled"))
	o_enabled.default = "0"
	o_enabled.rmempty = false

	-- ── local_port ────────────────────────────────────────────────────────
	local o_port = s:option(Value, "local_port", translate("Local Port"))
	o_port.rmempty = false
	if is_client then
		o_port.placeholder = "4568"
		o_port.description = translate("Port (binds 127.0.0.1) or IP:Port")
	else
		o_port.datatype    = "port"
		o_port.placeholder = "4567"
	end

	function o_port.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			fv = next_free_port(section, 4567)
		end
		return fv
	end
	function o_port.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			return next_free_port(section, 4567)
		end
		return v
	end
	function o_port.validate(self, value, section)
		if not value or value == "" then
			return nil, translate("Local port is required")
		end
		if is_client then
			if not is_valid_port(value) and not is_valid_ipv4_port(value) then
				return nil, translate("Invalid local port. Expected Port (1-65535) or IP:Port")
			end
		else
			if not is_valid_port(value) then
				return nil, translate("Invalid port number (1-65535)")
			end
		end
		local err = find_conflict("local_port", value, section, "local_port", extract_port,
			function(stype)
				return function(v) return is_valid_listen_for_type(v, stype) end
			end)
		if err then return nil, err end
		return value
	end

	-- ── remote_addr ───────────────────────────────────────────────────────
	local o_remote = s:option(Value, "remote_addr", translate("Remote Address"))
	o_remote.rmempty     = false
	o_remote.placeholder = is_client and "203.0.113.1:4567" or "127.0.0.1:4568"
	function o_remote.validate(self, value, section)
		if not value or value == "" then
			return nil, translate("Remote address is required (IP:Port)")
		end
		if not is_valid_ipv4_port(value) then
			return nil, translate("Invalid format. Expected IP:Port (e.g. 203.0.113.1:4567)")
		end
		return value
	end

	-- ── tun_name ──────────────────────────────────────────────────────────
	local o_tun = s:option(Value, "tun_name", translate("TUN Interface Name"))
	o_tun.rmempty     = false
	o_tun.placeholder = "phan-" .. tun_prefix .. "0"

	function o_tun.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			fv = next_free_tun(section, tun_prefix)
		end
		return fv
	end
	function o_tun.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			return next_free_tun(section, tun_prefix)
		end
		return v
	end
	function o_tun.validate(self, value, section)
		if not value or value == "" then
			return nil, translate("TUN interface name is required")
		end
		if not value:match("^phan%-") then
			return nil, translate("TUN name must start with 'phan-'")
		end
		if #value > 15 then
			return nil, translate("TUN name must not exceed 15 characters (Linux kernel limit)")
		end
		if not is_valid_tun_name(value) then
			return nil, translate("TUN name may only contain letters, digits, '-' and '_'")
		end
		local err = find_conflict("tun_name", value, section, "tun_name", nil,
			function() return is_valid_tun_name end)
		if err then return nil, err end
		return value
	end

	-- ── tun_local ─────────────────────────────────────────────────────────
	local o_tun_local = s:option(Value, "tun_local", translate("TUN Local IP"))
	o_tun_local.datatype    = "ip4addr"
	o_tun_local.rmempty     = false
	o_tun_local.placeholder = "192.168.201.1"

	function o_tun_local.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			fv = (next_free_subnet(section, 201))
		end
		return fv
	end
	function o_tun_local.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			local local_ip, _ = next_free_subnet(section, 201)
			return local_ip
		end
		return v
	end
	function o_tun_local.validate(self, value, section)
		if not value or value == "" or not is_valid_ipv4(value) then
			return nil, translate("Invalid IPv4 address")
		end
		local same_peer = get_effective_value(section, "tun_peer", nil, is_valid_ipv4)
		if same_peer and same_peer == value then
			return nil, translate("TUN Local IP and TUN Peer IP must be different")
		end
		local err = find_conflict({ "tun_local", "tun_peer" }, value, section, "tun_local", nil,
			function() return is_valid_ipv4 end)
		if err then return nil, err end
		return value
	end

	-- ── tun_peer ──────────────────────────────────────────────────────────
	local o_tun_peer = s:option(Value, "tun_peer", translate("TUN Peer IP"))
	o_tun_peer.datatype    = "ip4addr"
	o_tun_peer.rmempty     = false
	o_tun_peer.placeholder = "192.168.201.2"

	function o_tun_peer.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			local _, peer_ip = next_free_subnet(section, 201)
			fv = peer_ip
		end
		return fv
	end
	function o_tun_peer.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			local _, peer_ip = next_free_subnet(section, 201)
			return peer_ip
		end
		return v
	end
	function o_tun_peer.validate(self, value, section)
		if not value or value == "" or not is_valid_ipv4(value) then
			return nil, translate("Invalid IPv4 address")
		end
		local same_local = get_effective_value(section, "tun_local", nil, is_valid_ipv4)
		if same_local and same_local == value then
			return nil, translate("TUN Local IP and TUN Peer IP must be different")
		end
		local err = find_conflict({ "tun_local", "tun_peer" }, value, section, "tun_peer", nil,
			function() return is_valid_ipv4 end)
		if err then return nil, err end
		return value
	end

	-- ── threads (optional) ────────────────────────────────────────────────
	local o_threads = s:option(Value, "threads", translate("Worker Threads"))
	o_threads.datatype    = "and(uinteger,min(1))"
	o_threads.rmempty     = true
	o_threads.placeholder = translate("auto")
	o_threads.description = translate("Leave empty to use all CPU cores")
	function o_threads.validate(self, value, section)
		if not value or value == "" then return "" end
		if not value:match("^%d+$") or tonumber(value) < 1 then
			return nil, translate("Worker threads must be a positive integer (>= 1)")
		end
		return value
	end
end

local function create_instance(self, section, prefix)
	local target = section
	if not target or target == "" then
		target = next_free_section(prefix)
	end
	local stat = AbstractSection.create(self, target)
	if not stat then
		return nil
	end
	local created = (type(stat) == "string" and stat ~= "") and stat or target
	if created then
		m._alloc.section[created] = true
		if self.map.uci:get("phantun", created, "enabled") == nil then
			self.map.uci:set("phantun", created, "enabled", "0")
		end
		local tun_local, tun_peer = next_free_subnet(created, 201)
		self.map.uci:set("phantun", created, "local_port", next_free_port(created, 4567))
		self.map.uci:set("phantun", created, "tun_name",   next_free_tun(created, prefix))
		self.map.uci:set("phantun", created, "tun_local",  tun_local)
		self.map.uci:set("phantun", created, "tun_peer",   tun_peer)
	end
	return created
end

-- ============================================================================
-- Server section
-- ============================================================================
sv_section = m:section(TypedSection, "server",
	translate("Server Instances"),
	translate("Each row is an independent phantun-server process."))
sv_section.template  = "cbi/tblsection"
sv_section.addremove = true
sv_section.anonymous = true
sv_section.extedit   = false

add_common_fields(sv_section, "srv")

function sv_section.create(self, section, origin)
	return create_instance(self, section, "srv")
end

-- ============================================================================
-- Client section
-- ============================================================================
cl_section = m:section(TypedSection, "client",
	translate("Client Instances"),
	translate("Each row is an independent phantun-client process."))
cl_section.template  = "cbi/tblsection"
cl_section.addremove = true
cl_section.anonymous = true
cl_section.extedit   = false

add_common_fields(cl_section, "cli")

function cl_section.create(self, section, origin)
	return create_instance(self, section, "cli")
end

-- ============================================================================
-- Post-save / Post-commit / Post-apply hooks:
-- /etc/init.d/phantun uses USE_PROCD=1 with procd_add_reload_trigger "phantun"
-- (so /etc/init.d/ucitrack skips it). When phantun is already registered in
-- procd, LuCI's uci.apply -> reload_config fires a single reload cleanly.
--
-- If phantun has never been started or was manually stopped (not present in
-- ubus service list):
--   1. In on_after_save (triggered by BOTH "Save" + top-bar "Save & Apply"
--      and direct "Save & Apply"), register a trigger-only procd entry via
--      `register_trigger` (using `procd_close_service "add"`) without starting
--      instances yet. When LuCI later runs uci.apply -> reload_config, procd
--      invokes reload exactly once.
--   2. In on_after_commit (invoked even in luci-compat's default deferred mode
--      apply_on_parse == nil BEFORE frontend XHR uci.apply commits to disk,
--      where on_after_apply is never called by upstream cbi.lua), never start
--      a background reload; only retry the idempotent `register_trigger` once
--      if procd still has no entry.
--   3. In on_after_apply (invoked ONLY in synchronous apply_on_parse == false
--      or true modes after uci:apply completes), fall back to a single
--      asynchronous background reload (with </dev/null >/dev/null 2>&1) if
--      procd still has no entry.
-- ============================================================================
local function is_service_registered()
	return luci.sys.call(
		"ubus call service list '{\"name\":\"phantun\"}' 2>/dev/null | grep -q '\"phantun\"'"
	) == 0
end

local function ensure_trigger_registered()
	if luci and luci.sys and luci.sys.call then
		if not is_service_registered() then
			luci.sys.call("/etc/init.d/phantun register_trigger </dev/null >/dev/null 2>&1")
		end
	end
end

function m.on_after_save(self)
	ensure_trigger_registered()
end

function m.on_after_commit(self)
	ensure_trigger_registered()
end

function m.on_after_apply(self)
	if luci and luci.sys and luci.sys.call then
		if not is_service_registered() then
			luci.sys.call("/etc/init.d/phantun reload </dev/null >/dev/null 2>&1 &")
		end
	end
end

return m
