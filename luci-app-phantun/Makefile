# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2024 luci-app-phantun contributors

include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-phantun
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_MAINTAINER:=luci-app-phantun contributors
PKG_LICENSE:=GPL-2.0-only

LUCI_TITLE:=LuCI support for Phantun
LUCI_DEPENDS:=+phantun +luci-base +luci-compat
LUCI_PKGARCH:=all

# luci.mk handles:
#   - defining Package/luci-app-phantun
#   - installing luasrc/ → /usr/lib/lua/luci/
#   - installing po/    → /usr/lib/lua/luci/i18n/  (as .lmo)
#   - installing root/  → /  (rpcd ACL; ucitrack JSON is intentionally omitted
#     because /etc/init.d/phantun uses USE_PROCD=1 with procd_add_reload_trigger
#     and /etc/init.d/ucitrack skips procd-managed scripts)
#   - calling $(eval $(call BuildPackage,...)) automatically
include $(TOPDIR)/feeds/luci/luci.mk
