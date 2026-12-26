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
# 'table inet fw4 { }' block corrupts every subsequent firewall reload.
# Instead we manage a dedicated named UCI firewall zone ('firewall.phantun')
# using 'list device phan-*' (matching kernel device names directly rather
# than UCI network names).
#
# NOTE on NAT: this helper only permits INPUT/OUTPUT/FORWARD traffic on
# phan-* TUN interfaces. Phantun deployments typically also require NAT
# rules (DNAT on the server for incoming TCP -> tun_peer, or MASQUERADE on
# the client for outgoing traffic from the TUN subnet); configure those in
# /etc/config/firewall (redirects / masquerading) as needed.

PREFIX="phan-"
CHAIN_COMMENT="phantun"
FW_ZONE="phantun"

# Enumerate existing phan-* kernel network devices via sysfs (no ip -o needed).
_get_phan_ifaces() {
	local p name
	for p in /sys/class/net/"${PREFIX}"*; do
		[ -e "$p" ] || continue
		name="${p##*/}"
		printf '%s\n' "$name"
	done
}

# ── iptables path (legacy, non-fw4 systems) ─────────────────────────────────
_ipt_insert() {
	local iface
	_get_phan_ifaces | while IFS= read -r iface; do
		[ -n "$iface" ] || continue
		iptables -C FORWARD -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || \
			iptables -I FORWARD -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT
		iptables -C FORWARD -o "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || \
			iptables -I FORWARD -o "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT
		iptables -C INPUT -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || \
			iptables -I INPUT -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT
	done
}

_ipt_flush() {
	# Safely remove only rules whose --comment value matches $CHAIN_COMMENT
	# exactly, avoiding unquoted word-splitting on iptables-save output.
	local chain dir iface
	for chain in FORWARD INPUT; do
		iptables -S "$chain" 2>/dev/null | awk -v target="$CHAIN_COMMENT" '
			$1 == "-A" {
				dir = ""; iface = ""; comment_ok = 0
				for (i = 3; i <= NF; i++) {
					if (($i == "-i" || $i == "-o") && i + 1 <= NF) {
						dir = $i
						iface = $(i + 1)
					}
					if ($i == "--comment" && i + 1 <= NF) {
						val = $(i + 1)
						gsub(/^"|"$/, "", val)
						if (val == target) {
							comment_ok = 1
						}
					}
				}
				if (comment_ok && dir != "" && iface != "") {
					print dir, iface
				}
			}
		' | while read -r dir iface; do
			[ -n "$dir" ] && [ -n "$iface" ] || continue
			iptables -D "$chain" "$dir" "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || true
		done
	done
}

# ── nftables/fw4 path ───────────────────────────────────────────────────────
# Remove any legacy unnamed firewall zones whose name equals $FW_ZONE so
# upgrades from older releases do not leave duplicate zones behind.
_fw4_cleanup_legacy_zones() {
	local changed=0
	local sec
	# Iterate in reverse order when deleting anonymous @zone[N] indices.
	for sec in $(uci show firewall 2>/dev/null | awk -F'[.=]' -v z="$FW_ZONE" '
		$1 == "firewall" && $2 ~ /^@zone\[[0-9]+\]$/ && $3 == "name" {
			val = $4
			gsub(/^'\''|'\''$/, "", val)
			if (val == z) print $2
		}
	' | awk '{ lines[NR] = $0 } END { for (i = NR; i >= 1; i--) print lines[i] }'); do
		uci -q delete "firewall.${sec}" && changed=1
	done
	return "$changed"
}

_fw4_live_has_zone() {
	nft list table inet fw4 2>/dev/null | grep -Eq "chain input_${FW_ZONE}[[:space:]]*\{"
}

_fw4_reload() {
	# $1 = "expect"  -> zone must exist in live ruleset (insert path)
	# $1 = "absent"  -> zone must NOT exist (flush path)
	if ! /etc/init.d/firewall restart; then
		logger -t phantun -p daemon.err \
			"firewall restart FAILED after phantun zone change — running ruleset is stale, check /etc/config/firewall"
		return 1
	fi
	case "$1" in
		expect)
			if ! _fw4_live_has_zone; then
				logger -t phantun -p daemon.err \
					"firewall restarted but $FW_ZONE zone not found in live nft ruleset"
				return 1
			fi
			;;
		absent)
			if _fw4_live_has_zone; then
				logger -t phantun -p daemon.err \
					"$FW_ZONE zone still present in live nft ruleset after flush"
				return 1
			fi
			;;
	esac
	return 0
}

_fw4_insert() {
	local legacy_cleaned=0
	_fw4_cleanup_legacy_zones || legacy_cleaned=1

	local cur_type cur_name cur_in cur_out cur_fwd cur_dev cur_net
	cur_type=$(uci -q get "firewall.${FW_ZONE}" 2>/dev/null || true)
	cur_name=$(uci -q get "firewall.${FW_ZONE}.name" 2>/dev/null || true)
	cur_in=$(uci -q get "firewall.${FW_ZONE}.input" 2>/dev/null || true)
	cur_out=$(uci -q get "firewall.${FW_ZONE}.output" 2>/dev/null || true)
	cur_fwd=$(uci -q get "firewall.${FW_ZONE}.forward" 2>/dev/null || true)
	cur_dev=$(uci -q get "firewall.${FW_ZONE}.device" 2>/dev/null || true)
	cur_net=$(uci -q get "firewall.${FW_ZONE}.network" 2>/dev/null || true)

	if [ "$legacy_cleaned" = "0" ] && \
	   [ "$cur_type" = "zone" ] && \
	   [ "$cur_name" = "$FW_ZONE" ] && \
	   [ "$cur_in" = "ACCEPT" ] && \
	   [ "$cur_out" = "ACCEPT" ] && \
	   [ "$cur_fwd" = "ACCEPT" ] && \
	   [ "$cur_dev" = "${PREFIX}*" ] && \
	   [ -z "$cur_net" ] && \
	   _fw4_live_has_zone; then
		return 0
	fi

	# Use a named UCI section (firewall.phantun=zone) and match kernel TUN
	# devices via 'list device phan-*' so fw4 binds directly to phan-* devices
	# without needing /etc/config/network entries or index guessing.
	uci set "firewall.${FW_ZONE}=zone"
	uci set "firewall.${FW_ZONE}.name=${FW_ZONE}"
	uci set "firewall.${FW_ZONE}.input=ACCEPT"
	uci set "firewall.${FW_ZONE}.output=ACCEPT"
	uci set "firewall.${FW_ZONE}.forward=ACCEPT"
	uci -q delete "firewall.${FW_ZONE}.network"
	uci -q delete "firewall.${FW_ZONE}.device"
	uci add_list "firewall.${FW_ZONE}.device=${PREFIX}*"
	uci commit firewall

	_fw4_reload expect
}

_fw4_flush() {
	local changed=0
	_fw4_cleanup_legacy_zones || changed=1

	if [ -n "$(uci -q get "firewall.${FW_ZONE}" 2>/dev/null)" ]; then
		uci delete "firewall.${FW_ZONE}"
		changed=1
	fi

	if [ "$changed" = "0" ] && ! _fw4_live_has_zone; then
		return 0
	fi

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
