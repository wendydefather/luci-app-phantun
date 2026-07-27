-- SPDX-License-Identifier: GPL-2.0-only
-- LuCI controller for phantun

module("luci.controller.phantun", package.seeall)

function index()
	if not nixio.fs.access("/etc/config/phantun") then
		return
	end

	local page = entry(
		{"admin", "services", "phantun"},
		cbi("phantun"),
		_("Phantun"),
		60
	)
	page.dependent = true
	page.acl_depends = { "luci-app-phantun" }
end
