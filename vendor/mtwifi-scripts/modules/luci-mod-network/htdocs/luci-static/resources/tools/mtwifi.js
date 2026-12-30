'use strict';
'require baseclass';
'require fs';
'require ui';
'require uci';
'require form';
'require network';


let runtimeCapabilities = {};

function supportsApVlan(radio) {
	return runtimeCapabilities[radio]?.ap_vlan === true;
}

function hasVlanSettings(id) {
	return +uci.get('wireless', id, 'dynamic_vlan') > 0 ||
		uci.get('wireless', id, 'per_sta_vif') == '1';
}

function validateVlan(id, value) {
	const radio = uci.get('wireless', id, 'device');
	return supportsApVlan(radio) || !+value ||
		_('This wireless driver does not support dynamic or per-station VLANs.');
}

function loadCapabilities() {
	if (!uci.sections('wireless', 'wifi-device').some(radio => radio.type == 'mtwifi'))
		return Promise.resolve();
	const messages = {
		DRIVER_REBUILD_PENDING: _('Wireless devices are being rebuilt. Connections may briefly disconnect.'),
		DRIVER_REBUILD_FAILED: _('Wireless rebuild failed. Check the wireless status before retrying.'),
		DRIVER_RESTART_REQUIRED: _('This change requires restarting the wireless driver.'),
		AP_VLAN_NOT_SUPPORTED: _('This wireless driver does not support dynamic or per-station VLANs.'),
		PHY_PROFILE_MISMATCH: _('The configured frequency band does not match the wireless radio.'),
		ACS_CHANNELS_UNAVAILABLE: _('Automatic channel selection could not read the radio channel list.'),
		ACS_INVALID_CHANNEL_LIST: _('The automatic channel selection list contains an invalid channel.'),
		ACS_NO_ELIGIBLE_CHANNEL: _('No channel matches the automatic channel selection settings.'),
		ACS_PSC_REQUIRES_BUSY_TIME: _('Use a channel load algorithm with 6 GHz PSC selection.'),
		INVALID_MAC_ACL: _('The MAC address filter file contains invalid or conflicting entries.'),
		MAC_ACL_TOO_LARGE: _('The MAC address filter exceeds the driver capacity.'),
		HOSTAPD_ACTIVATION_FAILED: _('The access point failed to start.'),
		HOSTAPD_ACTIVATION_TIMEOUT: _('The access point did not become ready in time.'),
		HOSTAPD_STATUS_UNAVAILABLE: _('The access point status could not be read.'),
		INVALID_MWDS_MODE: _('MediaTek mWDS cannot be combined with WDS, MLO or MAC repeater on the same interface.'),
		SIX_GHZ_POWER_TYPE_NOT_SUPPORTED: _('This wireless build supports only 6 GHz indoor AP power mode.')
	};
	for (const [code, message] of Object.entries(messages))
		network.registerErrorCode(code, message);
	return fs.exec('/sbin/l1util', ['capabilities']).then(result => {
		if (result.code != 0) throw new Error('capabilities unavailable');
		const data = JSON.parse(result.stdout);
		runtimeCapabilities = data.radios || {};
		if (data.rebuild?.phase == 'failed') {
			const content = [ E('p', {}, data.rebuild.recovered ?
				_('Wireless rebuild failed; the previous configuration has been restored.') :
				_('Wireless rebuild failed; manual recovery is required.')) ];
			if (L.hasViewPermission())
				content.push(E('button', {
					'class': 'btn cbi-button-action',
					'click': ui.createHandlerFn(null, function(ev) {
						if (mlo_has_pending_wireless_changes()) {
							ui.addNotification(null, E('p', {}, _('Apply or discard other wireless changes before retrying.')), 'warning');
							return;
						}
						const button = ev.currentTarget;
						button.disabled = true;
						return fs.exec('/sbin/wifi', ['rebuild']).then(result => {
							if (result.code != 0) throw new Error('retry failed');
							ui.addNotification(null, E('p', {}, _('Wireless rebuild requested. Refresh the wireless status shortly.')), 'info');
						}).catch(() => {
							button.disabled = false;
							ui.addNotification(null, E('p', {}, _('Could not request a wireless rebuild.')), 'error');
						});
					})
				}, _('Retry')));
			ui.addNotification(null, E('div', {}, content), 'warning');
		}
	}).catch(() => { runtimeCapabilities = {}; });
}

// MTK private controls and the existing transactional MLO manager.
function mlo_error_text(code) {
	var messages = {
		busy: _('Another MLO operation is in progress'),
		member_count: _('Select two or three access points'),
		invalid_member: _('The selected access point is no longer available'),
		unsupported_member: _('MLO is only available for supported vendor EHT access points'),
		duplicate_radio: _('Select no more than one access point per radio'),
		already_grouped: _('An access point already belongs to another MLO group'),
		security_mismatch: _('Security settings do not match'),
		unsupported_security: _('This security mode cannot be checked safely'),
		invalid_ssid: _('Enter a valid wireless name'),
		no_group_id: _('No MLO group number is available'),
		group_limit: _('No MLO group is available; close an existing group first.'),
		conflict: _('Settings changed outside this page; review them before continuing'),
		state_corrupt: _('MLO recovery data is damaged; do not overwrite it'),
		state_write_failed: _('Could not save MLO recovery data'),
		apply_failed_recovery_required: _('Applying failed. Check the recovery status before retrying'),
		needs_recovery: _('Wireless changes are not confirmed; the recovery record is saved for another attempt.'),
		operation_pending: _('Wireless is still applying or restoring. The recovery record is saved; check again later.'),
		restore_failed: _('Recovery failed; use the recovery action again after checking the settings'),
		reload_failed: _('Wireless reload failed; the saved configuration needs attention'),
		runtime_unverified: _('Wireless settings have not been confirmed; recovery remains available for retry.'),
		external_change_detected: _('Settings changed outside this page; recovery was stopped'),
		invalid_response: _('The MLO service returned invalid data'),
		invalid_request: _('The MLO request is invalid'),
		operation_not_allowed: _('This MLO operation is not allowed'),
		pending_changes: _('Apply or discard other wireless changes before managing MLO.')
	};

	return messages[code] || _('The MLO operation failed');
}

function mlo_invalid_response() {
	throw { code: 'invalid_response' };
}

function mlo_normalize_list(value) {
	if (Array.isArray(value))
		return value;
	if (value && typeof value == 'object' && Object.keys(value).length == 0)
		return [];
	mlo_invalid_response();
}

function mlo_normalize_member(member) {
	if (!member || typeof member != 'object' || Array.isArray(member) ||
		typeof member.section != 'string' || !member.section)
		mlo_invalid_response();
	return member;
}

