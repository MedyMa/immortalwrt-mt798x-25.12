# SPDX-License-Identifier: GPL-2.0-only
# Keep the prepare stamp distinct when switching to or from an accelerated build.
PKG_PREPARED_DEPENDS += MTK_XRAY
ifeq ($(CONFIG_TARGET_mediatek_filogic_DEVICE_bananapi_bpi-r4):$(CONFIG_PACKAGE_luci-app-passwall):$(CONFIG_PACKAGE_luci-app-eip197),y:y:y)
MTK_XRAY := $(filter 26.11.9-2 26.11.9-6,$(PKG_VERSION)-$(PKG_RELEASE))
# Cronet requires cgo and an external linker. Preserve the feed's selected features.
ifeq ($(CONFIG_XRAY_CORE_NAIVE),y)
MTK_XRAY :=
endif
ifeq ($(MTK_XRAY),)
$(warning Xray EIP-197 disabled for $(PKG_VERSION)-$(PKG_RELEASE) (Naive=$(CONFIG_XRAY_CORE_NAIVE)); using the original package)
else
MTK_XRAY_DIR := $(TOPDIR)/scripts/mtk-xray
MTK_SHARED := $(TOPDIR)/package/mtk/applications/mihomo-eip197/files
PKG_FILE_DEPENDS += $(MTK_XRAY_DIR) $(MTK_SHARED)
ifeq ($(MTK_XRAY),26.11.9-6)
PKG_RELEASE:=7
PKG_BUILD_DEPENDS:=$(patsubst golang/host,golang1.27/host,$(PKG_BUILD_DEPENDS))
# LuCI checks the executable for both policy and statistics markers.
UPX_HOST_MK:=
else
PKG_RELEASE:=3
endif

define MTK/XrayCheck
	@test "$(PKG_HASH)" = d5a47bed1b85e1cdfe3cb2f88a02e2db7144f0f8bee541d20b84fafa8fdf6c8d || { echo "Review Xray EIP-197 overlay for $(MTK_XRAY)" >&2; exit 1; }
endef
define MTK/XrayPrepare
	$(call MTK/XrayCheck)
	cd "$(PKG_BUILD_DIR)" && sha256sum -c "$(MTK_XRAY_DIR)/sources.sha256" "$(MTK_XRAY_DIR)/$(MTK_XRAY).sha256"
	LC_ALL=C patch -d "$(PKG_BUILD_DIR)" -p1 -f -F0 < "$(MTK_XRAY_DIR)/mtk-xray.patch"
	$(if $(filter 26.11.9-6,$(MTK_XRAY)),LC_ALL=C patch -d "$(PKG_BUILD_DIR)" -p1 -f -F0 < "$(MTK_XRAY_DIR)/helloworld-overlay.patch")
endef
Hooks/Prepare/Post += MTK/XrayPrepare

define MTK/Xray
	$(call MTK/XrayCheck)
	$(eval GO_PKG_TARGET_VARS+= CGO_ENABLED=0)
	$(eval GO_PKG_DEFAULT_LDFLAGS:=-s -w -linkmode internal)
	$(eval GO_PKG_ENABLE_PIE:=)
	$(if $(filter 26.11.9-6,$(MTK_XRAY)),\
		$(if $(filter eip93,$(GO_GCM_OVERLAY)),,$(error Unexpected helloworld Xray overlay)),\
		$(eval GO_PKG_INSTALL_ARGS+= -overlay=$(PKG_BUILD_DIR)/mtk-overlay.json))
	cd "$(PKG_BUILD_DIR)" && $(GO_BIN_PATH) $(GO_PKG_BUILD_VARS) sh "$(MTK_XRAY_DIR)/prepare.sh" "$(MTK_SHARED)"
endef
Hooks/Compile/Pre += MTK/Xray

define MTK/XrayVerify
	LC_ALL=C grep -aFq '/var/run/mtk-xray-mode' "$(GO_PKG_BUILD_BIN_DIR)/main"
	LC_ALL=C grep -aFq '/var/run/mtk-xray-stats' "$(GO_PKG_BUILD_BIN_DIR)/main"
endef
Hooks/Compile/Post += MTK/XrayVerify
endif
endif
