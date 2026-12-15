/* Native hosted-checkout actions. Only verified server evidence can allocate payment. */
frappe.provide("kingslink_isp.ui");
(() => {
	const ui = kingslink_isp.ui;
	if (ui.payments_registered) return;
	const parse_https = value => {
		if (typeof value !== "string" || /[\u0000-\u0020\\]/.test(value)) return null;
		try {
			const url = new URL(value);
			return url.protocol === "https:" && !url.username && !url.password && !url.port ? url : null;
		} catch { return null; }
	};
	ui.payments = {
		portal_url(value) {
			if (typeof value !== "string" || /[\u0000-\u0020\\]/.test(value)) return null;
			try {
				const url = new URL(value, window.location.origin);
				if (url.username || url.password || url.pathname !== "/isp-pay" || url.search || !/^#[A-Za-z0-9_-]{43}$/.test(url.hash)) return null;
				return url.protocol === "https:" || (url.protocol === "http:" && url.origin === window.location.origin) ? url.href : null;
			} catch { return null; }
		},
		link_result_dialog(result, current = () => true) {
			let secret = ui.payments.portal_url(result?.url), closed = false;
			if (result) result.url = "";
			if (!current()) { secret = ""; return; }
			if (!secret) { frappe.msgprint(__("The private payment link could not be displayed. Check the configured portal address.")); return; }
			const dialog = new frappe.ui.Dialog({ title: __("Payment link"), fields: [
				...(!result.public_checkout_configured ? [{ fieldtype: "HTML", options: `<p>${__("Online checkout is not configured. This link can show the invoice balance.")}</p>` }] : []),
				{ fieldtype: "HTML", options: "<div class='isp-private-link-field'></div>" },
				{ fieldtype: "Data", fieldname: "expires_at", label: __("Expires at"), read_only: 1, default: frappe.datetime?.str_to_user?.(result.expires_at) || result.expires_at },
			], primary_action_label: __("Copy link"), primary_action: async () => {
				if (closed || !current() || !secret) return;
				try {
					if (!window.navigator?.clipboard?.writeText) throw new Error();
					await window.navigator.clipboard.writeText(secret);
					if (!closed && current()) frappe.show_alert({ message: __("Payment link copied"), indicator: "green" });
				} catch { if (!closed && current()) frappe.msgprint(__("The link could not be copied. Use Open link.")); }
			}, secondary_action_label: __("Open link"), secondary_action: () => {
				if (!closed && current() && secret) window.open(secret, "_blank", "noopener,noreferrer");
			} });
			dialog.$wrapper.addClass("isp-native-dialog isp-private-link-dialog");
			const target = dialog.$body.find(".isp-private-link-field"), input_id = `isp-payment-link-${ui.uuid()}`;
			$("<label class='control-label'></label>").attr("for", input_id).text(__("Private payment link")).appendTo(target);
			const input = $("<input type='password' class='form-control' readonly autocomplete='off'>").attr("id", input_id).attr("aria-label", __("Private payment link")).val(secret).appendTo(target);
			ui.record_dialogs ||= new Set(); ui.record_dialogs.add(dialog);
			if (!ui.record_dialog_watch) { frappe.router.on("change", () => [...ui.record_dialogs].forEach(open => open.hide())); ui.record_dialog_watch = true; }
			dialog.$wrapper.on("hidden.bs.modal.isp", () => { closed = true; secret = ""; input.val(""); ui.record_dialogs.delete(dialog); dialog.$wrapper.remove(); });
			dialog.show(); return dialog;
		},
		issue_link_dialog({ doc, current, on_complete }) {
			return ui.rpc_dialog({ title: __("Payment link"), primary: __("Create payment link"), operation: "issue_payment_link", current, fields: [
				{ fieldtype: "Int", fieldname: "ttl_days", label: __("Expires in days"), default: 3, reqd: 1 },
			], payload: values => {
				const ttl = Number(values.ttl_days);
				if (!Number.isInteger(ttl) || ttl < 1 || ttl > 7) throw new Error(__("Choose an expiry from one to seven days."));
				return { invoice: doc.name, request_id: ui.uuid(), ttl_days: ttl };
			}, on_discard: result => { if (result) result.url = ""; }, on_complete: result => {
				ui.payments.link_result_dialog(result, current); on_complete?.();
			} });
		},
		revoke_link_dialog({ doc, current, on_complete }) {
			return ui.rpc_dialog({ title: __("Revoke portal link"), primary: __("Revoke portal link"), operation: "revoke_payment_link", current, fields: [
				{ fieldtype: "HTML", options: `<p>${__("Revoking this portal link does not expire a hosted checkout session already created.")}</p>` },
				{ fieldtype: "Check", fieldname: "confirmed", label: __("Revoke this portal link"), reqd: 1 },
			], payload: values => { if (!values.confirmed) throw new Error(__("Confirm revocation.")); return { link: doc.name, expected_revision: Number(doc.revision) }; }, on_complete: result => {
				frappe.show_alert({ message: result?.revoked ? __("Portal link revoked") : __("Revocation not confirmed"), indicator: "blue" }); on_complete?.(result);
			} });
		},
		can_close_rejected(doc) {
			return doc.state === "Failed" && /^PROVIDER_HTTP_(400|401|403|404|405|415|422)$/.test(doc.error_code || "") && !doc.provider_session_id && !doc.provider_payment_id && !doc.payment_entry;
		},
		close_rejected_dialog({ doc, current, on_complete }) {
			if (!ui.payments.can_close_rejected(doc)) return;
			return ui.rpc_dialog({ title: __("Close rejected attempt"), primary: __("Close rejected attempt"), operation: "close_rejected_checkout", current, fields: [
				{ fieldtype: "HTML", options: `<p>${__("Closes this rejected attempt locally; it does not expire a provider session.")}</p>` },
				{ fieldtype: "Small Text", fieldname: "reason", label: __("Reason"), reqd: 1 },
				{ fieldtype: "Check", fieldname: "confirmed", label: __("Close only this rejected attempt"), reqd: 1 },
			], payload: values => {
				const reason = String(values.reason || "").trim();
				if (!values.confirmed || reason.length < 8 || reason.length > 1000 || /[\u0000-\u001f\u007f]/.test(reason)) throw new Error(__("Confirm closure and enter a reason from 8 to 1000 characters."));
				return { checkout: doc.name, expected_modified: doc.modified, reason };
			}, on_complete: result => { frappe.show_alert({ message: __("Checkout status: {0}", [String(result?.state || __("Not confirmed"))]), indicator: "blue" }); on_complete?.(result); } });
		},
		checkout_url(value) {
			const url = parse_https(value);
			return url?.hostname === "checkout.paymongo.com" ? url.href : null;
		},
		webhook_url(doc) {
			const url = parse_https(doc.public_base_url), host = url?.hostname || "";
			if (!doc.name || doc.__islocal || !url || !/^[a-z0-9.-]+$/i.test(host) || !host.includes(".") || /(?:\.localhost|\.local|\.invalid|\.test)$/.test(host) || /^[\d.]+$/.test(host) || !["", "/"].includes(url.pathname) || url.search || url.hash) return null;
			return `${url.origin}/api/method/kingslink_isp.payments.webhook?route=${encodeURIComponent(doc.name)}`;
		},
		reconcile_dialog({ doc, current, on_complete }) {
			const session_id = doc.provider_session_id;
			return ui.rpc_dialog({ title: __("Reconcile payment"), primary: __("Check provider payment"), operation: "reconcile_checkout", current,
				fields: [
					{ fieldtype: "HTML", options: `<p>${__("Checks PayMongo evidence. A browser return or acknowledgement does not confirm payment.")}</p>` },
					...(!session_id ? [{ fieldtype: "Data", fieldname: "provider_session_id", label: __("Provider session ID"), reqd: 1 }] : []),
				], payload: values => {
					const selected = session_id || String(values.provider_session_id || "").trim();
					if (!/^cs_[A-Za-z0-9]+$/.test(selected)) throw new Error(__("Enter a valid PayMongo checkout session ID."));
					return { checkout: doc.name, request_id: ui.uuid(), ...(!session_id ? { provider_session_id: selected } : {}) };
				}, on_complete: result => {
					frappe.show_alert({ message: __("Checkout status: {0}", [String(result?.state || __("Not confirmed"))]), indicator: "blue" });
					on_complete?.(result);
				} });
		},
	};
	if (!frappe.ui?.form?.on) return;
	ui.payments_registered = true;
	frappe.ui.form.on("ISP Checkout", { refresh(frm) {
		$(frm.page.wrapper).find(".isp-checkout-actions").remove();
		if (frm.is_new() || !["System Manager", "ISP Owner", "ISP Finance"].some(role => (frappe.user_roles || []).includes(role))) return;
		const base = ui.form_context(frm), current = () => base() && !frm.is_dirty();
		const target = $("<div class='isp-form-actions isp-checkout-actions'></div>").insertBefore(frm.layout.wrapper);
		const add = (label, callback) => {
			const action = () => { if (!base()) return; if (frm.is_dirty()) { frappe.msgprint(__("Reload the checkout before continuing.")); return; } callback(); };
			frm.add_custom_button(label, action);
			$("<button type='button' class='btn btn-default btn-sm'></button>").text(label).on("click", action).appendTo(target);
		};
		const url = ui.payments.checkout_url(frm.doc.checkout_url);
		if (url) add(__("Open checkout"), () => window.open(url, "_blank", "noopener,noreferrer"));
		add(__("Reconcile payment"), () => ui.payments.reconcile_dialog({ doc: frm.doc, current, on_complete: () => frm.reload_doc() }));
		if (ui.payments.can_close_rejected(frm.doc)) add(__("Close rejected attempt"), () => ui.payments.close_rejected_dialog({ doc: frm.doc, current, on_complete: () => frm.reload_doc() }));
	} });
	const add_form_action = (frm, class_name, label, callback) => {
		const base = ui.form_context(frm), current = () => base() && !frm.is_dirty();
		const action = () => { if (!base()) return; if (frm.is_dirty()) { frappe.msgprint(__("Save or reload the record before continuing.")); return; } callback(current); };
		frm.add_custom_button(label, action);
		const target = $("<div class='isp-form-actions'></div>").addClass(class_name).insertBefore(frm.layout.wrapper);
		$("<button type='button' class='btn btn-default btn-sm'></button>").text(label).on("click", action).appendTo(target);
	};
	frappe.ui.form.on("Sales Invoice", { refresh(frm) {
		$(frm.page.wrapper).find(".isp-invoice-payment-actions").remove();
		if (frm.is_new() || !frm.doc.custom_isp_branch || Number(frm.doc.docstatus) !== 1 || !(Number(frm.doc.outstanding_amount) > 0) || !["System Manager", "ISP Owner", "ISP Finance"].some(role => (frappe.user_roles || []).includes(role))) return;
		add_form_action(frm, "isp-invoice-payment-actions", __("Payment link"), current => ui.payments.issue_link_dialog({ doc: frm.doc, current }));
	} });
	frappe.ui.form.on("ISP Payment Link", { refresh(frm) {
		$(frm.page.wrapper).find(".isp-portal-link-actions").remove();
		if (frm.is_new() || frm.doc.revoked || !["System Manager", "ISP Owner", "ISP Finance"].some(role => (frappe.user_roles || []).includes(role))) return;
		add_form_action(frm, "isp-portal-link-actions", __("Revoke portal link"), current => ui.payments.revoke_link_dialog({ doc: frm.doc, current, on_complete: () => frm.reload_doc() }));
	} });
	frappe.ui.form.on("ISP Payment Route", { refresh(frm) {
		$(frm.page.wrapper).find(".isp-payment-route-help").remove();
		if (frm.is_new() || frm.is_dirty() || !["System Manager", "ISP Owner"].some(role => (frappe.user_roles || []).includes(role))) return;
		const url = ui.payments.webhook_url(frm.doc); if (!url) return;
		const help = $("<div class='form-group isp-payment-route-help'></div>").insertBefore(frm.layout.wrapper);
		$("<label class='control-label'></label>").text(__("Webhook URL")).appendTo(help);
		$("<input type='url' class='form-control' readonly>").attr("aria-label", __("Webhook URL")).val(url).appendTo(help);
	} });
})();
