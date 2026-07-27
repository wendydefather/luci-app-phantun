# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2024 luci-app-phantun contributors

include $(TOPDIR)/rules.mk

PKG_NAME:=phantun
PKG_VERSION:=0.8.1
PKG_RELEASE:=1

PKG_MAINTAINER:=luci-app-phantun contributors

PKG_LICENSE:=Apache-2.0
PKG_LICENSE_FILES:=LICENSE

# ---------------------------------------------------------------------------
# Architecture → musl target triple mapping
# ---------------------------------------------------------------------------
# Map OpenWrt ARCH to the Rust/musl target triple used in GitHub Release filenames.
# Release asset format: phantun_{TARGET}-unknown-linux-musl.zip
# Each zip contains two binaries: phantun_client  phantun_server
# ---------------------------------------------------------------------------

ifeq ($(ARCH),x86_64)
  PHANTUN_ARCH:=x86_64
else ifeq ($(ARCH),aarch64)
  PHANTUN_ARCH:=aarch64
else ifeq ($(ARCH),arm)
  PHANTUN_ARCH:=armv7
else ifeq ($(ARCH),mipsel)
  PHANTUN_ARCH:=mipsel
else ifeq ($(ARCH),mips)
  PHANTUN_ARCH:=mips
else
  # Fallback: attempt to use ARCH directly; the download will fail with a
  # meaningful 404 error rather than silently producing a broken package.
  PHANTUN_ARCH:=$(ARCH)
endif

PHANTUN_TRIPLE:=$(PHANTUN_ARCH)-unknown-linux-musl
PKG_SOURCE:=phantun_$(PHANTUN_TRIPLE).zip
PKG_SOURCE_URL:=https://github.com/dndx/phantun/releases/download/v$(PKG_VERSION)/
PKG_HASH:=skip

PKG_BUILD_DIR:=$(BUILD_DIR)/$(PKG_NAME)-$(PKG_VERSION)

include $(INCLUDE_DIR)/package.mk

define Package/phantun
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Phantun — UDP-over-TCP tunnel
  URL:=https://github.com/dndx/phantun
  DEPENDS:=+kmod-tun
endef

define Package/phantun/description
  Phantun is a minimal and performant UDP-over-TCP tunnel that disguises
  UDP traffic as TCP. This package ships precompiled server and client
  binaries built for $(PHANTUN_TRIPLE).
endef

# ---------------------------------------------------------------------------
# Build steps
# ---------------------------------------------------------------------------

# The upstream release is a precompiled zip — no compilation needed.
define Build/Compile
endef

define Build/Install
	$(INSTALL_DIR) $(PKG_BUILD_DIR)
	# Unzip the release archive into the build directory.
	unzip -o $(DL_DIR)/$(PKG_SOURCE) -d $(PKG_BUILD_DIR)
endef

define Package/phantun/install
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/phantun_server $(1)/usr/bin/phantun-server
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/phantun_client $(1)/usr/bin/phantun-client

	# Init script
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) ./files/etc/init.d/phantun $(1)/etc/init.d/phantun

	# Default UCI config (shipped as example; enabled=0 by default)
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) ./files/etc/config/phantun $(1)/etc/config/phantun

	# Firewall helper script
	$(INSTALL_DIR) $(1)/etc/phantun
	$(INSTALL_BIN) ./files/etc/phantun/firewall.sh $(1)/etc/phantun/firewall.sh
endef

define Package/phantun/conffiles
/etc/config/phantun
endef

$(eval $(call BuildPackage,phantun))
