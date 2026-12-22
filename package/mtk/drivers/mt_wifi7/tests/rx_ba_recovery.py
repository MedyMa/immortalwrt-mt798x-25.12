#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Exercise MT7990 single-link AP RX BA retry, RetryCnt reset, and BAR guards."""
from pathlib import Path
import subprocess
import sys
import tempfile

prep = Path(sys.argv[1])
ba_src = (prep / "mt_wifi/common/ba_action.c").read_text()
ev_src = (prep / "mt_wifi/chip/mcu/cmm_fw_uni_event.c").read_text()
cd_src = (prep / "mt_wifi/common/cmm_data.c").read_text()

# 1. Extract ba_resrc_rec_add up to just before ba_refresh_reordering_mpdus
ba_start = ba_src.index("BOOLEAN ba_resrc_rec_add(")
ba_mid_end = ba_src.index("\t\tba_refresh_reordering_mpdus(pAd, ba_ctl, pBAEntry);", ba_start)
ba_fn = (
    ba_src[ba_start:ba_mid_end]
    + "\t\tretried++;\n"
    + "\t}\n"
    + "end:\n"
    + "\tmt_rcu_read_unlock();\n"
    + "\treturn Status;\n"
    + "}\n"
)

# 2. Extract uni_event_rro_status
ev_start = ev_src.index("void uni_event_rro_status(")
ev_fn = ev_src[ev_start:ev_src.index("\n}", ev_start) + 2]

# 3. Extract the exact SUBTYPE_BLOCK_ACK_REQ dispatch block from cmm_data.c
cd_marker = "#if defined(MT7990) && defined(DOT11_EHT_BE) && defined(CONFIG_AP_SUPPORT)\n\t\tif (IS_MT7990(pAd) && VALID_UCAST_ENTRY_WCID(pAd, pRxBlk->wcid))"
cd_start = cd_src.index(cd_marker)
cd_end = cd_src.index("\t}\n\tbreak;\n#endif /* DOT11_N_SUPPORT */", cd_start)
cd_body = cd_src[cd_start:cd_end]

