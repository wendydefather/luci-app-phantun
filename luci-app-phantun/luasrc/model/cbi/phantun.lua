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

-- ============================================================================
-- Post-save: reload the init service
-- ============================================================================
function m.on_after_commit(self)
	luci.sys.call("/etc/init.d/phantun reload >/dev/null 2>&1")
end

return m
