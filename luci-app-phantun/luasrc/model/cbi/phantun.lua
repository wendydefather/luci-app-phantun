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

-- ============================================================================
-- Auto-fill helpers
-- Defined before add_common_fields so they can be closed-over inside cfgvalue
-- and formvalue overrides.
-- ============================================================================

-- Scan a UCI cursor into the `used` table (set-table: value → true).
local function scan_cursor(c, used, field)
	c:foreach("phantun", "server", function(s)
		if s[field] then used[s[field]] = true end
	end)
	c:foreach("phantun", "client", function(s)
		if s[field] then used[s[field]] = true end
	end)
end

-- Collect all values currently used for `field` across every server + client.
--
-- Strategy (union of two sources):
--   1. m.uci  – the map's own cursor; during the PARSE phase this cursor also
--               holds pending in-memory writes from already-processed rows, so
--               it is the authoritative source during form submission.
--   2. raw UCI cursor with delta=/tmp/.uci – reads both committed (/etc/config)
--               and staged (/tmp/.uci) changes from disk, covering the RENDER
--               phase when m.uci only sees committed values.
-- Together they cover every scenario without depending on luci.model.uci API
-- availability across different LuCI versions.
local function collect_used(field)
	local used = {}

	-- Source 1: map's cursor (committed + pending in-memory during parse)
	scan_cursor(m.uci, used, field)

	-- Source 2: raw uci cursor with staged delta (committed + staged on disk)
	pcall(function()
		local raw = require("uci")
		local cs  = raw.cursor("/etc/config", "/tmp/.uci")
		if cs then scan_cursor(cs, used, field) end
	end)

	return used
end

-- Find the smallest port >= base that is not in the used set.
local function next_free_port(base)
	local used = collect_used("local_port")
	local p = base
	while used[tostring(p)] do p = p + 1 end
	return tostring(p)
end

-- Find the first name phan-<prefix><N> (N = 0, 1, 2, ...) not in the used set.
local function next_free_tun(prefix)
	local used = collect_used("tun_name")
	local n = 0
	while used["phan-" .. prefix .. n] do n = n + 1 end
	return "phan-" .. prefix .. n
end

-- Per-render cache for next_free_subnet so that tun_local and tun_peer
-- cfgvalue/formvalue calls always receive a consistent, paired result and we
-- avoid redundant UCI traversals within the same HTTP request.
local _subnet_cache = {}

-- Find the first subnet 192.168.<third>.0/24 whose .1 and .2 addresses are
-- both unused (checked across tun_local and tun_peer).
-- Searches sequentially from `base`, wraps around to 1 when exceeding 254.
-- Results are cached per base value for the lifetime of this page render.
local function next_free_subnet(base)
	if _subnet_cache[base] then
		return _subnet_cache[base][1], _subnet_cache[base][2]
	end
	local used_local = collect_used("tun_local")
	local used_peer  = collect_used("tun_peer")
	local third = base
	local checked = 0
	while checked < 254 do
		if third > 254 then third = 1 end  -- wrap around, skip 0 and 255
		local local_ip = "192.168." .. third .. ".1"
		local peer_ip  = "192.168." .. third .. ".2"
		if not used_local[local_ip] and not used_peer[local_ip]
		   and not used_local[peer_ip] and not used_peer[peer_ip] then
			_subnet_cache[base] = { local_ip, peer_ip }
			return local_ip, peer_ip
		end
		third   = third + 1
		checked = checked + 1
	end
	-- Exhausted (254 subnets all occupied) — fall back to base values
	local fb_local = "192.168." .. base .. ".1"
	local fb_peer  = "192.168." .. base .. ".2"
	_subnet_cache[base] = { fb_local, fb_peer }
	return fb_local, fb_peer
end

