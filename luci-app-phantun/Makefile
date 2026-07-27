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
LUCI_DEPENDS:=+phantun +luci-base

include $(TOPDIR)/feeds/luci/luci.mk

# Translate .po files into binary .lmo files
define Package/luci-app-phantun/install
	$(INSTALL_DIR) $(1)/usr/lib/lua/luci/controller
	$(INSTALL_DATA) ./luasrc/controller/phantun.lua \
		$(1)/usr/lib/lua/luci/controller/phantun.lua

	$(INSTALL_DIR) $(1)/usr/lib/lua/luci/model/cbi
	$(INSTALL_DATA) ./luasrc/model/cbi/phantun.lua \
		$(1)/usr/lib/lua/luci/model/cbi/phantun.lua

	$(INSTALL_DIR) $(1)/usr/lib/lua/luci/i18n
	$(foreach lang,$(wildcard ./po/*),
		$(if $(wildcard $(lang)/phantun.po),
			$(call LuCI/i18n/BuildPO,$(notdir $(lang)),phantun,$(lang)/phantun.po,$(1)/usr/lib/lua/luci/i18n/)
		)
	)
endef

$(eval $(call BuildPackage,luci-app-phantun))