function mlo_normalize_group(group) {
	if (!group || typeof group != 'object' || Array.isArray(group))
		mlo_invalid_response();
	var members = mlo_normalize_list(group.members);
	if (!members.length)
		mlo_invalid_response();
	members.forEach(mlo_normalize_member);
	group.members = members;
	return group;
}

function mlo_normalize_rpc_response(response, action) {
	if (!response || typeof response != 'object' || Array.isArray(response))
		mlo_invalid_response();
	if (action == 'status' || Object.prototype.hasOwnProperty.call(response, 'groups')) {
		response.groups = mlo_normalize_list(response.groups);
		response.groups.forEach(mlo_normalize_group);
	}
	if (action == 'status' || Object.prototype.hasOwnProperty.call(response, 'inventory')) {
		response.inventory = mlo_normalize_list(response.inventory);
		response.inventory.forEach(function(item) {
			if (!item || typeof item != 'object' || Array.isArray(item) ||
				typeof item.section != 'string' || !item.section ||
				typeof item.device != 'string' || !item.device)
				mlo_invalid_response();
		});
	}
	if (Object.prototype.hasOwnProperty.call(response, 'members')) {
		response.members = mlo_normalize_list(response.members);
		response.members.forEach(mlo_normalize_member);
		if (action == 'preview' && (response.members.length < 2 || response.members.length > 3))
			mlo_invalid_response();
	}
	if (Object.prototype.hasOwnProperty.call(response, 'group') && response.group != null)
		response.group = mlo_normalize_group(response.group);
	return response;
}

function mlo_rpc(executable, action, payload) {
	return fs.exec(executable, [ action, JSON.stringify(payload || {}) ]).then(function(result) {
		var response;
		try { response = JSON.parse(result.stdout || '{}'); }
		catch (e) { throw { code: 'invalid_response' }; }
		if (!response || typeof response != 'object' || Array.isArray(response))
			throw { code: 'invalid_response' };
		if (result.code != 0 || !response.ok)
			throw { code: response.code || 'operation_failed' };
		try { return mlo_normalize_rpc_response(response, action); }
		catch (e) { throw { code: 'invalid_response' }; }
	});
}

function mlo_has_pending_wireless_changes() {
	var state = uci.state || {};
	for (var key of [ 'changes', 'creates', 'deletes', 'reorder' ]) {
		if (state[key] && state[key].wireless && Object.keys(state[key].wireless).length)
			return true;
	}
	return false;
}

function mlo_manager_buttons(buttons) {
	return E('div', { 'class': 'right' }, buttons);
}

function mlo_clear(node) {
	while (node.firstChild)
		node.removeChild(node.firstChild);
}

function mlo_group_for_section(status, section_id) {
	var groups = mlo_normalize_list(status && status.groups);
	return groups.filter(function(group) {
		return mlo_normalize_group(group).members.some(function(member) { return member.section == section_id; });
	})[0] || null;
}

function mlo_same_payload(a, b) {
	return !!a && !!b && a.ssid == b.ssid && a.revision == b.revision &&
		JSON.stringify((a.members || []).slice().sort()) == JSON.stringify((b.members || []).slice().sort());
}

function mlo_request_fingerprint(payload) {
	return JSON.stringify({
		group_id: payload.group_id == null ? null : Number(payload.group_id),
		members: (payload.members || []).slice().sort(),
		ssid: String(payload.ssid || '')
	});
}

// The status helper reads committed UCI. Reopening the modal before
// Apply must show this session's members, not the previous radio names.
function mlo_session_status(state, status) {
	const links = status.inventory.filter(item =>
		uci.get('wireless', item.section, 'mtk_mlo_origin') &&
		uci.get('wireless', item.section, 'mldgroup') === '1');
	const saved = status.groups[0];
	state.pending = false;
	if (!links.length) {
		if (saved && saved.state === 'saved' && saved.members.every(m =>
		    uci.get('wireless', m.section) && !+uci.get('wireless', m.section, 'mldgroup') &&
		    !+uci.get('wireless', m.section, 'mlo'))) {
			state.pending = true;
			status.groups = [];
		}
		return;
	}
	if (saved && saved.members.length === links.length && saved.members.every(m =>
	    links.some(item => item.section === m.section && m.ssid === uci.get('wireless', m.section, 'ssid'))))
		return;
	state.pending = true;
	if (links.length < 2 || links.length > 3) return;
	const members = links.map(item => ({
		section: item.section, device: item.device, band: item.band,
		ssid: uci.get('wireless', item.section, 'ssid')
	}));
	if (members.every(m => m.ssid && m.ssid === members[0].ssid))
		status.groups = [{ id: 1, state: 'saved', runtime: 'unverified', members }];
}

