#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# Phantun firewall helper
# Allows traffic on all TUN interfaces whose name starts with the agreed
# prefix (phan-).
#
# Usage:
#   firewall.sh insert   — add rules (called at service start)
#   firewall.sh flush    — remove rules (called at service stop)
#
# IMPORTANT (fw4 path): on OpenWrt/ImmortalWrt 22.03+ (fw4/nftables) we do
# NOT write into /etc/nftables.d/. Files there are included INSIDE fw4's
# own rendered 'table inet fw4', so a file that opens its own
# 'table inet fw4 { }' block (the old implementation) corrupts every
# subsequent firewall reload and silently freezes the whole firewall
# ruleset. Instead we manage a dedicated UCI firewall zone named
# 'phantun' whose network list tracks the existing phan-* interfaces.

PREFIX="phan-"
CHAIN_COMMENT="phantun"
FW_ZONE="phantun"

_get_phan_ifaces() {
	ip -o link show | awk -F': ' '{print $2}' | grep "^${PREFIX}"
}

# ── iptables path (legacy, non-fw4 systems) ─────────────────────────────────
_ipt_insert() {
	local iface
	for iface in $(_get_phan_ifaces); do
		iptables -C FORWARD -i "$iface" -j ACCEPT 2>/dev/null || \
			iptables -I FORWARD -i "$iface" -j ACCEPT -m comment --comment "$CHAIN_COMMENT"
		iptables -C FORWARD -o "$iface" -j ACCEPT 2>/dev/null || \
			iptables -I FORWARD -o "$iface" -j ACCEPT -m comment --comment "$CHAIN_COMMENT"
		iptables -C INPUT -i "$iface" -j ACCEPT 2>/dev/null || \
			iptables -I INPUT   -i "$iface" -j ACCEPT -m comment --comment "$CHAIN_COMMENT"
	done
}

_ipt_flush() {
	# Remove all rules tagged with our comment. Avoid eval (comment contains
	# a space); rebuild the -D invocation from the -A line instead.
	iptables-save | grep -- "--comment $CHAIN_COMMENT" | \
	while IFS= read -r rule; do
		rest=${rule#-A }
		iptables -D $rest 2>/dev/null || true
	done
}

# ── nftables/fw4 path ───────────────────────────────────────────────────────
# Find the index of the UCI zone named $FW_ZONE; empty if none.
_fw4_zone_index() {
	local i
	for i in 0 1 2 3 4 5 6 7; do
		[ "$(uci -q get firewall.@zone[$i].name 2>/dev/null)" = "$FW_ZONE" ] && \
		{ echo "$i"; return 0; }
	done
	return 1
}

_fw4_reload() {
	# $1 = "expect"  -> zone must exist in live ruleset (insert path)
	# $1 = "absent"  -> zone must NOT exist (flush path)
	# Never swallow errors: a failed reload means the running ruleset is
	# stale and must be surfaced (last night's one-way-ping incident).
	if ! /etc/init.d/firewall restart; then
		logger -t phantun -p daemon.err \
			"firewall restart FAILED after phantun zone change — running ruleset is stale, check /etc/config/firewall"
		return 1
	fi
	case "$1" in
		expect)
			# If no phan-* interface exists yet, fw4 renders no per-zone
			# chains — that is not an error.
			if [ -z "$(_get_phan_ifaces)" ]; then
				logger -t phantun -p daemon.warn \
					"phantun zone has no phan-* interfaces yet; rerun firewall.sh insert after instances start"
				return 0
			fi
			if ! nft list table inet fw4 2>/dev/null | grep -q "input_$FW_ZONE"; then
				logger -t phantun -p daemon.err \
					"firewall restarted but $FW_ZONE zone not found in live nft ruleset"
				return 1
			fi
			;;
		absent)
			if nft list table inet fw4 2>/dev/null | grep -q "input_$FW_ZONE"; then
				logger -t phantun -p daemon.err \
					"$FW_ZONE zone still present in live nft ruleset after flush"
				return 1
			fi
			;;
	esac
	return 0
}

_fw4_insert() {
	local zi iface
	zi=$(_fw4_zone_index)
	if [ -z "$zi" ]; then
		uci add firewall zone >/dev/null
		# The new section is appended WITHOUT a name, so _fw4_zone_index
		# cannot find it yet. It is the section with the highest existing
		# index; find it by section existence (uci get @zone[N] prints the
		# section type, nothing for missing sections with -q).
		zi=-1
		for i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
			[ -n "$(uci -q get "firewall.@zone[$i]" 2>/dev/null)" ] && zi=$i
		done
		if [ "$zi" -lt 0 ]; then
			logger -t phantun -p daemon.err "could not locate newly added phantun zone"
			return 1
		fi
	fi

	uci set firewall.@zone[$zi].name="$FW_ZONE"
	uci set firewall.@zone[$zi].input='ACCEPT'
	uci set firewall.@zone[$zi].output='ACCEPT'
	uci set firewall.@zone[$zi].forward='ACCEPT'

	# Sync zone network list with currently existing phan-* interfaces.
	# Drop stale entries, add current ones (idempotent).
	uci -q delete firewall.@zone[$zi].network
	for iface in $(_get_phan_ifaces); do
		uci add_list firewall.@zone[$zi].network="$iface"
	done
	uci commit firewall

	_fw4_reload expect
}

_fw4_flush() {
	local zi
	zi=$(_fw4_zone_index)
	[ -z "$zi" ] && return 0

	uci delete "firewall.@zone[$zi]"
	uci commit firewall
	_fw4_reload absent
}

# ── Dispatch ────────────────────────────────────────────────────────────────
_use_fw4() {
	command -v nft >/dev/null 2>&1 && [ -d /etc/nftables.d ]
}

case "$1" in
	insert)
		if _use_fw4; then
			_fw4_insert
		else
			_ipt_insert
		fi
		;;
	flush)
		if _use_fw4; then
			_fw4_flush
		else
			_ipt_flush
		fi
		;;
	*)
		echo "Usage: $0 {insert|flush}"
		exit 1
		;;
esac