-- ============================================================================
-- Conflict detection helper
-- Checks that the given field value is unique across ALL server and client
-- instances, excluding the current section being edited.
--
-- Scans both m.uci and the staged cursor so staged-but-not-applied changes
-- are also considered (same dual-source strategy as collect_used).
--
-- Returns: nil (no conflict) | "conflict message" (conflict found)
-- ============================================================================
local function find_conflict(field, value, current_section)
	if value == nil or value == "" then return nil end

	local conflict = nil

	local function check_cursor(c)
		if conflict then return end
		c:foreach("phantun", "server", function(s)
			if conflict then return end
			if s[".name"] == current_section then return end
			if s[field] == value then
				conflict = translatef("Conflict: [%s] is already used by server instance '%s'",
					field, s[".name"])
			end
		end)
		c:foreach("phantun", "client", function(s)
			if conflict then return end
			if s[".name"] == current_section then return end
			if s[field] == value then
				conflict = translatef("Conflict: [%s] is already used by client instance '%s'",
					field, s[".name"])
			end
		end)
	end

	-- Source 1: map's cursor
	check_cursor(m.uci)

	-- Source 2: staged cursor (if not already conflicting)
	if not conflict then
		pcall(function()
			local raw = require("uci")
			local cs  = raw.cursor("/etc/config", "/tmp/.uci")
			if cs then check_cursor(cs) end
		end)
	end

	return conflict
end

-- ============================================================================
-- Reusable helper: attach common fields to a TypedSection.
-- kind: "srv" for server instances, "cli" for client instances.
--       Controls the TUN name prefix (phan-srv0 / phan-cli0).
--
-- Each auto-fill field has TWO overrides:
--   formvalue – fires during form PARSE; writes computed default to the UCI
--               pending cursor so Map:save() commits it to staged storage.
--               This is the primary mechanism that actually persists the value.
--   cfgvalue  – fires during page RENDER; safety net that shows the correct
--               default even if the pending value wasn't visible yet.
-- ============================================================================
local function add_common_fields(s, kind)
	local tun_prefix = (kind == "cli") and "cli" or "srv"

	-- enabled (toggle)
	local o_enabled = s:option(Flag, "enabled", translate("Enabled"))
	o_enabled.default = "0"
	o_enabled.rmempty = false

	-- ── local_port ────────────────────────────────────────────────────────
	local o_port = s:option(Value, "local_port", translate("Local Port"))
	o_port.datatype  = "port"
	o_port.rmempty   = false
	o_port.placeholder = "4567"

	-- formvalue: called during parse; compute + return a free port so it gets
	-- validated and written to UCI before Map:save().
	function o_port.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			fv = next_free_port(4567)
		end
		return fv
	end
	-- cfgvalue: safety net for render phase.
	function o_port.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			return next_free_port(4567)
		end
		return v
	end
	function o_port.validate(self, value, section)
		if not value or value == "" then
			return nil, translate("Local port is required")
		end
		local err = find_conflict("local_port", value, section)
		if err then return nil, err end
		return value
	end

	-- ── remote_addr ───────────────────────────────────────────────────────
	-- No auto-fill: the remote server address must be supplied by the user.
	local o_remote = s:option(Value, "remote_addr", translate("Remote Address"),
		translate("Format: <code>IP:Port</code>"))
	o_remote.rmempty = false
	o_remote.placeholder = "203.0.113.1:4567"
	function o_remote.validate(self, value, section)
		if not value or value == "" then
			return nil, translate("Remote address is required (IP:Port)")
		end
		if not value:match("^%d+%.%d+%.%d+%.%d+:%d+$") then
			return nil, translate("Invalid format. Expected IP:Port (e.g. 203.0.113.1:4567)")
		end
		return value
	end

	-- ── tun_name ──────────────────────────────────────────────────────────
	local o_tun = s:option(Value, "tun_name", translate("TUN Interface Name"),
		translate("Must start with <code>phan-</code>"))
	o_tun.rmempty   = false
	o_tun.placeholder = "phan-" .. tun_prefix .. "0"

	function o_tun.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			fv = next_free_tun(tun_prefix)
		end
		return fv
	end
	function o_tun.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			return next_free_tun(tun_prefix)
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
		local err = find_conflict("tun_name", value, section)
		if err then return nil, err end
		return value
	end

	-- ── tun_local ─────────────────────────────────────────────────────────
	local o_tun_local = s:option(Value, "tun_local", translate("TUN Local IP"))
	o_tun_local.datatype  = "ip4addr"
	o_tun_local.rmempty   = false
	o_tun_local.placeholder = "192.168.201.1"

	function o_tun_local.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			fv = (next_free_subnet(201))  -- first return value
		end
		return fv
	end
	function o_tun_local.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			local local_ip, _ = next_free_subnet(201)
			return local_ip
		end
		return v
	end
	function o_tun_local.validate(self, value, section)
		local err = find_conflict("tun_local", value, section)
		if err then return nil, err end
		return value
	end

	-- ── tun_peer ──────────────────────────────────────────────────────────
	local o_tun_peer = s:option(Value, "tun_peer", translate("TUN Peer IP"))
	o_tun_peer.datatype  = "ip4addr"
	o_tun_peer.rmempty   = false
	o_tun_peer.placeholder = "192.168.201.2"

	function o_tun_peer.formvalue(self, section)
		local fv = luci.http.formvalue(self:cbid(section))
		if (not fv or fv == "") and not self.map:get(section, self.option) then
			local _, peer_ip = next_free_subnet(201)
			fv = peer_ip
		end
		return fv
	end
	function o_tun_peer.cfgvalue(self, section)
		local v = self.map:get(section, self.option)
		if not v or v == "" then
			local _, peer_ip = next_free_subnet(201)
			return peer_ip
		end
		return v
	end
	function o_tun_peer.validate(self, value, section)
		local err = find_conflict("tun_peer", value, section)
		if err then return nil, err end
		return value
	end

	-- ── threads (optional) ────────────────────────────────────────────────
	local o_threads = s:option(Value, "threads", translate("Worker Threads"),
		translate("Leave empty to use all CPU cores"))
	o_threads.datatype = "uinteger"
	o_threads.rmempty  = true
	o_threads.placeholder = translate("auto")

