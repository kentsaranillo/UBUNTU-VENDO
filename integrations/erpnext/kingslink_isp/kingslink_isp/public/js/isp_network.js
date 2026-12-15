/* Native network inventory and explicitly reviewed queued operations. Reads stay cached. */
frappe.provide("kingslink_isp.ui");
(() => {
	const ui = kingslink_isp.ui;
	const labels = { refresh: __("Refresh device"), reboot: __("Reboot"), wifi: __("Change Wi-Fi") };
	const reason = value => { const text = String(value || "").trim(); if (text.length < 3 || text.length > 500) throw new Error(__("Enter a reason from 3 to 500 characters.")); return text; };
	if (!ui.network) ui.network = {
		action_dialog({ onu, operation, current, on_complete }) {
			if (!Object.hasOwn(labels, operation) || !onu.capabilities?.[operation]) return;
			const warnings = { refresh: __("Queues a device read. A new sample is required before results are observed."), reboot: __("A reboot can interrupt service. An acknowledgement does not confirm that the device restarted."), wifi: __("Wi-Fi changes can disconnect users. The password is never read back.") };
			const fields = [{ fieldtype: "HTML", options: `<p>${warnings[operation]}</p>` }];
			if (operation === "wifi") fields.push({ fieldtype: "Data", fieldname: "ssid", label: __("New SSID"), reqd: 1 }, { fieldtype: "Password", fieldname: "wifi_password", label: __("New Wi-Fi password"), reqd: 1 });
			fields.push({ fieldtype: "Small Text", fieldname: "reason", label: __("Reason"), reqd: 1 }, { fieldtype: "Check", fieldname: "confirmed", label: __("Queue this operation for this device"), reqd: 1 });
			return ui.rpc_dialog({ title: labels[operation], primary: __("Queue operation"), fields, operation: "queue_network_action", current, payload: values => {
				if (!values.confirmed) throw new Error(__("Confirm this device operation."));
				const payload = { onu: onu.name, operation, request_id: ui.uuid(), expected_revision: Number(onu.configuration_revision), reason: reason(values.reason), confirmed: 1 };
				if (operation === "wifi") {
					const ssid = String(values.ssid || "").trim(), password = String(values.wifi_password || "");
					if (!ssid || ssid.length > 32 || password.length < 8 || password.length > 63) throw new Error(__("Enter an SSID up to 32 characters and a Wi-Fi password from 8 to 63 characters."));
					payload.ssid = ssid; payload.wifi_password = password;
				}
				return payload;
			}, on_complete: result => { frappe.show_alert({ message: __("Action saved: {0}", [result?.action?.state || __("Pending")]), indicator: "blue" }); on_complete?.(result); } });
		},
		cancel_dialog({ action, current, on_complete }) {
			if (action.state !== "Queued" || action.submitted_at) return;
			return ui.rpc_dialog({ title: __("Cancel queued operation"), primary: __("Cancel operation"), operation: "cancel_network_action", retryable: false, current, fields: [
				{ fieldtype: "Small Text", fieldname: "reason", label: __("Reason"), reqd: 1 },
				{ fieldtype: "Check", fieldname: "confirmed", label: __("Cancel this operation before it is submitted"), reqd: 1 },
			], payload: values => { if (!values.confirmed) throw new Error(__("Confirm cancellation.")); return { action: action.name, expected_modified: action.modified, reason: reason(values.reason) }; }, on_complete });
		},
		olt_dialog({ olt, current, on_complete }) {
			return ui.rpc_dialog({ title: __("Record OLT observation"), operation: "record_olt_sample", current, retryable: false, fields: [
				{ fieldtype: "Select", fieldname: "status", label: __("Observed status"), options: [{ value: "", label: __("Choose…") }, { value: "Up", label: __("Up") }, { value: "Down", label: __("Down") }, { value: "Unknown", label: __("Unknown") }], reqd: 1 },
				{ fieldtype: "Datetime", fieldname: "observed_at", label: __("Observed at"), reqd: 1 },
				{ fieldtype: "Small Text", fieldname: "reason", label: __("Observation evidence"), reqd: 1 },
				{ fieldtype: "Check", fieldname: "confirmed", label: __("I observed this status and recorded its time and evidence"), reqd: 1 },
			], payload: values => {
				if (!values.confirmed) throw new Error(__("Confirm the operator observation."));
				const stamp = window.moment?.tz ? moment.tz(values.observed_at, frappe.boot.time_zone?.system || "Asia/Manila").toISOString() : new Date(values.observed_at).toISOString();
				return { olt: olt.name, expected_revision: Number(olt.configuration_revision), observed_at: stamp, status: values.status, reason: reason(values.reason) };
			}, on_complete: result => { frappe.show_alert({ message: __("Operator observation recorded"), indicator: "blue" }); on_complete?.(result); } });
		},
	};
	if (ui.network_registered || !frappe.ui?.form?.on) return;
	ui.network_registered = true;
	const bar = frm => { $(frm.page.wrapper).find(".isp-network-actions").remove(); return $("<div class='isp-form-actions isp-network-actions'></div>").insertBefore(frm.layout.wrapper); };
	const add = (target, frm, current, label, action) => $("<button type='button' class='btn btn-default btn-sm'></button>").text(label).on("click", () => { if (!current()) return; if (frm.is_dirty()) { frappe.msgprint(__("Save the configuration first.")); return; } action(); }).appendTo(target);
	frappe.ui.form.on("ISP ONU", { refresh: async frm => {
		$(frm.page.wrapper).find(".isp-network-actions").remove(); if (frm.is_new()) return;
		const current = ui.form_context(frm);
		try {
			const data = await ui.call("onu_details", { onu: frm.doc.name }); if (!current() || data.onu?.name !== frm.doc.name) return;
			const target = bar(frm);
			if (data.permissions?.operate) for (const [operation, label] of Object.entries(labels)) if (data.onu.capabilities?.[operation]) add(target, frm, current, label, () => ui.network.action_dialog({ onu: data.onu, operation, current, on_complete: () => frm.reload_doc() }));
			if (ui.can_read("ISP Network Action")) add(target, frm, current, __("Action history"), () => ui.list("ISP Network Action", { onu: frm.doc.name, branch: frm.doc.branch }));
		} catch (error) { if (current()) frappe.msgprint(ui.error_message(error)); }
	} });
	frappe.ui.form.on("ISP OLT", { refresh: frm => {
		$(frm.page.wrapper).find(".isp-network-actions").remove();
		if (frm.is_new() || !["System Manager", "ISP Owner", "ISP Operator"].some(role => (frappe.user_roles || []).includes(role))) return;
		const current = ui.form_context(frm); add(bar(frm), frm, current, __("Record observation"), () => ui.network.olt_dialog({ olt: frm.doc, current, on_complete: () => frm.reload_doc() }));
	} });
	frappe.ui.form.on("ISP Network Action", { refresh: frm => {
		$(frm.page.wrapper).find(".isp-network-actions").remove();
		if (frm.is_new() || frm.doc.state !== "Queued" || frm.doc.submitted_at || !["System Manager", "ISP Owner", "ISP Operator"].some(role => (frappe.user_roles || []).includes(role))) return;
		const base = ui.form_context(frm), modified = frm.doc.modified, current = () => base() && frm.doc.modified === modified;
		add(bar(frm), frm, current, __("Cancel queued operation"), () => ui.network.cancel_dialog({ action: frm.doc, current, on_complete: () => frm.reload_doc() }));
	} });
})();
