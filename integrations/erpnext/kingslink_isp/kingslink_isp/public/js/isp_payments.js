/* Native hosted-checkout actions. Only verified server evidence can allocate payment. */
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
