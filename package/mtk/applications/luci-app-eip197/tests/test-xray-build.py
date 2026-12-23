# SPDX-License-Identifier: GPL-2.0-only
"""Check package selection and hook expansion without downloading feeds or a toolchain."""
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[5]
recipe = r"""
TOPDIR := $(CURDIR)
PKG_VERSION := 26.11.9
PKG_RELEASE := $(release)
PKG_BUILD_DEPENDS := golang/host other/host
PKG_BUILD_DIR := /build
UPX_HOST_MK := upx/Makefile
CONFIG_TARGET_mediatek_filogic_DEVICE_bananapi_bpi-r4 := y
CONFIG_PACKAGE_luci-app-passwall := y
CONFIG_PACKAGE_luci-app-eip197 := y
include scripts/mtk-xray/xray.mk
ifeq ($(release),6)
GO_GCM_OVERLAY := eip93
GO_GCM_ARGS := -overlay=/build/.eip93-overlay/overlay.json
endif
all:
	@echo release=$(PKG_RELEASE) upx=$(UPX_HOST_MK) deps=$(PKG_BUILD_DEPENDS)
	$(call $(Hooks/Prepare/Post))
	$(call $(Hooks/Compile/Pre))
	@echo build $(GO_PKG_TARGET_VARS) $(GO_PKG_INSTALL_ARGS) $(GO_GCM_ARGS)
	$(call $(Hooks/Compile/Post))
check:
	$(call MTK/XrayCheck)
"""


def make(release, *args, check=True):
    return subprocess.run(['make', '--no-print-directory', '-f', '-', f'release={release}', *args],
                          cwd=root, input=recipe, text=True, capture_output=True, check=check)


for release in (2, 6):
    result = make(release, '-n').stdout
    assert f'release={release+1} ' in result
    assert f'/26.11.9-{release}.sha256' in result
    assert result.count('-overlay=') == 1 and 'CGO_ENABLED=0' in result
    assert '/var/run/mtk-xray-mode' in result and '/var/run/mtk-xray-stats' in result
    assert 'mtk-xray.patch' in result
    assert make(release, 'check', 'PKG_HASH=wrong', check=False).returncode
    if release == 6:
        assert 'helloworld-overlay.patch' in result and '.eip93-overlay/overlay.json' in result
        assert 'upx= deps=golang1.27/host other/host' in result
        assert make(6, '-n', 'GO_GCM_OVERLAY=unverified', check=False).returncode
    else:
        assert 'helloworld-overlay.patch' not in result and '/build/mtk-overlay.json' in result

for release, option in [(2, 'CONFIG_PACKAGE_luci-app-passwall='),
                        (2, 'CONFIG_PACKAGE_luci-app-eip197='),
                        (6, 'CONFIG_TARGET_mediatek_filogic_DEVICE_bananapi_bpi-r4='),
                        (6, 'CONFIG_XRAY_CORE_NAIVE=y'),
                        (6, 'PKG_VERSION=26.12.22'), (8, 'PKG_VERSION=26.11.9')]:
    result = make(release, '-n', option).stdout
    assert f'release={release} upx=upx/Makefile deps=golang/host other/host' in result
    assert 'mtk-xray' not in result and 'CGO_ENABLED=0' not in result

print('PASS Xray feed versions, overlay selection, source guards and unchanged fallback builds')