// Run after all ordinary form fields have parsed, before LuCI saves its
// session delta. In particular, the ESSID field must not overwrite one link.
function mlo_bind_save(section, state, section_id) {
	const map = section.map, save = map.save;
	// LuCI hides a dismissed modal without immediately detaching its nodes.
	const open = () => map.root.isConnected && document.body.classList.contains('modal-overlay-active');
	map.save = function(cb, silent) {
		if (state.saving) return Promise.reject(new Error(mlo_error_text('conflict')));
		state.request = null;
		const writes = [], retained = [];
		// These values already belong to this LuCI session. Never include a
		// key in a preview, RPC request, error or persistent restore point.
		const stage = (id, key, value) => {
			if (!uci.get('wireless', id, '.type')) throw new Error(mlo_error_text('conflict'));
			writes.push({ id, key, value });
		};
		const checked = state.checkbox && state.checkbox.checked;
		const cleanup = state.legacy_cleanup_staged;
		const ssid = section.children.find(field => field.option === 'ssid');
		// parse() may write the ordinary password before the asynchronous
		// MLO preview reads cfgvalue. Never mix either operation with a rekey.
		const securityChanged = () => ['_wpa_key', 'encryption'].some(name => {
			const field = section.children.find(f => f.option === name);
			if (!field || !field.isActive(section_id)) return false;
			const now = field.formvalue(section_id), was = field.cfgvalue(section_id);
			return now != null && String(now) !== String(was == null ? field.default || '' : was);
		});
		if ((state.group || checked) && securityChanged()) {
			mlo_show_save_error({ code: 'conflict' });
			return Promise.reject(new Error(mlo_error_text('conflict')));
		}
		// Never let the ordinary ESSID field split an existing group or
		// leave a single changed SSID behind when a preview is rejected.
		if (ssid && (state.group || checked) && ssid.isActive(section_id) &&
		    ssid.formvalue(section_id) !== uci.get('wireless', section_id, 'ssid')) {
			mlo_show_save_error({ code: 'conflict' });
			return Promise.reject(new Error(mlo_error_text('conflict')));
		}
		const group = state.group, editing = state.editing;
		const needsRequest = !cleanup && !state.pending && !state.external && state.checkbox &&
			(checked ? !group || editing : !!group);
		const matches = ({ id, key, value }) => {
			const actual = uci.get('wireless', id, key);
			return !!uci.get('wireless', id, '.type') && (value == null ? actual == null : actual === value);
		};
		const intact = () => writes.every(matches) && retained.every(matches);
		const prepare = async function() {
			if (cb) await cb.apply(this, arguments);
			const request = state.request;
			if (!open() || cleanup !== state.legacy_cleanup_staged ||
			    checked !== (state.checkbox && state.checkbox.checked) ||
			    group !== state.group || editing !== state.editing || (needsRequest && !request))
				throw new Error(mlo_error_text('conflict'));
			if (cleanup) {
				const members = mlo_legacy_removal_members(state);
				for (const item of members) stage(item.section, 'mlo', '0');
			}
			if (!request) return;
			const keys = ['ssid', 'mldgroup', 'mlo'];
			try {
				const result = await mlo_rpc('/usr/sbin/mtwifi-mlo-control', request.action,
					Object.assign({}, request.payload, { stage: true }));
				if (!open() || state.checkbox.checked !== checked ||
				    group !== state.group || editing !== state.editing ||
				    (request.action !== 'close' && request.payload !== state.payload))
					throw { code: 'conflict' };
				const rows = result.writes;
				if (!Array.isArray(rows) || rows.length < 2 || rows.length > 3 ||
				    !rows.some(row => row.section === section_id)) mlo_invalid_response();
				const members = request.action === 'close'
					? state.group.members.map(member => member.section) : request.payload.members;
				if (rows.length !== members.length) mlo_invalid_response();
				const seen = new Set();
				for (const row of rows) {
					const id = row.section;
					if (typeof id !== 'string' || seen.has(id) || !members.includes(id) ||
					    !uci.get('wireless', id, '.type') || !row.before || !row.after) mlo_invalid_response();
					if (request.action === 'close' ? row.origin != null :
					    typeof row.origin !== 'string' || !row.origin) mlo_invalid_response();
					const password = uci.get('wireless', id, 'key');
					const base = uci.state.values.wireless && uci.state.values.wireless[id];
					if (!base || (password ?? null) !== (base.key ?? null))
						throw { code: 'pending_changes' };
					if (request.action !== 'close' && /^sae(?:\+|$)/.test(uci.get('wireless', id, 'encryption')) &&
					    password !== uci.get('wireless', section_id, 'key')) throw { code: 'password_mismatch' };
					retained.push({ id, key: 'key', value: password });
					const saved = uci.get('wireless', id, 'mtk_mlo_origin');
					const origin = row.origin && JSON.parse(row.origin);
					if (saved && request.action !== 'create') {
						const original = JSON.parse(saved);
						if (!original || !original.member || original.member.section !== id ||
						    original.member.device !== uci.get('wireless', id, 'device') ||
						    !original.original || original.count !== rows.length) mlo_invalid_response();
						const target = row.origin ? origin && origin.original : row.after;
						for (const key of keys) {
							const old = original.original[key], next = target && target[key];
							if (!old || !next || old.present !== next.present ||
							    (old.present && old.value !== next.value)) throw { code: 'conflict' };
						}
					}
					if (row.origin) {
						if (!origin || !origin.member || !origin.original || origin.count !== rows.length ||
						    origin.ssid !== request.payload.ssid || origin.member.section !== id ||
						    origin.member.device !== uci.get('wireless', id, 'device')) mlo_invalid_response();
					}
					seen.add(id);
					for (const key of keys) {
						const before = row.before[key], after = row.after[key];
						if (!before || typeof before.present !== 'boolean' ||
						    !after || typeof after.present !== 'boolean' ||
						    (after.present && typeof after.value !== 'string')) mlo_invalid_response();
						if (request.action !== 'close' && (!after.present ||
						    after.value !== (key === 'ssid' ? request.payload.ssid : '1')))
							mlo_invalid_response();
						const value = uci.get('wireless', id, key);
						if (before.present ? value !== before.value : value != null)
							throw { code: 'pending_changes' };
					}
				}
				for (const row of rows) {
					for (const key of keys) {
						const field = row.after[key];
						stage(row.section, key, field.present ? field.value : null);
					}
					stage(row.section, 'mtk_mlo_origin', row.origin || null);
				}
			}
			catch (error) {
				if (open()) mlo_show_save_error(error, request.payload.members);
				throw new Error(mlo_error_text(error.code));
			}
		};

		// A failed rpcd batch may leave just some fields in the session.
		// Discard only our unsent client-side edits, never another form's changes.
		const undo = [];
		state.saving = true;
		return save.call(this, async function() {
			await prepare.apply(this, arguments);
			if (!open()) throw new Error(mlo_error_text('conflict'));
			const base = uci.state.values.wireless;
			for (const write of writes) {
				const { id, key, value } = write;
				if (!base || !base[id]) throw new Error(mlo_error_text('conflict'));
				const prior = uci.get('wireless', id, key);
				if (matches(write)) continue;
				const changed = uci.state.changes.wireless;
				const deleted = uci.state.deletes.wireless;
				const dirty = (changed && changed[id] && changed[id][key] != null) ||
					(deleted && deleted[id] && deleted[id][key]);
				undo.push(() => {
					if (uci.state.values.wireless !== base || !matches(write)) return;
					if (dirty) {
						uci.set('wireless', id, key, prior);
						return;
					}
					const tree = value == null ? uci.state.deletes : uci.state.changes;
					const row = tree.wireless && tree.wireless[id];
					if (!row || row === true) return;
					delete row[key];
					if (!Object.keys(row).length) delete tree.wireless[id];
				});
				if (value == null) uci.unset('wireless', id, key);
				else uci.set('wireless', id, key, value);
			}
			if (!intact()) throw new Error(mlo_error_text('conflict'));
		}, silent).then(async result => {
			if (writes.length) {
				await ui.changes.init();
				if (!intact()) {
					if (open()) mlo_show_save_error({ code: 'pending_changes' });
					throw new Error(mlo_error_text('pending_changes'));
				}
			}
			// A late completion must not close a newly opened editor.
			if (!open()) throw new Error(mlo_error_text('conflict'));
			return result;
		}, async error => {
			if (undo.length) {
				for (const restore of undo.reverse()) restore();
				await ui.changes.init();
			}
			throw error;
		}).finally(() => { state.saving = false; });
	};
}

