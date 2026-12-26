# SPDX-License-Identifier: GPL-2.0-only
#
# Copyright (C) 2024 luci-app-phantun contributors

include $(TOPDIR)/rules.mk

PKG_NAME:=phantun
PKG_VERSION:=0.8.1
PKG_RELEASE:=2

PKG_MAINTAINER:=luci-app-phantun contributors

PKG_LICENSE:=Apache-2.0
# Note: upstream precompiled release zips only contain phantun_client and
# phantun_server (no LICENSE file), so PKG_LICENSE_FILES is intentionally omitted.

# ---------------------------------------------------------------------------
# Architecture → upstream musl release asset & SHA256 mapping
# ---------------------------------------------------------------------------
# Each upstream zip contains two binaries: phantun_client and phantun_server.
# NOTE:
#   - ARM prebuilt assets use hard-float (musleabihf); soft-float ARM targets
#     are excluded via @!SOFT_FLOAT and must compile phantun from source.
#   - MIPS/MIPSEL/MIPS64 prebuilt assets use upstream _nightly musl builds;
#     targets without FPU support may require compiling from source.
# ---------------------------------------------------------------------------

PHANTUN_ARCH_DEPENDS:=

ifeq ($(ARCH),x86_64)
  PHANTUN_TRIPLE:=x86_64-unknown-linux-musl
  PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
  PKG_HASH:=0cf40f0ac48411f8ced94ce0afd617105c6b9a69ad8db137c3b1e4d184d6fcdb
else ifeq ($(ARCH),aarch64)
  PHANTUN_TRIPLE:=aarch64-unknown-linux-musl
  PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
  PKG_HASH:=e3f2336b5173df071c8931b5e0e3d44c57453da0456007ed459ed369610c91fa
else ifeq ($(ARCH),i386)
  PHANTUN_TRIPLE:=i686-unknown-linux-musl
  PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
  PKG_HASH:=46f57319cb8026c4fe8805fb9b8c84918a358b361a0b5f87b9bc1e1a650cc2e5
else ifeq ($(ARCH),arm)
  PHANTUN_ARCH_DEPENDS:=@!SOFT_FLOAT
  ifeq ($(CONFIG_arm_v7),y)
    PHANTUN_TRIPLE:=armv7-unknown-linux-musleabihf
    PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
    PKG_HASH:=71f16f7a18c2ac98f3fec482d99a0e69540966cb867309f615617567d5d2f30f
  else
    PHANTUN_TRIPLE:=arm-unknown-linux-musleabihf
    PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
    PKG_HASH:=7969f28ae8481a885aae49c70c3e8b6c263fa2bf5c00768789691a4af9947bed
  endif
else ifeq ($(ARCH),mipsel)
  PHANTUN_TRIPLE:=mipsel-unknown-linux-musl_nightly
  PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
  PKG_HASH:=cf35ff919cc892239af81a825286ff808ec063a741be440b77fab61d16f04919
else ifeq ($(ARCH),mips)
  PHANTUN_TRIPLE:=mips-unknown-linux-musl_nightly
  PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
  PKG_HASH:=d3e600ff251db12f226ddc4eff43e0c7dbbfcc428e6d87567f2491b28c96dd27
else ifeq ($(ARCH),mips64)
  PHANTUN_TRIPLE:=mips64-unknown-linux-muslabi64_nightly
  PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
  PKG_HASH:=1bb6b17e7dd2b594a925a5d8c70992db44351773d8044d2a2909f8e5973662dc
else
  # Fallback for unlisted architectures: download will fail with 404 if no
  # matching upstream release asset exists.
  PHANTUN_TRIPLE:=$(ARCH)-unknown-linux-musl
  PHANTUN_ASSET:=phantun_$(PHANTUN_TRIPLE).zip
  PKG_HASH:=skip
endif

# Include $(PKG_VERSION) in local PKG_SOURCE so OpenWrt dl/ cache does not
# collide across version bumps; append '?' to PKG_SOURCE_URL so download.pl
# still fetches the unversioned upstream asset name.
PKG_SOURCE:=$(PKG_NAME)-$(PKG_VERSION)-$(PHANTUN_ASSET)
PKG_SOURCE_URL:=https://github.com/dndx/phantun/releases/download/v$(PKG_VERSION)/$(PHANTUN_ASSET)?

PKG_BUILD_DIR:=$(BUILD_DIR)/$(PKG_NAME)-$(PKG_VERSION)

include $(INCLUDE_DIR)/package.mk

define Package/phantun
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Phantun — UDP-over-TCP tunnel
  URL:=https://github.com/dndx/phantun
  DEPENDS:=+kmod-tun $(PHANTUN_ARCH_DEPENDS)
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
define Build/Prepare
	$(INSTALL_DIR) $(PKG_BUILD_DIR)
	unzip -q -o $(DL_DIR)/$(PKG_SOURCE) -d $(PKG_BUILD_DIR)
endef

define Build/Compile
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
