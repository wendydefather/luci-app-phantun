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
-- Conflict detection helper
-- Checks that the given field value is unique across ALL server and client
-- instances, excluding the current section being edited.
--
-- Returns: nil (no conflict) | "conflict message" (conflict found)
-- ============================================================================
local function find_conflict(field, value, current_section)
	if value == nil or value == "" then return nil end

	local conflict = nil

	-- Iterate server sections
	m.uci:foreach("phantun", "server", function(s)
		if conflict then return end
		if s[".name"] == current_section then return end
		if s[field] == value then
			conflict = translatef("Conflict: [%s] is already used by server instance '%s'",
				field, s[".name"])
		end
	end)

	-- Iterate client sections
	m.uci:foreach("phantun", "client", function(s)
		if conflict then return end
		if s[".name"] == current_section then return end
		if s[field] == value then
			conflict = translatef("Conflict: [%s] is already used by client instance '%s'",
				field, s[".name"])
		end
	end)

	return conflict
end

-- ============================================================================
-- Reusable helper: attach common fields to a TypedSection
-- ============================================================================
local function add_common_fields(s)

	-- enabled (toggle)
	local o_enabled = s:option(Flag, "enabled", translate("Enabled"))
	o_enabled.default = "0"
	o_enabled.rmempty = false

	-- local_port
	local o_port = s:option(Value, "local_port", translate("Local Port"))
	o_port.datatype  = "port"
	o_port.rmempty   = false
	o_port.placeholder = "4567"
	function o_port.validate(self, value, section)
		local err = find_conflict("local_port", value, section)
		if err then return nil, err end
		return value
	end

	-- remote_addr  (IP:Port)
	local o_remote = s:option(Value, "remote_addr", translate("Remote Address"),
		translate("Format: <code>IP:Port</code>"))
	o_remote.rmempty = false
	o_remote.placeholder = "203.0.113.1:4567"
	function o_remote.validate(self, value, section)
		-- Basic IP:Port pattern check
		if not value:match("^%d+%.%d+%.%d+%.%d+:%d+$") then
			return nil, translate("Invalid format. Expected IP:Port (e.g. 203.0.113.1:4567)")
		end
		return value
	end

	-- tun_name
	local o_tun = s:option(Value, "tun_name", translate("TUN Interface Name"),
		translate("Must start with <code>phan-</code>"))
	o_tun.rmempty   = false
	o_tun.placeholder = "phan-srv0"
	function o_tun.validate(self, value, section)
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

	-- tun_local
	local o_tun_local = s:option(Value, "tun_local", translate("TUN Local IP"))
	o_tun_local.datatype  = "ip4addr"
	o_tun_local.rmempty   = false
	o_tun_local.placeholder = "192.168.201.1"
	function o_tun_local.validate(self, value, section)
		local err = find_conflict("tun_local", value, section)
		if err then return nil, err end
		return value
	end

	-- tun_peer
	local o_tun_peer = s:option(Value, "tun_peer", translate("TUN Peer IP"))
	o_tun_peer.datatype  = "ip4addr"
	o_tun_peer.rmempty   = false
	o_tun_peer.placeholder = "192.168.201.2"
	function o_tun_peer.validate(self, value, section)
		local err = find_conflict("tun_peer", value, section)
		if err then return nil, err end
		return value
	end

	-- threads (optional)
	local o_threads = s:option(Value, "threads", translate("Worker Threads"),
		translate("Leave empty to use all CPU cores"))
	o_threads.datatype = "uinteger"
	o_threads.rmempty  = true
	o_threads.placeholder = translate("auto")

end

-- ============================================================================
-- Auto-fill helpers
-- Collect all values currently used by every server + client instance for the
-- given UCI field.  Returns a set-table: { value = true, ... }
-- ============================================================================
local function collect_used(field)
	local used = {}
	m.uci:foreach("phantun", "server", function(s)
		if s[field] then used[s[field]] = true end
	end)
	m.uci:foreach("phantun", "client", function(s)
		if s[field] then used[s[field]] = true end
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

-- Find the first name phan-<prefix><N> (N = 0, 1, 2, …) not in the used set.
local function next_free_tun(prefix)
	local used = collect_used("tun_name")
	local n = 0
	while used["phan-" .. prefix .. n] do n = n + 1 end
	return "phan-" .. prefix .. n
end

-- Find the first subnet 192.168.<third>.0/24 whose .1 and .2 addresses are
-- both unused (checked across tun_local and tun_peer).
-- Searches sequentially from `base`, wraps around to 1 when exceeding 254.
local function next_free_subnet(base)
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
			return local_ip, peer_ip
		end
		third = third + 1
		checked = checked + 1
	end
	-- Exhausted (254 subnets all occupied) — fall back to base values
	return "192.168." .. base .. ".1", "192.168." .. base .. ".2"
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

add_common_fields(sv_section)

-- Auto-fill defaults when a new server instance is created.
function sv_section.create(self, section)
	local name = TypedSection.create(self, section)
	local tun_local, tun_peer = next_free_subnet(201)
	m.uci:set("phantun", name, "local_port", next_free_port(4567))
	m.uci:set("phantun", name, "tun_name",   next_free_tun("srv"))
	m.uci:set("phantun", name, "tun_local",  tun_local)
	m.uci:set("phantun", name, "tun_peer",   tun_peer)
	return name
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

add_common_fields(cl_section)

-- Auto-fill defaults when a new client instance is created.
function cl_section.create(self, section)
	local name = TypedSection.create(self, section)
	local tun_local, tun_peer = next_free_subnet(201)
	m.uci:set("phantun", name, "local_port", next_free_port(4567))
	m.uci:set("phantun", name, "tun_name",   next_free_tun("cli"))
	m.uci:set("phantun", name, "tun_local",  tun_local)
	m.uci:set("phantun", name, "tun_peer",   tun_peer)
	return name
end

-- ============================================================================
-- Post-save: reload the init service
-- ============================================================================
function m.on_after_commit(self)
	luci.sys.call("/etc/init.d/phantun reload >/dev/null 2>&1")
end

return m