function mlo_stage_action(state, value) {
	if (state.pending || value == null) return;
	if (String(value) === '0') {
		if (state.group) state.request = { action: 'close', payload: { id: Number(state.group.id) } };
	}
	else if (state.payload && (state.operation === 'create' || state.operation === 'edit')) {
		state.request = { action: state.operation, payload: state.payload };
	}
}

function mlo_install_inline_styles() {
	if (document.getElementById('mlo-inline-styles'))
		return;

	var style = E('style', { 'id': 'mlo-inline-styles' }, `
.mlo-inline-control { display: inline-flex; align-items: center; }
.mlo-inline-row .mlo-member-list { display: flex; width: 100%; flex-direction: column; align-items: flex-start; gap: .35rem; }
.mlo-inline-row .mlo-member-choice { display: flex; align-items: center; justify-content: flex-start; gap: .55rem; width: max-content; max-width: 100%; line-height: 1.5; }
.mlo-inline-row .mlo-member-choice input[type="checkbox"] { flex: 0 0 1rem; width: 1rem !important; min-width: 1rem !important; height: 1rem !important; margin: 0; }
.mlo-inline-row .mlo-inline-ssid { width: 16rem; max-width: 100%; min-width: 0; }
.mlo-inline-row .mlo-inline-note { margin: .25rem 0; line-height: 1.5; }
.mlo-inline-row .mlo-summary-list { display: grid; width: min(100%, 42rem); }
.mlo-inline-row .mlo-summary-item { display: grid; grid-template-columns: 4.5rem minmax(0, 1fr) minmax(0, 1fr); gap: .5rem; padding: .3rem .2rem; border-bottom: 1px solid var(--border-color, rgba(127,127,127,.35)); color: inherit; line-height: 1.5; }
.mlo-inline-row .mlo-summary-item > span { min-width: 0; overflow-wrap: anywhere; }
.mlo-inline-row .mlo-summary-head { font-weight: 600; opacity: .8; }
.mlo-inline-row .mlo-summary-item.mlo-summary-single { grid-template-columns: 4.5rem minmax(0, 1fr); }
.mlo-inline-row .mlo-inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
.mlo-inline-row .mlo-inline-message { margin: .25rem 0; line-height: 1.5; }
.mlo-inline-row .mlo-inline-member { display: flex; gap: .6rem; line-height: 1.5; padding: .2rem 0; }
.mlo-inline-row .mlo-inline-member > :first-child { flex: 0 0 4.5rem; }
@media screen and (max-width: 600px) {
	.mlo-inline-row .mlo-inline-ssid { width: 100%; min-width: 0; }
	.mlo-inline-row .mlo-summary-item { grid-template-columns: 3.5rem minmax(0, 1fr) minmax(0, 1fr); gap: .25rem; }
	.mlo-inline-row .mlo-summary-item.mlo-summary-single { grid-template-columns: 3.5rem minmax(0, 1fr); }
}
`);
	document.head.appendChild(style);
}

function mlo_summary_item(cells, single) {
	return E('div', { 'class': 'mlo-summary-item' + (single ? ' mlo-summary-single' : '') },
		cells.map(function(value) { return E('span', {}, value); }));
}