end

-- ============================================================================
-- Server section
-- ============================================================================
sv_section = m:section(TypedSection, "server",
	translate("Server Instances"),
	translate("Each row is an independent phantun-server process."))
sv_section.template  = "cbi/tblsection"
sv_section.addremove = true
sv_section.anonymous = false
sv_section.extedit   = false

add_common_fields(sv_section, "srv")

-- create override: immediately write auto-fill values into the UCI pending
-- cursor when a new server section is created.  AbstractSection.create returns
-- true/false (not the section name), so we use the `section` argument directly.
function sv_section.create(self, section, origin)
	local stat = AbstractSection.create(self, section)  -- creates the section
	if stat and section then
		local tun_local, tun_peer = next_free_subnet(201)
		self.map.uci:set("phantun", section, "local_port", next_free_port(4567))
		self.map.uci:set("phantun", section, "tun_name",   next_free_tun("srv"))
		self.map.uci:set("phantun", section, "tun_local",  tun_local)
		self.map.uci:set("phantun", section, "tun_peer",   tun_peer)
	end
	return stat
end

-- ============================================================================
-- Client section
-- ============================================================================
cl_section = m:section(TypedSection, "client",
	translate("Client Instances"),
	translate("Each row is an independent phantun-client process."))
cl_section.template  = "cbi/tblsection"
cl_section.addremove = true
cl_section.anonymous = false
cl_section.extedit   = false

add_common_fields(cl_section, "cli")

-- create override: immediately write auto-fill values into the UCI pending
-- cursor when a new client section is created.  AbstractSection.create returns
-- true/false (not the section name), so we use the `section` argument directly.
function cl_section.create(self, section, origin)
	local stat = AbstractSection.create(self, section)  -- creates the section
	if stat and section then
		local tun_local, tun_peer = next_free_subnet(201)
		self.map.uci:set("phantun", section, "local_port", next_free_port(4567))
		self.map.uci:set("phantun", section, "tun_name",   next_free_tun("cli"))
		self.map.uci:set("phantun", section, "tun_local",  tun_local)
		self.map.uci:set("phantun", section, "tun_peer",   tun_peer)
	end
	return stat
end

-- ============================================================================
-- Post-save: reload the init service
-- ============================================================================
function m.on_after_commit(self)
	luci.sys.call("/etc/init.d/phantun reload >/dev/null 2>&1")
end

return m
