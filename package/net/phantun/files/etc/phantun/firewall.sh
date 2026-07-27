#!/bin/sh
# SPDX-License-Identifier: GPL-2.0-only
# Phantun firewall helper
# Inserts/flushes iptables or nftables rules to allow traffic on all TUN
# interfaces whose name starts with the agreed prefix (phan-).
#
# Usage:
#   firewall.sh insert   — add rules (called at service start)
#   firewall.sh flush    — remove rules (called at service stop)

PREFIX="phan-"
CHAIN_COMMENT="phantun"

_get_phan_ifaces() {
	ip -o link show | awk -F': ' '{print $2}' | grep "^${PREFIX}"
}

# ── iptables path ─────────────────────────────────────────────────────────────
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
	# Remove all rules tagged with our comment
	iptables-save | grep -- "--comment $CHAIN_COMMENT" | sed 's/^-A /-D /' | \
		while IFS= read -r rule; do
			eval iptables "$rule" 2>/dev/null || true
		done
}

# ── nftables/fw4 path ─────────────────────────────────────────────────────────
_nft_insert() {
	# fw4 on OpenWrt 22.03+ uses the 'fw4' table.
	# We add a persistent rule file that fw4 will pick up on reload.
	local nft_include="/etc/nftables.d/99-phantun.nft"
	cat > "$nft_include" <<EOF
# Phantun — allow traffic on phan-* TUN interfaces
table inet fw4 {
    chain forward {
        iifname "${PREFIX}*" accept comment "phantun"
        oifname "${PREFIX}*" accept comment "phantun"
    }
    chain input {
        iifname "${PREFIX}*" accept comment "phantun"
    }
}
EOF
	# Apply immediately if fw4 is running
	command -v fw4 >/dev/null 2>&1 && fw4 reload 2>/dev/null || true
}

_nft_flush() {
	local nft_include="/etc/nftables.d/99-phantun.nft"
	rm -f "$nft_include"
	command -v fw4 >/dev/null 2>&1 && fw4 reload 2>/dev/null || true
}

# ── Dispatch ──────────────────────────────────────────────────────────────────
_use_fw4() {
	command -v fw4 >/dev/null 2>&1 && [ -d /etc/nftables.d ]
}

case "$1" in
	insert)
		if _use_fw4; then
			_nft_insert
		else
			_ipt_insert
		fi
		;;
	flush)
		if _use_fw4; then
			_nft_flush
		else
			_ipt_flush
		fi
		;;
	*)
		echo "Usage: $0 {insert|flush}"
		exit 1
		;;
esac