function mlo_render_group_editor(state, section_id, group) {
	var inventory = mlo_normalize_list(state.status && state.status.inventory);
	var editing = !!group;
	var member_ids = editing ? mlo_normalize_group(group).members.map(function(member) { return member.section; }) : [];
	var candidates = inventory.filter(function(item) {
		return item.eligible !== false && !item.disabled && (!item.grouped || (editing && member_ids.indexOf(item.section) >= 0));
	});
	var selected = [];
	if (editing) {
		selected = member_ids.slice();
	}
	else if (state.operation == 'create' && state.payload) {
		selected = state.payload.members.slice();
	}
	else {
		var by_device = {};
		candidates.sort(function(a, b) {
			var order = { '2.4G': 0, '5G': 1, '6G': 2 };
			return (order[a.band] || 0) - (order[b.band] || 0);
		});
		var current = candidates.filter(function(item) { return item.section == section_id; })[0];
		if (current) {
			selected.push(current.section);
			by_device[current.device] = true;
		}
		candidates.forEach(function(item) {
			if (selected.length < 3 && !by_device[item.device]) {
				selected.push(item.section);
				by_device[item.device] = true;
			}
		});
	}

	var list = E('div', { 'class': 'mlo-member-list' });
	var inputs = [];
	candidates.forEach(function(item) {
		var is_current = item.section == section_id;
		var checkbox = E('input', { 'type': 'checkbox', 'value': item.section, 'disabled': editing || is_current || null });
		checkbox.checked = selected.indexOf(item.section) >= 0;
		inputs.push(checkbox);
		list.appendChild(E('label', { 'class': 'mlo-member-choice' }, [ checkbox, E('strong', {}, item.band + ' · ' + item.ssid) ]));
	});
	if (!candidates.length || !candidates.some(function(item) { return item.section == section_id; }))
		list.appendChild(E('p', { 'class': 'alert-message warning mlo-inline-note' }, _('This access point is not available for MLO.')));
	var member_help = E('p', { 'class': 'cbi-value-description mlo-inline-note' }, _('Choose two or three radios on different bands.'));
	var capacity_help = state.status && state.status.capabilities && state.status.capabilities.max_groups == 1 ?
		E('p', { 'class': 'cbi-value-description mlo-inline-note' }, _('This driver supports one MLO group; close it before creating another.')) : null;

	var ssid = E('input', { 'type': 'text', 'class': 'cbi-input-text mlo-inline-ssid', 'maxlength': '32', 'autocomplete': 'off' });
	var preferred = candidates.filter(function(item) { return item.band == '5G'; })[0] || candidates[0];
	ssid.value = editing ? group.members[0].ssid :
		(state.operation == 'create' && state.payload ? state.payload.ssid : (preferred ? preferred.ssid : ''));
	var ssid_help = E('p', { 'class': 'cbi-value-description mlo-inline-note' }, _('The selected access points will use this name.'));
	var password = E('span', { 'class': 'mlo-inline-note' }, _('Keep existing password'));
	var summary = E('div', { 'class': 'mlo-summary-list mlo-change-summary' });
	var message = E('p', { 'class': 'mlo-inline-message' }, _('Review the changes again after changing the selection or wireless name.'));
	var preview_button = E('button', { 'class': 'cbi-button cbi-button-action' }, _('Review changes'));
	var stage_text = E('p', { 'class': 'cbi-value-description mlo-inline-note' }, _('Save this interface, then choose Save & Apply.'));
	var preview_generation = 0, active_preview_key = null;
	var current_request = function() {
		var members = inputs.filter(function(input) { return input.checked; }).map(function(input) { return input.value; });
		var request = { members: members, ssid: ssid.value };
		if (editing) request.group_id = Number(group.id);
		return request;
	};
	var invalidate = function() {
		preview_generation++;
		active_preview_key = null;

		state.operation = null;
		state.payload = null;
		state.preview = null;
		state.editor.previewed = false;
		if (state.refreshValidation)
			state.refreshValidation();
		while (summary.firstChild) summary.removeChild(summary.firstChild);
		message.textContent = _('Review the changes again after changing the selection or wireless name.');
		preview_button.style.display = '';
		preview_button.disabled = false;
		state.refreshRows();
	};
	inputs.forEach(function(input) { input.addEventListener('change', invalidate); });
	ssid.addEventListener('input', invalidate);
	preview_button.addEventListener('click', function() {
		var chosen = inputs.filter(function(input) { return input.checked; }).map(function(input) { return input.value; });
		if (chosen.length < 2 || chosen.length > 3) {
			message.textContent = _('Select two or three access points.');
			return;
		}
		var devices = {};
		for (var i = 0; i < chosen.length; i++) {
			var item = candidates.filter(function(candidate) { return candidate.section == chosen[i]; })[0];
			if (!item || devices[item.device]) {
				message.textContent = _('Select one access point per radio.');
				return;
			}
			devices[item.device] = true;
		}
		if (chosen.indexOf(section_id) < 0) {
			message.textContent = _('Include the access point currently being edited.');
			return;
		}
		var payload = { members: chosen.slice(), ssid: String(ssid.value) };
		if (editing) payload.group_id = Number(group.id);
		var fingerprint = mlo_request_fingerprint(payload);
		var generation = ++preview_generation;
		active_preview_key = fingerprint;
		preview_button.disabled = true;
		state.operation = state.payload = state.preview = null;
		state.editor.previewed = false;
		state.refreshValidation();
		mlo_rpc('/usr/sbin/mtwifi-mlo-status', 'preview', JSON.parse(JSON.stringify(payload))).then(function(result) {
			if (generation != preview_generation || active_preview_key != fingerprint) return;
			if (mlo_request_fingerprint(current_request()) != fingerprint) { invalidate(); return; }
			if (!result || typeof result.revision != 'string' || !Array.isArray(result.members)) {
				message.textContent = mlo_error_text('invalid_response');
				preview_button.disabled = false;
				return;
			}
			while (summary.firstChild) summary.removeChild(summary.firstChild);
			summary.appendChild(mlo_summary_item([ _('Frequency'), _('Current name'), _('New name') ], false));
			summary.lastChild.classList.add('mlo-summary-head');
			result.members.forEach(function(member) {
				summary.appendChild(mlo_summary_item([ member.band, member.ssid, result.ssid ], false));
			});
			message.textContent = _('Security settings match. Password and security settings will remain unchanged.');
			state.operation = editing ? 'edit' : 'create';
			var reviewed_members = payload.members.slice();
			state.payload = editing ? { id: Number(group.id), members: reviewed_members, ssid: payload.ssid, revision: result.revision } :
				{ members: reviewed_members, ssid: payload.ssid, revision: result.revision };
			state.preview = { members: reviewed_members.slice(), ssid: payload.ssid, revision: result.revision };
			state.editor.previewed = true;
			if (state.refreshValidation)
				state.refreshValidation();

			preview_button.style.display = 'none';
			state.refreshRows();
		}).catch(function(error) {
			if (generation != preview_generation || active_preview_key != fingerprint) return;
			if (mlo_request_fingerprint(current_request()) != fingerprint) { invalidate(); return; }
			message.textContent = mlo_error_text(error.code);
			preview_button.disabled = false;
		});
	});

	return {
		members: E('div', {}, [ list, member_help, capacity_help ]),
		ssid: E('div', {}, [ ssid, ssid_help ]),
		password: password,
		summary: summary,
		actions: E('div', {}, [ message, E('div', { 'class': 'mlo-inline-actions' }, [ preview_button, stage_text ]) ])
	};
}

function mlo_render_group_status(state, section_id) {
	var group = state.group;
	var label = group.state == 'saved' ?
		(group.runtime == 'links_confirmed' ? _('MLO links confirmed at apply') :
		 (group.runtime == 'config_applied' ? _('Configuration applied · MLO link unverified') : _('Saved · runtime not verified'))) :
		(group.state == 'applying' ? _('Applying') :
		(group.state == 'recovery_pending' ? _('Waiting for wireless confirmation') :
		(group.state == 'restore_failed' ? _('Restore failed') : _('Needs attention'))));
	var member_list = E('div', { 'class': 'mlo-summary-list' });
	group.members.forEach(function(member) {
		member_list.appendChild(mlo_summary_item([ member.band, member.ssid ], true));
	});
	var manage = E('button', { 'class': 'cbi-button cbi-button-action', 'click': function() {
		state.editing = true;
		state.refreshRows();
	} }, _('Manage'));
	var close = E('button', { 'class': 'cbi-button cbi-button-negative', 'click': function() {
		state.checkbox.checked = false;
		state.checkbox.dispatchEvent(new Event('change', { bubbles: true }));
	} }, _('Close and restore'));
	manage.disabled = close.disabled = state.pending;
	var actions = [];
	if (state.can_create)
		actions.push(manage);
	actions.push(close);
	return E('div', {}, [ E('p', { 'class': 'mlo-inline-note' }, label), member_list, E('div', { 'class': 'mlo-inline-actions' }, actions) ]);
}

function mlo_render_restore_summary(state) {
	var members = E('div', { 'class': 'mlo-summary-list' });
	state.group.members.forEach(function(member) {
		members.appendChild(mlo_summary_item([ member.band, member.original_ssid || member.ssid ], true));
	});
	return E('div', {}, [
		E('p', { 'class': 'mlo-inline-note' }, _('The original wireless names will be restored.')),
		members,
		E('p', { 'class': 'cbi-value-description mlo-inline-note' }, _('Passwords, security settings and network bindings will not change.')),
		E('p', { 'class': 'cbi-value-description mlo-inline-note' }, _('Your settings will be checked before restoring. If they changed elsewhere, you will be asked what to do.'))
	]);
}