c_code = f"""
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define MT7990 1
#define DOT11_EHT_BE 1
#define CONFIG_AP_SUPPORT 1
#define VOID void
#define TRUE 1
#define FALSE 0
#define MAXSEQ 4095
#define WDEV_TYPE_AP 1
#define WDEV_TYPE_STA 2
#define ENTRY_NONE 0
#define ENTRY_CLIENT 1
#define ADDBA_POSTPONE 1
#define RRO_STATUS_SUCCESS 0
#define RRO_STATUS_FAILURE 1
#define RRO_STATUS_SKIP_ADD 2
#define BA_SESSION_RECP 0
#define DBG_CAT_PROTO 0
#define CATPROTO_BA 0
#define DBG_LVL_ERROR 1
#define DBG_LVL_NOTICE 2
#define DBG_LVL_INFO 4

typedef uint8_t UINT8, UCHAR, u8;
typedef uint16_t UINT16, USHORT, uint16_t;
typedef uint32_t UINT32;
typedef int BOOLEAN;

enum REC_BLOCKACK_STATUS {{
	Recipient_NONE = 0,
	Recipient_USED,
	Recipient_HandleRes,
	Recipient_Initialization,
	Recipient_Established,
	Recipient_Offload,
}};

struct wifi_dev {{ int wdev_type; }};
struct BA_INFO {{ UINT16 RecWcidArray[8]; }};
struct mld_entry_t {{
	UINT16 mld_sta_idx;
	int link_num;
	struct BA_INFO ba_info;
}};
typedef struct _MAC_TABLE_ENTRY {{
	UINT16 wcid;
	int EntryType;
	int is_mlo;
	struct wifi_dev *wdev;
	struct mld_entry_t *mld_entry;
	struct BA_INFO ba_info;
}} MAC_TABLE_ENTRY;

struct BA_REC_ENTRY {{
	MAC_TABLE_ENTRY *pEntry;
	enum REC_BLOCKACK_STATUS REC_BA_Status;
	UINT16 LastIndSeq;
	UINT16 BAWinSize;
	USHORT TimeOutValue;
	UCHAR TID;
	UCHAR Session_id;
	UCHAR Postpone_Action;
	UCHAR WaitWM;
	UINT8 RetryCnt;
	BOOLEAN check_amsdu_miss;
	UINT8 PreviousAmsduState;
	int RxReRingLock;
}};

struct ba_control {{ struct BA_REC_ENTRY BARecEntry[8]; }};
typedef struct _RTMP_CHIP_CAP {{ int dummy; }} RTMP_CHIP_CAP;
typedef struct _RTMP_ADAPTER {{
	int is_mt7990;
	struct ba_control *ba_ctl;
	RTMP_CHIP_CAP cap;
	MAC_TABLE_ENTRY sta[8];
	void *physical_dev;
}} RTMP_ADAPTER;

struct UNI_EVENT_RRO_BA_SESSION_STATUS_T {{
	UINT16 u2WlanIdx;
	UINT16 u2SessionId;
	UINT8 ucTid;
	UINT32 u4Status;
}};

struct bar_ctrl {{
	uint16_t raw;
	uint16_t TID;
	uint16_t Compressed;
}};
typedef struct __attribute__((packed)) _FRAME_BA_REQ {{
	uint8_t hdr[16];
	uint16_t bar_ctl_le;
	uint16_t ssn;
	uint8_t fcs[4];
}} *PFRAME_BA_REQ;

struct test_bar {{
	uint8_t hdr[16];
	struct {{
		uint8_t byte0;
		uint8_t byte1;
		uint8_t Compressed;
		uint8_t TID;
	}} BARControl;
	uint16_t ssn;
	uint16_t pad;
}};

struct rx_blk {{
	UINT16 wcid;
	UINT32 MPDUtotalByteCnt;
}};

static int retried;
static int coalesced_err;
static int bar_proc_calls;
static int bar_proc_ret;
static int teardown_calls;
static int wed_pn_calls;
static int add_asic_calls;
static int rcu_depth;
static char last_log[128];

#define PD_GET_BA_CTRL_PTR(x) (((RTMP_ADAPTER *)(x))->ba_ctl)
#define PD_GET_CHIP_CAP_PTR(x) (&((RTMP_ADAPTER *)(x))->cap)
#define IS_MT7990(ad) ((ad)->is_mt7990)
#define VALID_UCAST_ENTRY_WCID(ad, w) ((w) >= 1 && (w) < 8)
#define IS_VALID_ENTRY(e) ((e) != NULL && (e)->EntryType != ENTRY_NONE)
#define IS_ENTRY_CLIENT(e) ((e) != NULL && (e)->EntryType == ENTRY_CLIENT)
#define IS_ENTRY_MLO(e) ((e) != NULL && (e)->is_mlo)
#define IS_BA_WAITING(e) ((e) && (e)->WaitWM == 1)
#define IS_CIPHER_NONE_OR_WEP_Entry(e) (1)
#define entry_get(ad, w) (&(ad)->sta[w])
#define rcu_dereference(p) (p)
#define mt_rcu_read_lock() (rcu_depth++)
#define mt_rcu_read_unlock() do {{ assert(rcu_depth > 0); rcu_depth--; }} while (0)
#define NdisAcquireSpinLock(l) do {{ (*(l))++; }} while (0)
#define NdisReleaseSpinLock(l) do {{ assert(*(l) > 0); (*(l))--; }} while (0)
#define update_last_in_sn(e, s) do {{ (e)->LastIndSeq = (s); }} while (0)
#define pr_info_ratelimited(fmt, ...) snprintf(last_log, sizeof(last_log), fmt, __VA_ARGS__)
#define MTWF_DBG(ad, cat, sub, lvl, fmt, ...) do {{ \
	if (strstr(fmt, "Previous BA is not finished yet")) coalesced_err++; \
}} while (0)
#define hc_set_wed_pn_check(ad, w, s, en) (wed_pn_calls++)
#define RTMP_ADD_BA_SESSION_TO_ASIC(ad, w, t, sn, win, dir, f) (add_asic_calls++)

static struct BA_REC_ENTRY *ba_alloc_rec_entry(RTMP_ADAPTER *pAd, USHORT *Idx)
{{
	(void)pAd; *Idx = 1; return NULL;
}}

static BOOLEAN bar_process(RTMP_ADAPTER *pAd, UINT16 wcid, UINT32 len, void *bar)
{{
	(void)pAd; (void)wcid; (void)len; (void)bar;
	bar_proc_calls++;
	return bar_proc_ret;
}}

static void ba_rec_session_tear_down(RTMP_ADAPTER *pAd, UINT16 wcid, UCHAR tid, BOOLEAN passive)
{{
	(void)pAd; (void)wcid; (void)tid; (void)passive;
	teardown_calls++;
}}

{ba_fn}

{ev_fn}

static void run_bar(RTMP_ADAPTER *pAd, struct rx_blk *pRxBlk, struct test_bar *bar)
{{
	void *FC = bar;
	do {{
{cd_body}
	}} while (0);
}}

int main(void)
{{
	struct wifi_dev ap_wdev = {{WDEV_TYPE_AP}};
	struct wifi_dev sta_wdev = {{WDEV_TYPE_STA}};
	struct mld_entry_t mld = {{.mld_sta_idx = 1, .link_num = 2}};
	struct ba_control ctl;
	RTMP_ADAPTER ad;
	struct test_bar bar;
	struct rx_blk rx;
	struct UNI_EVENT_RRO_BA_SESSION_STATUS_T ev;

	/* --- Test 1: ba_resrc_rec_add single-link AP retry vs waiting vs STA --- */
	memset(&ctl, 0, sizeof(ctl));
	memset(&ad, 0, sizeof(ad));
	ad.is_mt7990 = 1;
	ad.ba_ctl = &ctl;
	ad.physical_dev = &ad;

	/* Single-link MT7990 AP client, Recipient_Initialization, WaitWM == 0 -> RETRY */
	ad.sta[1] = (MAC_TABLE_ENTRY){{.wcid = 1, .EntryType = ENTRY_CLIENT, .wdev = &ap_wdev}};
	ad.sta[1].ba_info.RecWcidArray[0] = 1;
	ctl.BARecEntry[1] = (struct BA_REC_ENTRY){{
		.pEntry = &ad.sta[1], .REC_BA_Status = Recipient_Initialization,
		.LastIndSeq = 99, .WaitWM = 0,
	}};
	retried = coalesced_err = 0; last_log[0] = 0;
	assert(ba_resrc_rec_add(&ad, 1, 0, 0, 100, 256) == TRUE);
	assert(retried == 1 && coalesced_err == 0 && rcu_depth == 0);
	assert(ctl.BARecEntry[1].RxReRingLock == 0);
	assert(strstr(last_log, "mt_wifi: RX BA retry") != NULL);

	/* Same client, WaitWM == 1 -> COALESCE */
	ctl.BARecEntry[1].WaitWM = 1;
	retried = coalesced_err = 0;
	assert(ba_resrc_rec_add(&ad, 1, 0, 0, 100, 256) == TRUE);
	assert(retried == 0 && coalesced_err == 1 && rcu_depth == 0);
	assert(ctl.BARecEntry[1].RxReRingLock == 0);

	/* Non-AP (WDEV_TYPE_STA) client, WaitWM == 0 -> stock rejection */
	ad.sta[2] = (MAC_TABLE_ENTRY){{.wcid = 2, .EntryType = ENTRY_CLIENT, .wdev = &sta_wdev}};
	ad.sta[2].ba_info.RecWcidArray[0] = 2;
	ctl.BARecEntry[2] = (struct BA_REC_ENTRY){{
		.pEntry = &ad.sta[2], .REC_BA_Status = Recipient_Initialization,
		.LastIndSeq = 99, .WaitWM = 0,
	}};
	retried = coalesced_err = 0;
	assert(ba_resrc_rec_add(&ad, 2, 0, 0, 100, 256) == TRUE);
	assert(retried == 0 && coalesced_err == 1 && rcu_depth == 0);

	/* --- Test 2: uni_event_rro_ba_session_status resets RetryCnt for single-link AP --- */
	ctl.BARecEntry[1].REC_BA_Status = Recipient_Initialization;
	ctl.BARecEntry[1].TID = 0;
	ctl.BARecEntry[1].RetryCnt = 2;
	ctl.BARecEntry[1].WaitWM = 1;
	ev = (struct UNI_EVENT_RRO_BA_SESSION_STATUS_T){{.u2WlanIdx = 1, .u2SessionId = 7, .ucTid = 0, .u4Status = RRO_STATUS_SUCCESS}};
	uni_event_rro_status(&ad, (UINT8 *)&ev, sizeof(ev));
	assert(ctl.BARecEntry[1].RetryCnt == 0);
	assert(ctl.BARecEntry[1].REC_BA_Status == Recipient_Offload);
	assert(ctl.BARecEntry[1].Session_id == 7);
	assert(ctl.BARecEntry[1].WaitWM == 0);
	assert(ctl.BARecEntry[1].RxReRingLock == 0);

	/* Non-AP (WDEV_TYPE_STA) preserves existing RetryCnt behavior */
	ctl.BARecEntry[2].REC_BA_Status = Recipient_Initialization;
	ctl.BARecEntry[2].TID = 0;
	ctl.BARecEntry[2].RetryCnt = 2;
	ev = (struct UNI_EVENT_RRO_BA_SESSION_STATUS_T){{.u2WlanIdx = 2, .u2SessionId = 8, .ucTid = 0, .u4Status = RRO_STATUS_SUCCESS}};
	uni_event_rro_status(&ad, (UINT8 *)&ev, sizeof(ev));
	assert(ctl.BARecEntry[2].RetryCnt == 2);
	assert(ctl.BARecEntry[2].REC_BA_Status == Recipient_Offload);

	/* --- Test 3: cmm_data.c BAR validation for single-link AP & detached MLO --- */
	rx.wcid = 1;

	/* Compressed BAR (0x04), exact length -> bar_process called, 0 teardowns */
	memset(&bar, 0, sizeof(bar));
	bar.BARControl.byte0 = 0x04; bar.BARControl.Compressed = 1; bar.BARControl.TID = 0;
	rx.MPDUtotalByteCnt = sizeof(bar);
	bar_proc_calls = teardown_calls = 0; bar_proc_ret = TRUE;
	run_bar(&ad, &rx, &bar);
	assert(bar_proc_calls == 1 && teardown_calls == 0);

	/* Non-basic BARs with bit 2 clear (Multi-TID 0x02, GCR 0x08, Multi-STA 0x12) -> ignored */
	for (int i = 0; i < 3; i++) {{
		u8 bad_types[3] = {{0x02, 0x08, 0x12}};
		bar.BARControl.byte0 = bad_types[i];
		bar.BARControl.Compressed = 0;
		rx.MPDUtotalByteCnt = sizeof(bar);
		bar_proc_calls = teardown_calls = 0; bar_proc_ret = TRUE;
		run_bar(&ad, &rx, &bar);
		assert(bar_proc_calls == 0 && teardown_calls == 0);
	}}

	/* Wrong length -> ignored */
	bar.BARControl.byte0 = 0x00; bar.BARControl.Compressed = 0;
	rx.MPDUtotalByteCnt = sizeof(bar) + 4;
	bar_proc_calls = teardown_calls = 0; bar_proc_ret = TRUE;
	run_bar(&ad, &rx, &bar);
	assert(bar_proc_calls == 0 && teardown_calls == 0);

	/* Basic BAR (0x00), exact length: rejected by bar_process -> 0 teardowns */
	rx.MPDUtotalByteCnt = sizeof(bar);
	bar_proc_calls = teardown_calls = 0; bar_proc_ret = FALSE;
	run_bar(&ad, &rx, &bar);
	assert(bar_proc_calls == 1 && teardown_calls == 0);

	/* Basic BAR (0x00), exact length: accepted by bar_process -> 1 teardown (no MLO prefix) */
	bar_proc_calls = teardown_calls = 0; bar_proc_ret = TRUE; last_log[0] = 0;
	run_bar(&ad, &rx, &bar);
	assert(bar_proc_calls == 1 && teardown_calls == 1);
	assert(strstr(last_log, "mt_wifi: RX BA basic BAR") != NULL);

	/* MLO peer with NULL mld_entry -> safely breaks, 0 bar_process, 0 teardowns */
	ad.sta[3] = (MAC_TABLE_ENTRY){{.wcid = 3, .EntryType = ENTRY_CLIENT, .is_mlo = 1, .wdev = &ap_wdev, .mld_entry = NULL}};
	rx.wcid = 3;
	bar_proc_calls = teardown_calls = 0; bar_proc_ret = TRUE;
	run_bar(&ad, &rx, &bar);
	assert(bar_proc_calls == 0 && teardown_calls == 0 && rcu_depth == 0);

	/* Multi-link MLO peer keeps "MLO " prefix */
	ad.sta[4] = (MAC_TABLE_ENTRY){{.wcid = 4, .EntryType = ENTRY_CLIENT, .is_mlo = 1, .wdev = &ap_wdev, .mld_entry = &mld}};
	rx.wcid = 4;
	bar_proc_calls = teardown_calls = 0; bar_proc_ret = TRUE; last_log[0] = 0;
	run_bar(&ad, &rx, &bar);
	assert(bar_proc_calls == 1 && teardown_calls == 1 && rcu_depth == 0);
	assert(strstr(last_log, "mt_wifi: MLO RX BA basic BAR") != NULL);

	printf("ok - MT7990 single-link AP RX BA retry, RetryCnt reset and BAR validation passed\\n");
	return 0;
}}
"""

with tempfile.TemporaryDirectory() as td:
    cfile = Path(td) / "test.c"
    exe = Path(td) / "test"
    cfile.write_text(c_code)
    subprocess.run(["gcc", "-O2", "-Wall", "-Wextra", "-Wno-unused-parameter", "-Wno-unused-variable", "-Wno-unused-but-set-variable", "-Werror", str(cfile), "-o", str(exe)], check=True)
    subprocess.run([str(exe)], check=True)
