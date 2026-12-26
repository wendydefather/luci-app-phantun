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
# NOTE on UCI commit scope: OpenWrt's 'uci commit firewall' commits all staged
# delta under the 'firewall' package. To minimize impact on unrelated staged
# firewall edits, _fw4_insert and _fw4_flush are idempotent and skip both
# 'uci commit firewall' and '/etc/init.d/firewall restart' when the desired
# state is already active.
#
# NOTE on NAT: this helper only permits INPUT/OUTPUT/FORWARD traffic on
# phan-* TUN interfaces. Phantun deployments typically also require NAT
# rules (DNAT on the server for incoming TCP -> tun_peer, or MASQUERADE on
# the client for outgoing traffic from the TUN subnet); configure those in
# /etc/config/firewall (redirects / masquerading) as needed.

PREFIX="phan-"
CHAIN_COMMENT="phantun"
FW_ZONE="phantun"
SYS_NET_DIR="${PHANTUN_SYS_NET_DIR:-/sys/class/net}"
FW_INIT_SCRIPT="${PHANTUN_FW_INIT:-/etc/init.d/firewall}"
NFTABLES_D_DIR="${PHANTUN_NFTABLES_D:-/etc/nftables.d}"
RUN_DIR="${PHANTUN_RUN_DIR:-/var/run}"
FW_LOCK_FILE="${PHANTUN_FW_LOCK_FILE:-${RUN_DIR}/phantun-fw.lock}"

# Serialize insert/flush with an independent flock (FD 9) so concurrent calls
# (e.g. background legacy iptables waiter vs stop_service) never interleave.
_with_fw_lock() {
	if [ "${PHANTUN_FW_LOCKED:-0}" = "1" ] || ! command -v flock >/dev/null 2>&1; then
		"$@"
		return $?
	fi
	mkdir -p "$(dirname "$FW_LOCK_FILE")" 2>/dev/null || true
	(
		flock 9 || exit 1
		export PHANTUN_FW_LOCKED=1
		"$@"
	) 9>"$FW_LOCK_FILE"
}

# ── iptables path (legacy, non-fw4 systems) ─────────────────────────────────
_ipt_insert() {
	local p iface rc=0
	for p in "${SYS_NET_DIR}/${PREFIX}"?*; do
		[ -e "$p" ] || continue
		iface="${p##*/}"
		[ -n "$iface" ] || continue
		iptables -w -C FORWARD -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || \
			iptables -w -I FORWARD -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT || rc=1
		iptables -w -C FORWARD -o "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || \
			iptables -w -I FORWARD -o "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT || rc=1
		iptables -w -C INPUT -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || \
			iptables -w -I INPUT -i "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT || rc=1
		iptables -w -C OUTPUT -o "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || \
			iptables -w -I OUTPUT -o "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT || rc=1
	done
	return "$rc"
}

_ipt_flush() {
	# Safely remove only rules managed by this helper across FORWARD, INPUT,
	# and OUTPUT. Parse quoted tokens explicitly so multi-word comments (e.g.
	# --comment "my phantun rule"), unclosed quotes, non-phan-* interfaces, or
	# custom rules matching both -i and -o are never misparsed or deleted.
	local chain dir iface
	for chain in FORWARD INPUT OUTPUT; do
		iptables -w -S "$chain" 2>/dev/null | awk -v target="$CHAIN_COMMENT" -v expected_chain="$chain" -v prefix="$PREFIX" '
			function tokenize(line, out,    i, n, ch, inq, tok, cnt) {
				cnt = 0; tok = ""; inq = 0; n = length(line)
				for (i = 1; i <= n; i++) {
					ch = substr(line, i, 1)
					if (inq) {
						if (ch == "\"") {
							inq = 0
						} else {
							tok = tok ch
						}
					} else if (ch == "\"") {
						inq = 1
					} else if (ch == " " || ch == "\t") {
						if (tok != "") {
							out[++cnt] = tok
							tok = ""
						}
					} else {
						tok = tok ch
					}
				}
				if (inq) return -1
				if (tok != "") out[++cnt] = tok
				return cnt
			}
			{
				ntok = tokenize($0, t)
				if (ntok != 10) next
				if (t[1] != "-A" || t[2] != expected_chain) next
				if (t[3] != "-i" && t[3] != "-o") next
				if (substr(t[4], 1, length(prefix)) != prefix || length(t[4]) <= length(prefix)) next
				if (t[5] != "-m" || t[6] != "comment" || t[7] != "--comment") next
				if (t[8] != target) next
				if (t[9] != "-j" || t[10] != "ACCEPT") next
				print t[3], t[4]
			}
		' | while read -r dir iface; do
			[ -n "$dir" ] && [ -n "$iface" ] || continue
			iptables -w -D "$chain" "$dir" "$iface" -m comment --comment "$CHAIN_COMMENT" -j ACCEPT 2>/dev/null || true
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
	if ! "$FW_INIT_SCRIPT" restart 9>&-; then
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
	# Commits the firewall UCI package (only reached when state actually changed).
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
	command -v nft >/dev/null 2>&1 && [ -d "$NFTABLES_D_DIR" ]
}

case "$1" in
	insert)
		if _use_fw4; then
			_with_fw_lock _fw4_insert
		else
			_with_fw_lock _ipt_insert
		fi
		;;
	flush)
		if _use_fw4; then
			_with_fw_lock _fw4_flush
		else
			_with_fw_lock _ipt_flush
		fi
		;;
	*)
		echo "Usage: $0 {insert|flush}"
		exit 1
		;;
esac