function mlo_add_display_option(section, state, section_id, key, title, render_value) {
	var row = section.taboption('general', form.DummyValue, key, title);
	row.retain = true;
	row.cfgvalue = function() { return ''; };
	row.parse = function() { return Promise.resolve(); };
	row.write = function() {};
	row.remove = function() {};
	row.renderWidget = function() { return render_value(); };
	var render = row.render;
	row.render = function(option_index, id, in_table) {
		return render.call(this, option_index, id, in_table).then(function(node) {
			node.classList.add('mlo-inline-row', 'mlo-inline-row-' + key);
			state.rows[key] = node;
			state.refreshRows();
			return node;
		});
	};
	return row;
}

function mlo_legacy_members(status) {
	if (!status) return [];
	return mlo_normalize_list(status && status.inventory).filter(function(item) {
		return item.legacy === true && !item.managed;
	});
}

function mlo_legacy_removal_members(state) {
	var members = mlo_legacy_members(state.status);
	if (!members.length || state.request ||
		mlo_normalize_list(state.status && state.status.groups).length)
		throw new Error('legacy_conflict');
	/* Validate the entire set before staging anything. */
	members.forEach(function(item) {
		var group = uci.get('wireless', item.section, 'mldgroup');
		var flag = uci.get('wireless', item.section, 'mlo');
		if (uci.get('wireless', item.section, 'device') !== item.device ||
			uci.get('wireless', item.section, 'mode') !== 'ap' ||
			uci.get('wireless', item.device, 'type') !== 'mtwifi' ||
			(group != null && group !== '') || ['1', 'true', 'yes'].indexOf(String(flag)) < 0)
			throw new Error('legacy_conflict');
	});
	return members;
}

function mlo_stage_legacy_removal(state) {
	mlo_legacy_removal_members(state);
	/* Keep this in the modal until Save. Normal LuCI Save & Apply handles
	 * commit, reload and rollback; Cancel must leave the UCI cache alone.
	 */
	state.legacy_cleanup_staged = true;
	if (state.checkbox) { state.checkbox.checked = false; state.checkbox.disabled = true; }
	state.operation = state.payload = state.preview = null;
	state.refreshRows();
}

function add_mlo_interface_option(section, section_id, radioNet) {
	var device = radioNet.getWifiDeviceName();
	var htmode = uci.get('wireless', device, 'htmode') || '';
	if (uci.get('wireless', device, 'type') != 'mtwifi')
		return;

	mlo_install_inline_styles();
	var state = { status: null, group: null, operation: null, payload: null, preview: null, checkbox: null, rows: {}, editing: false, editor: null,
		can_create: radioNet.getMode() == 'ap' && uci.get('wireless', section_id, 'wds') != '1' &&
			uci.get('wireless', section_id, 'mwds') != '1' && /^EHT/.test(htmode) };
	var option = section.taboption('general', form.Flag, '_mlo_enabled', _('Enable MLO'), _('MLO is off by default. Choose radios to create a group; security and passwords are not changed.'));
	mlo_bind_save(section, state, section_id);
	option.forcewrite = true;
	option.optional = false;
	option.rmempty = false;
	state.refreshRows = function() {
		var enabled = !!(state.checkbox && state.checkbox.checked);
		var editor_visible = enabled && (!state.group || state.editing);
		var visibility = {
			_mlo_legacy: mlo_legacy_members(state.status).length > 0,
			_mlo_members: editor_visible,
			_mlo_ssid: editor_visible,
			_mlo_password: editor_visible,
			_mlo_summary: editor_visible && !!(state.editor && state.editor.previewed),
			_mlo_actions: editor_visible,
			_mlo_status: enabled && !!state.group && !state.editing,
			_mlo_restore: !enabled && !!state.group
		};
		Object.keys(visibility).forEach(function(key) {
			if (state.rows[key])
				state.rows[key].style.display = visibility[key] ? '' : 'none';
		});
	};
	state.getEditor = function() {
		if (!state.editor)
			state.editor = mlo_render_group_editor(state, section_id, state.group);
		return state.editor;
	};
	state.refreshValidation = function() {
		var widget = option.getUIElement(section_id);
		if (widget)
			widget.triggerValidation();
	};
	option.enabled = '1';
	option.disabled = '0';
	option.default = '0';
	option.retain = true;
	option.depends('mode', 'ap');
	option.load = function(id) {
		return mlo_rpc('/usr/sbin/mtwifi-mlo-status', 'status', {}).then(function(status) {
			mlo_session_status(state, status);
			state.status = status;
			state.group = mlo_group_for_section(status, id);
			return state.group ? '1' : '0';
		});
	};
	option.cfgvalue = function(id) {
		return state.group ? '1' : '0';
	};
	option.validate = function(id, value) {
		value = option.formvalue(id);
		if (!state.group && String(value) == '1' &&
		    (state.operation != 'create' || !state.payload || !state.preview || !mlo_same_payload(state.payload, state.preview)))
			return _('Review the MLO changes before saving this interface.');
		if (state.group && state.editing && String(value) == '1' &&
		    (state.operation !== 'edit' || !mlo_same_payload(state.payload, state.preview)))
			return _('Review the MLO changes before saving this interface.');
		return true;
	};
	option.write = function(id, value) {
		mlo_stage_action(state, value);
	};
	option.remove = function() {};
	option.renderWidget = function(id, option_index, cfgvalue) {
		var widget = form.Flag.prototype.renderWidget.call(this, id, option_index, cfgvalue);
		var checkbox = widget.querySelector('input[type="checkbox"]');
		state.checkbox = checkbox;
		var caps = state.status && state.status.capabilities;
		var at_capacity = !state.group && caps && state.status.groups && state.status.groups.length >= caps.max_groups;
		checkbox.disabled = state.pending || (!state.can_create && !state.group) || !!at_capacity ||
			mlo_legacy_members(state.status).length > 0 || state.legacy_cleanup_staged;
		checkbox.addEventListener('change', state.refreshRows);
		var control = E('div', { 'class': 'mlo-inline-control' }, widget);
		setTimeout(state.refreshRows, 0);
		return control;
	};

	mlo_add_display_option(section, state, section_id, '_mlo_legacy', _('Legacy MLO settings'), function() {
		var note = E('p', { 'class': 'cbi-value-description' },
			_('Legacy MLO flags occupy these radios. Turn off the old group before choosing radios.'));
		var button = E('button', { 'type': 'button', 'class': 'cbi-button cbi-button-action',
			'disabled': mlo_normalize_list(state.status && state.status.groups).length > 0 || null },
			_('Stage legacy MLO removal'));
		button.addEventListener('click', function() {
			try {
				mlo_stage_legacy_removal(state);
				button.disabled = true;
				note.textContent = _('Save this interface, then choose Save & Apply. Reopen it to select MLO radios.');
			} catch (error) {
				note.textContent = _('Wireless settings changed. Reload this page before clearing legacy MLO flags.');
			}
		});
		return E('div', {}, [ note, button, E('p', { 'class': 'cbi-value-description' },
			_('Only legacy MLO flags are cleared. Wireless names, passwords and network bindings are preserved.')) ]);
	});
	mlo_add_display_option(section, state, section_id, '_mlo_members', _('Select radios'), function() { return state.getEditor().members; });
	mlo_add_display_option(section, state, section_id, '_mlo_ssid', _('Wireless name'), function() { return state.getEditor().ssid; });
	mlo_add_display_option(section, state, section_id, '_mlo_password', _('Password'), function() { return state.getEditor().password; });
	mlo_add_display_option(section, state, section_id, '_mlo_summary', _('Change summary'), function() { return state.getEditor().summary; });
	mlo_add_display_option(section, state, section_id, '_mlo_actions', _('Actions'), function() { return state.getEditor().actions; });
	mlo_add_display_option(section, state, section_id, '_mlo_status', _('MLO status'), function() {
		return state.group ? mlo_render_group_status(state, section_id) : E('span', {});
	});
	mlo_add_display_option(section, state, section_id, '_mlo_restore', _('Restore'), function() {
		return state.group ? mlo_render_restore_summary(state) : E('span', {});
	});
}

function mlo_show_save_error(error) {
	ui.showModal(_('MLO was not applied'), [
		E('p', {}, mlo_error_text(error && error.code)),
		E('div', { 'class': 'button-row' }, E('button', { 'class': 'btn cbi-button', 'click': ui.hideModal }, _('Close')))
	]);
}

function profileOption(section, key, title, values, description) {
	const o = section.taboption('advanced', form.ListValue, key, title,
		description || _('Leave unset to preserve the profile setting.'));
	o.value('', _('Use profile setting'));
	(values || [['1', _('Enabled')], ['0', _('Disabled')]]).forEach(v => o.value(v[0], v[1]));
	o.optional = true;
	o.rmempty = true;
	o.retain = true;
	return o;
}

function featureFlag(section, key, title) {
	const o = section.taboption('advanced', form.Flag, key, title);
	o.default = o.enabled;
	o.rmempty = false;
	o.retain = true;
	return o;
}

function radioFeature(option, prefixes, modes, device) {
	// Interface options depend on the radio's frequency widget, not a
	// same-name field in the wifi-iface section. Use a fully qualified ID.
	const field = device ? 'wireless.%s._freq'.format(device) : '_freq';
	for (const prefix of prefixes)
		for (const width of [20, 40, 80, 160, 320]) {
			if (width == 320 && prefix != 'EHT') continue;
			const suffixes = width == 320 ? ['', '-1', '-2'] : [''];
			for (const suffix of suffixes)
				for (const mode of modes || ['']) {
					const dependency = { [field]: prefix + width + suffix, '!contains': true };
					if (mode) dependency.mode = mode;
					option.depends(dependency);
				}
		}
	return option;
}

function addDeviceOptions(section, radioNet, CountryValue) {
	const device = radioNet.getWifiDeviceName();
	const band = uci.get('wireless', device, 'band');
	let o = section.taboption('general', CountryValue, 'country', _('Country Code'));
	o.wifiNetwork = radioNet;
	o = section.taboption('general', form.Value, 'txpower', _('Maximum transmit power'), _('Percentage of the driver power limit. Regulatory and calibration limits still apply.'));
	o.datatype = 'and(uinteger,range(1,100))';
	o.placeholder = '100';
	if (['2g', '5g', '6g'].includes(band)) {
		const maximum = { '2g': 14, '5g': 196, '6g': 233 }[band];
		const onAutoChannel = { _freq: 'auto', '!contains': true };
		o = section.taboption('advanced', form.ListValue, 'acs_alg', _('Automatic channel selection algorithm'));
		o.value('', _('Default (channel busy time)'));
		o.value('1', _('AP count'));
		o.value('2', _('Channel load (CCA)'));
		o.value('3', _('Channel busy time'));
		o.retain = true;
		o.depends(onAutoChannel);
		for (const [key, title, description] of [
			['chanlist', _('Allowed primary channels'), _('Automatic selection may use these channels or channel ranges such as 36-48. Leave empty to use the radio channel list.')],
			['acs_skiplist', _('Excluded channels'), _('Automatic selection skips these additional channels.')]
		]) {
			const ranges = key == 'chanlist';
			o = section.taboption('advanced', form.DynamicList, key, title, description);
			o.retain = true;
			o.depends(onAutoChannel);
			o.cfgvalue = function(id) {
				const saved = uci.get('wireless', id, key) ??
					(ranges ? uci.get('wireless', id, 'channels') ?? uci.get('wireless', id, 'channel_list') : null);
				return L.toArray(saved).flatMap(value =>
					String(value).split(/[;\s]+/).filter(Boolean));
			};
			if (ranges) {
				o.write = function(id, value) {
					uci.unset('wireless', id, 'channels');
					uci.unset('wireless', id, 'channel_list');
					return uci.set('wireless', id, key, value);
				};
				o.remove = function(id) {
					uci.unset('wireless', id, 'channels');
					uci.unset('wireless', id, 'channel_list');
					return uci.unset('wireless', id, key);
				};
			}
			o.validate = function(id, value) {
				for (let entry of L.toArray(value)) {
					if (!entry) continue;
					const match = String(entry).match(ranges ? /^(\d{1,3})(?:-(\d{1,3}))?$/ : /^(\d{1,3})$/);
					if (!match || +match[1] < 1 || +(match[2] ?? match[1]) < +match[1] || +(match[2] ?? match[1]) > maximum)
						return _('Enter valid channel numbers for this frequency band.');
				}
				return true;
			};
		}
		if (band == '5g') {
			o = section.taboption('advanced', form.Flag, 'acs_exclude_dfs', _('Exclude DFS channels from automatic selection'));
			o.retain = true;
			o.depends(onAutoChannel);
		}
		if (band == '6g') {
			o = section.taboption('advanced', form.Flag, 'psc_acs', _('Use 6 GHz preferred scanning channels'),
				_('Select a primary channel from the 6 GHz PSC list using a channel load algorithm.'));
			o.retain = true;
			o.depends(onAutoChannel);
		}
	}
	if (band == '5g') {
		profileOption(section, 'vht_1024', _('VHT 1024-QAM (5 GHz)'), null,
			_('Vendor VHT extension; this is separate from HE/EHT QAM negotiation.'));
		profileOption(section, 'doth', _('IEEE 802.11h (DFS)'));
		profileOption(section, 'dfs', _('DFS'));
		profileOption(section, 'zw_dfs', _('Zero-Wait DFS'));
	}
	radioFeature(featureFlag(section, 'he_ldpc', _('HE LDPC (all AP BSSIDs)')), ['HE', 'EHT']);
	featureFlag(section, 'tx_burst', _('Transmit Burst'));
	profileOption(section, 'tx_preamble', _('Transmit Preamble'), [
		['0', _('Long')], ['1', _('Short')], ['2', _('Auto')]
	]);
	radioFeature(featureFlag(section, 'mu_beamformer', _('MU-MIMO beamforming')), ['VHT', 'HE', 'EHT']);
	radioFeature(profileOption(section, 'itxbfen', _('Implicit transmit beamforming')), ['VHT', 'HE', 'EHT']);
	radioFeature(profileOption(section, 'sre_enable', _('MediaTek spatial reuse')), ['HE', 'EHT']);
	profileOption(section, 'vow_airtime_fairness_en', _('MediaTek airtime fairness'));
	o = section.taboption('advanced', form.ListValue, 'twt', _('Target Wake Time'));
	[['0', _('Disabled')], ['1', _('Individual TWT')],
	 ['2', _('Broadcast TWT')], ['3', _('Individual and broadcast TWT')]].forEach(v => o.value(...v));
	o.default = '3';
	o.optional = false;
	o.rmempty = false;
	radioFeature(o, ['HE', 'EHT']);
	radioFeature(featureFlag(section, 'eht_restricted_twt', _('EHT Restricted TWT')), ['EHT']);
	if (band == '2g') {
		o = section.taboption('advanced', form.Flag, 'noscan', _('Force 40MHz mode'),
			_('Always use 40 MHz even when the secondary channel overlaps. This does not comply with IEEE 802.11n coexistence requirements.'));
		o.rmempty = true;
		o = section.taboption('advanced', form.Flag, 'legacy_rates', _('Allow legacy 802.11b rates'));
		o.rmempty = true;
	}
	o = section.taboption('advanced', form.ListValue, 'cell_density', _('Coverage cell density'));
	[['0', _('Disabled')], ['1', _('Normal')], ['2', _('High')], ['3', _('Very High')]].forEach(v => o.value(...v));
	o.optional = true;
	o = section.taboption('advanced', form.Value, 'distance', _('Distance Optimization'), _('Distance to the farthest client in meters.'));
	o.datatype = 'and(uinteger,range(0,114750))';
	o.placeholder = '0';
	if (uci.get('wireless', device, 'dbdc_main') == '1') {
		o = section.taboption('advanced', form.Value, 'beacon_int', _('Beacon Interval'));
		o.datatype = 'and(uinteger,range(20,999))';
		o.placeholder = '100';
	}
	o = section.taboption('advanced', form.Flag, 'whnat', _('Wireless HWNAT'));
	o.rmempty = false;
	o.retain = true;
	o.default = o.enabled;
	o.whnatOwners = {};
	o.load = function(id) {
		return fs.exec('/sbin/l1util', ['whnat']).then(result => {
			if (result.code != 0) throw new Error(_('Failed to load the wireless configuration'));
			this.whnatOwners = JSON.parse(result.stdout);
			const owner = this.whnatOwners[id];
			if (!owner || uci.get('wireless', owner, 'type') != 'mtwifi')
				throw new Error(_('Failed to load the wireless configuration'));
			return this.cfgvalue(id);
		});
	};
	o.cfgvalue = function(id) { return uci.get('wireless', this.whnatOwners[id] || id, 'whnat') || this.enabled; };
	o.write = function(id, value) {
		const owner = this.whnatOwners[id];
		if (!owner || uci.get('wireless', owner, 'type') != 'mtwifi')
			throw new Error(_('Failed to load the wireless configuration'));
		uci.set('wireless', owner, 'whnat', value);
	};
	o.remove = function(id) { this.write(id, this.enabled); };
}

function addIfaceOptions(section, id, radioNet) {
	add_mlo_interface_option(section, id, radioNet);
	const mwds = profileOption(section, 'mwds', _('MediaTek mWDS'), null,
		_('Use MediaTek four-address bridging with a peer configured for mWDS.'));
	mwds.depends('mode', 'ap');
	mwds.depends('mode', 'sta');
	const repeater = section.taboption('advanced', form.Flag, 'mac_repeater', _('MAC address repeater'),
		_('Enable MAC address translation on this uplink. Locking the BSSID does not enable it.'));
	repeater.retain = true;
	repeater.depends({ mode: 'sta', mwds: '0' });
	repeater.depends({ mode: 'sta', mwds: '' });
	const rsn = profileOption(section, 'rsn_overriding', _('RSN overriding'), null,
		_('Use the radio policy when this setting is empty. Standard RSN information takes priority.'));
	rsn.depends('mode', 'sta');
	rsn.depends('mode', 'sta-wds');
	for (const [key, title] of [
		['mumimo_dl', _('MU-MIMO DL')], ['mumimo_ul', _('MU-MIMO UL')],
		['ofdma_dl', _('OFDMA DL')], ['ofdma_ul', _('OFDMA UL')],
		['amsdu', _('A-MSDU')], ['autoba', _('Auto Block ACK')], ['uapsd', _('U-APSD')]
	]) {
		const o = featureFlag(section, key, title);
		if (['mumimo_dl', 'mumimo_ul', 'ofdma_dl', 'ofdma_ul'].includes(key))
			radioFeature(o, ['HE', 'EHT'], ['ap', 'ap-wds'], radioNet.getWifiDeviceName());
		else {
			o.depends('mode', 'ap');
			o.depends('mode', 'ap-wds');
		}
	}
	for (const [key, title, datatype, placeholder] of [
		['kicklow', _('Kick low RSSI station threshold'), 'and(integer,range(-100,0))', '0'],
		['assocthres', _('Station associate threshold'), 'and(integer,range(-100,0))', '0'],
		['frag', _('Fragmentation Threshold'), 'and(uinteger,range(256,2346))', '2346'],
		['rts', _('RTS/CTS Threshold'), 'and(uinteger,range(0,2347))', '2347']
	]) {
		const o = section.taboption('advanced', form.Value, key, title);
		o.datatype = datatype;
		o.placeholder = placeholder;
		o.optional = true;
		o.depends('mode', 'ap');
		o.depends('mode', 'ap-wds');
	}
}

return baseclass.extend({
	addDeviceOptions, addIfaceOptions,
	loadCapabilities, supportsApVlan, hasVlanSettings, validateVlan
});
