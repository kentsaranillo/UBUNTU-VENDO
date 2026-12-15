/* Native Desk helpers. All gateway communication remains on the Frappe server. */
frappe.provide("kingslink_isp.ui");

(() => {
	const ui = kingslink_isp.ui;
	const methods = Object.freeze({
		dashboard: "kingslink_isp.api.dashboard",
		directory: "kingslink_isp.api.directory",
		business_dashboard: "kingslink_isp.api.business_dashboard",
		prepare_payment: "kingslink_isp.api.prepare_payment",
		onboard: "kingslink_isp.api.onboard",
		complete_installation: "kingslink_isp.api.complete_installation",
		subscription_status: "kingslink_isp.api.subscription_status",
		network_read: "kingslink_isp.api.network_read",
		pppoe_credentials: "kingslink_isp.api.pppoe_credentials",
		set_hold: "kingslink_isp.api.set_hold",
		operations_dashboard: "kingslink_isp.operations.dashboard",
		work_order_detail: "kingslink_isp.operations.work_order_detail",
		create_work_order: "kingslink_isp.operations.create_work_order",
		update_work_order: "kingslink_isp.operations.update_work_order",
		save_fiber_node: "kingslink_isp.operations.save_fiber_node",
		reserve_fiber: "kingslink_isp.operations.reserve_fiber",
		transition_fiber: "kingslink_isp.operations.transition_fiber",
		link_work_material: "kingslink_isp.operations.link_work_material",
		create_issue: "kingslink_isp.operations.create_issue",
		update_issue: "kingslink_isp.operations.update_issue",
		close_subscription: "kingslink_isp.operations.close_subscription",
		network_dashboard: "kingslink_isp.network_management.network_dashboard",
		onu_details: "kingslink_isp.network_management.onu_details",
		queue_network_action: "kingslink_isp.network_management.queue_action",
		cancel_network_action: "kingslink_isp.network_management.cancel_action",
		record_olt_sample: "kingslink_isp.network_management.record_olt_sample",
		reconcile_checkout: "kingslink_isp.payments.reconcile_checkout",
		close_rejected_checkout: "kingslink_isp.payments.close_rejected_checkout",
		issue_payment_link: "kingslink_isp.customer_payments.issue_link",
		revoke_payment_link: "kingslink_isp.customer_payments.revoke_link",
	});
	const writes = new Set(["onboard", "complete_installation", "pppoe_credentials", "set_hold", "prepare_payment",
		"create_work_order", "update_work_order", "save_fiber_node", "reserve_fiber", "transition_fiber", "link_work_material",
		"create_issue", "update_issue", "queue_network_action", "cancel_network_action", "record_olt_sample", "reconcile_checkout",
		"close_rejected_checkout", "issue_payment_link", "revoke_payment_link", "close_subscription"]);

	ui.call = function (operation, args = {}) {
		if (!Object.hasOwn(methods, operation)) return Promise.reject(new Error(__("Unsupported ISP operation")));
		return Promise.resolve(frappe.call({
			method: methods[operation], args, type: writes.has(operation) ? "POST" : "GET",
		})).then(response => {
			if (response?.message == null) throw new Error(__("The server response was not confirmed. Reload the records."));
			return response.message;
		});
	};

	ui.uuid = function () {
		if (window.crypto?.randomUUID) return crypto.randomUUID();
		const bytes = crypto.getRandomValues(new Uint8Array(16));
		bytes[6] = (bytes[6] & 15) | 64;
		bytes[8] = (bytes[8] & 63) | 128;
		const hex = [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
	};
	ui.route = () => Array.isArray(frappe.get_route()) ? frappe.get_route() : [];
	ui.form_context = function (frm) {
		const user = frappe.session.user, doctype = frm.doc.doctype, name = frm.doc.name;
		const revision = frm.doc.configuration_revision ?? frm.doc.revision;
		const modified = frm.doc.modified;
		return () => {
			const route = ui.route();
			return frappe.session.user === user && frm.doc.doctype === doctype && frm.doc.name === name &&
				route[0] === "Form" && route[1] === doctype && route[2] === name &&
				(revision != null ? (frm.doc.configuration_revision ?? frm.doc.revision) === revision : frm.doc.modified === modified);
		};
	};
	ui.native_new = function (doctype, values = {}) {
		if (typeof frappe.model.can_create === "function" && !frappe.model.can_create(doctype)) return;
		frappe.new_doc(doctype, values);
	};
	ui.pay = async function (subscription, current = () => true) {
		const result = await ui.call("prepare_payment", { subscription });
		if (!current()) return;
		const doc = result?.payment_entry;
		if (!doc || doc.doctype !== "Payment Entry" || Number(doc.docstatus || 0) !== 0) throw new Error(__("A payment draft was not confirmed."));
		const synced = frappe.model.sync(doc);
		const draft = Array.isArray(synced) ? synced[0] : doc;
		if (!draft?.name) throw new Error(__("A payment draft was not confirmed."));
		frappe.set_route("Form", "Payment Entry", draft.name);
	};
	ui.rpc_dialog = function ({ title, fields, operation, payload, current = () => true, primary = __("Save"), retryable = true, on_complete = () => {}, on_discard = () => {} }) {
		if (!current()) return;
		let busy = false, frozen = null, reload = false, closed = false;
		const dialog = new frappe.ui.Dialog({ title, fields, primary_action_label: primary, primary_action: async values => {
			if (busy || closed || !current()) return;
			if (reload) { dialog.hide(); on_complete(); return; }
			dialog.$body.find(".isp-form-message").remove();
			if (!frozen) {
				try { frozen = Object.freeze(payload(values)); }
				catch (error) { $("<p class='isp-form-message text-danger' role='alert'></p>").text(ui.error_message(error)).appendTo(dialog.$body); return; }
			}
			busy = true; dialog.get_primary_btn().prop("disabled", true);
			try {
				const result = await ui.call(operation, frozen);
				if (closed || !current()) { on_discard(result); return; }
				dialog.hide(); on_complete(result);
			} catch (error) {
				if (closed || !current()) return;
				$("<p class='isp-form-message text-danger' role='alert'></p>").text(ui.error_message(error)).appendTo(dialog.$body);
				if (ui.uncertain(error)) {
					ui.lock_controls(dialog, true);
					reload = !retryable;
					dialog.get_primary_btn().text(retryable ? __("Retry same request") : __("Reload record"));
				} else {
					frozen = null; ui.lock_controls(dialog, false); dialog.get_primary_btn().text(primary);
				}
			} finally { busy = false; if (!closed && current()) dialog.get_primary_btn().prop("disabled", false); }
		} });
		dialog.$wrapper.addClass("isp-native-dialog");
		ui.record_dialogs ||= new Set(); ui.record_dialogs.add(dialog);
		if (!ui.record_dialog_watch) { frappe.router.on("change", () => [...ui.record_dialogs].forEach(open => open.hide())); ui.record_dialog_watch = true; }
		dialog.$wrapper.on("hidden.bs.modal.isp", () => {
			closed = true; frozen = null;
			for (const field of Object.values(dialog.fields_dict)) if (field.df?.fieldtype === "Password") { field.$input?.val(""); field.df.default = ""; field.value = ""; field.last_value = ""; }
			ui.record_dialogs.delete(dialog); dialog.$wrapper.remove();
		});
		dialog.show(); ui.label_controls(dialog); return dialog;
	};

	ui.close_service_dialog = function ({ subscription, configuration_revision, current, on_complete }) {
		return ui.rpc_dialog({ title: __("Close service"), primary: __("Close service"), operation: "close_subscription", current, fields: [
			{ fieldtype: "HTML", options: `<p>${__("Stops service eligibility and cancels unfinished installation jobs. Invoices and receipts remain; no refund is made. Repair jobs remain for cleanup.")}</p>` },
			{ fieldtype: "Small Text", fieldname: "reason", label: __("Closure reason"), reqd: 1 },
			{ fieldtype: "Check", fieldname: "confirmed", label: __("Close this service; existing debt remains payable"), reqd: 1 },
		], payload: values => {
			const reason = String(values.reason || "").trim();
			if (!values.confirmed || reason.length < 8 || reason.length > 500) throw new Error(__("Confirm closure and enter a reason from 8 to 500 characters."));
			return { request_id: ui.uuid(), subscription, expected_configuration_revision: configuration_revision, reason, confirmed: 1 };
		}, on_complete });
	};

	ui.error_message = function (error) {
		let message = error?.message;
		const encoded = error?.responseJSON?._server_messages;
		if (encoded) {
			try {
				const entries = JSON.parse(encoded);
				const first = typeof entries[0] === "string" ? JSON.parse(entries[0]) : entries[0];
				message = first?.message || message;
			} catch { /* Keep the bounded fallback; never display a stack trace. */ }
		}
		return String(message || __("The request could not be confirmed. Reload and check the record."))
			.replace(/<[^>]*>/g, "").slice(0, 500);
	};

	ui.uncertain = error => !error?.status || error.status >= 500;
	ui.can_read = doctype => typeof frappe.model?.can_read === "function"
		? frappe.model.can_read(doctype)
		: (frappe.boot?.user?.can_read || []).includes(doctype);
	ui.list = function (doctype, filters = {}) {
		frappe.route_options = { ...filters };
		return frappe.set_route("List", doctype);
	};
	ui.money = cents => Number.isSafeInteger(Number(cents))
		? new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(Number(cents) / 100)
		: "—";
	ui.when = value => {
		const date = new Date(value);
		if (!value || !Number.isFinite(date.getTime())) return __("Not observed");
		return new Intl.DateTimeFormat("en-PH", {
			dateStyle: "medium", timeStyle: "short", timeZone: frappe.sys_defaults?.time_zone || "Asia/Manila",
		}).format(date);
	};

	ui.access = function (row) {
		if (row.closed === true || row.closed === 1) return { label: __("Closed"), color: "gray" };
		if (row.manual_hold) return { label: __("Administrator hold"), color: "red" };
		if (String(row.installation_status || "").toLowerCase() !== "complete") {
			return { label: __("Installation pending"), color: "orange" };
		}
		const state = String(row.observed_state || "").toLowerCase();
		const mode = String(row.observed_mode || "").toLowerCase();
		const current = Number(row.desired_sequence) > 0 && Number(row.observed_sequence) === Number(row.desired_sequence);
		const observed_at = Date.parse(row.observed_at), age = Date.now() - observed_at;
		const fresh = (row.observed_fresh === true || row.observed_fresh === 1) && Number.isFinite(observed_at) && age >= -5000 && age <= 20000;
		if (current && fresh && state === "blocked") return { label: __("Access blocked at gateway"), color: "red" };
		if (current && fresh && state === "limited") return { label: mode === "restricted" ? __("Payment access only") : __("Limited gateway access"), color: "orange" };
		if (current && fresh && state === "applied") {
			if (mode === "full" && (row.desired_enabled === true || row.desired_enabled === 1) && Date.parse(row.desired_until) > Date.now()) {
				return { label: __("Gateway confirmed"), color: "green" };
			}
			if (mode === "full" && Number.isFinite(Date.parse(row.desired_until)) && Date.parse(row.desired_until) <= Date.now()) return { label: __("Grant expired"), color: "orange" };
			if (mode === "restricted") return { label: __("Payment access only"), color: "orange" };
			if (mode === "blocked") return { label: __("Access blocked"), color: "orange" };
		}
		if (current && state === "applied" && Number.isFinite(observed_at)) return { label: __("Applied · report delayed"), color: "orange" };
		if (current && state === "failed") return { label: __("Gateway needs review"), color: "red" };
		return { label: __("Awaiting gateway"), color: "orange" };
	};

	const witness_fields = ["closed", "manual_hold", "installation_status", "desired_sequence", "observed_sequence", "observed_fresh", "observed_state", "observed_mode", "observed_at", "desired_enabled", "desired_until"];
	ui.refresh_status_element = function (element) {
		try {
			const state = ui.access(JSON.parse(element.dataset.ispAccessWitness));
			element.className = `indicator-pill isp-access-status ${state.color}`;
			element.textContent = state.label;
		} catch { element.textContent = __("Gateway status unavailable"); element.className = "indicator-pill isp-access-status orange"; }
	};
	ui.status_element = function (row) {
		const element = document.createElement("span");
		// Public evidence only. The dataset also survives native Form headline HTML.
		element.dataset.ispAccessWitness = JSON.stringify(Object.fromEntries(witness_fields.map(field => [field, row[field]])));
		ui.refresh_status_element(element);
		return element;
	};
	if (typeof window.setInterval === "function" && !ui.access_timer) {
		const expire_badges = () => document.querySelectorAll(".isp-access-status").forEach(ui.refresh_status_element);
		ui.access_timer = window.setInterval(expire_badges, 1000);
		document.addEventListener("visibilitychange", expire_badges);
	}

	// Desk's compact field labels are visual; give our controls explicit names too.
	ui.label_controls = function (form) {
		for (const field of Object.values(form.fields_dict || {})) {
			if (field.df?.label) field.$input?.attr("aria-label", String(field.df.label).replace(/<[^>]*>/g, ""));
		}
	};

	ui.lock_controls = function (form, locked) {
		form.isp_original_readonly ||= Object.fromEntries(Object.entries(form.fields_dict || {}).map(([name, field]) => [name, field.df?.read_only || 0]));
		for (const [name, read_only] of Object.entries(form.isp_original_readonly)) form.set_df_property(name, "read_only", locked ? 1 : read_only);
		ui.label_controls(form);
	};

	ui.credentials_dialog = function (credentials, current = () => true) {
		if (!current()) { credentials.username = credentials.password = ""; return; }
		let dialog;
		const copy = async fieldname => {
			if (!current() || !dialog.is_visible) return;
			const value = dialog.get_value(fieldname);
			try {
				if (navigator.clipboard?.writeText && window.isSecureContext) {
					await navigator.clipboard.writeText(value);
					frappe.show_alert({ message: __("Copied to clipboard."), indicator: "green" });
				} else frappe.utils.copy_to_clipboard(value, __("Copied to clipboard."));
			} catch { frappe.msgprint(__("Select the field and copy it manually.")); }
		};
		dialog = new frappe.ui.Dialog({ title: __("PPPoE account"),
			fields: [
				{ fieldname: "isp_pppoe_username", fieldtype: "Data", label: __("Username"), default: credentials.username },
				{ fieldname: "isp_pppoe_password", fieldtype: "Password", label: __("Password"), default: credentials.password },
			],
			primary_action_label: __("Copy password"), primary_action: () => copy("isp_pppoe_password"),
			secondary_action_label: __("Copy username"), secondary_action: () => copy("isp_pppoe_username"),
		});
		credentials.username = credentials.password = "";
		dialog.$wrapper.addClass("isp-native-dialog isp-credentials-dialog");
		for (const field of Object.values(dialog.fields_dict)) field.$input?.prop("readOnly", true).attr("aria-readonly", "true");
		const password = dialog.fields_dict.isp_pppoe_password;
		password.disable_password_checks?.();
		password.toggle_password?.removeClass("hidden").attr({ role: "button", tabindex: "0", "aria-label": __("Show password") })
			.on("click.isp", () => password.toggle_password.attr("aria-label", password.$input.attr("type") === "password" ? __("Show password") : __("Hide password")))
			.on("keydown.isp", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); password.toggle_password.trigger("click"); } });
		ui.label_controls(dialog);
		ui.credential_dialogs ||= new Set();
		ui.credential_dialogs.add(dialog);
		if (!ui.credentials_route_watch) {
			frappe.router.on("change", () => [...ui.credential_dialogs].forEach(open => open.hide()));
			ui.credentials_route_watch = true;
		}
		dialog.$wrapper.on("hidden.bs.modal.isp", () => {
			for (const field of Object.values(dialog.fields_dict)) {
				field.value = ""; field.last_value = ""; field.df.default = ""; field.$input?.val("").removeAttr("value").attr("type", field.df.fieldtype === "Password" ? "password" : "text");
			}
			(dialog.fields || []).forEach(field => { field.default = ""; });
			ui.credential_dialogs.delete(dialog);
			dialog.$wrapper.remove();
		});
		dialog.show();
		return dialog;
	};

	ui.hold_dialog = function ({ subscription, modified, configuration_revision, held, current = () => true, can_save = () => true, on_complete = () => {} }) {
		if (!current() || !can_save()) return;
		let busy = false, needs_reload = false;
		const label = held ? __("Suspend") : __("Release hold");
		const dialog = new frappe.ui.Dialog({ title: label,
			fields: [{ fieldname: "reason", fieldtype: "Small Text", label: __("Reason"), reqd: 1 }],
			primary_action_label: label,
			primary_action: async values => {
				if (busy || !current()) return;
				if (!can_save()) { frappe.msgprint(__("Save the subscriber changes first.")); return; }
				if (needs_reload) { dialog.hide(); on_complete(); return; }
				const reason = String(values.reason || "").trim();
				dialog.$body.find(".isp-form-message").remove();
				if (reason.length < 3 || reason.length > 500) {
					$("<p class='isp-form-message text-danger' role='alert'></p>").text(__("Enter a reason from 3 to 500 characters.")).appendTo(dialog.$body); return;
				}
				busy = true; dialog.get_primary_btn().prop("disabled", true);
				try {
					const payload = { subscription, expected_modified: modified, held: held ? 1 : 0, reason };
					if (Number.isSafeInteger(configuration_revision) && configuration_revision > 0) payload.expected_configuration_revision = configuration_revision;
					await ui.call("set_hold", payload);
					if (!current()) { dialog.hide(); return; }
					dialog.hide();
					frappe.show_alert({ message: held ? __("Hold saved.") : __("Hold released. Billing rules still apply."), indicator: "green" });
					on_complete();
				} catch (error) {
					if (!current()) return;
					needs_reload = true;
					ui.lock_controls(dialog, true);
					$("<p class='isp-form-message text-danger' role='alert'></p>").text(`${ui.error_message(error)} ${__("Reload to check the current hold state.")}`).appendTo(dialog.$body);
					dialog.get_primary_btn().text(__("Reload subscriber"));
				} finally { busy = false; if (current()) dialog.get_primary_btn().prop("disabled", false); }
			},
		});
		dialog.$wrapper.addClass("isp-native-dialog isp-hold-dialog");
		ui.label_controls(dialog);
		ui.hold_dialogs ||= new Set(); ui.hold_dialogs.add(dialog);
		if (!ui.hold_route_watch) { frappe.router.on("change", () => [...ui.hold_dialogs].forEach(open => open.hide())); ui.hold_route_watch = true; }
		dialog.$wrapper.on("hidden.bs.modal.isp", () => { dialog.set_value("reason", ""); ui.hold_dialogs.delete(dialog); dialog.$wrapper.remove(); });
		dialog.show();
		return dialog;
	};

	ui.complete_installation = function ({ subscription, modified, configuration_revision, current = () => true, on_complete = () => {} }) {
		if (!current()) return;
		let busy = false, payload = null;
		const dialog = new frappe.ui.Dialog({
			title: __("Complete installation"),
			fields: [
				{ fieldname: "evidence", fieldtype: "Small Text", label: __("Installation evidence"), reqd: 1 },
				{ fieldname: "billing_confirmed", fieldtype: "Check", label: __("I verified the installation. This starts billing and can submit a sales invoice."), reqd: 1 },
			],
			primary_action_label: __("Complete installation"),
			primary_action: async values => {
				if (busy || !current()) return;
				if (!values.billing_confirmed || String(values.evidence || "").trim().length < 10) {
					dialog.$body.find(".isp-form-message").remove();
					$("<p class='isp-form-message text-danger' role='alert'></p>").text(__("Record at least 10 characters of installation evidence and confirm billing starts.")).appendTo(dialog.$body);
					return;
				}
				if (!payload) {
					payload = { subscription, expected_modified: modified, evidence: String(values.evidence).trim(), request_id: ui.uuid() };
					if (Number.isSafeInteger(configuration_revision) && configuration_revision > 0) payload.expected_configuration_revision = configuration_revision;
					Object.freeze(payload);
				}
				busy = true;
				dialog.get_primary_btn().prop("disabled", true);
				try {
					await ui.call("complete_installation", payload);
					if (!current()) { dialog.hide(); return; }
					dialog.hide();
					frappe.show_alert({ message: __("Installation recorded. Check billing and gateway status."), indicator: "green" });
					on_complete();
				} catch (error) {
					if (!current()) return;
					const uncertain = ui.uncertain(error);
					dialog.$body.find(".isp-form-message").remove();
					$("<p class='isp-form-message text-danger' role='alert'></p>")
						.text(ui.error_message(error)).appendTo(dialog.$body);
					if (uncertain) {
							ui.lock_controls(dialog, true);
						dialog.get_primary_btn().text(__("Retry same request"));
							ui.label_controls(dialog);
						} else {
							payload = null;
							ui.lock_controls(dialog, false);
							dialog.get_primary_btn().text(__("Complete installation"));
						}
				} finally {
					busy = false;
					if (current()) dialog.get_primary_btn().prop("disabled", false);
				}
			},
		});
		dialog.$wrapper.addClass("isp-native-dialog");
		dialog.show();
		ui.label_controls(dialog);
		return dialog;
	};

	const native_scroll_regions = new WeakMap();
	const native_combobox_controls = new WeakMap();
	const release_combobox_controls = element => {
		const owned = native_combobox_controls.get(element);
		if (!owned) return;
		if (element.getAttribute("aria-controls") === owned.value) {
			if (owned.previous == null) element.removeAttribute("aria-controls");
			else element.setAttribute("aria-controls", owned.previous);
		}
		native_combobox_controls.delete(element);
	};
	const release_scroll_region = element => {
		const owned = native_scroll_regions.get(element);
		if (!owned) return;
		for (const [attribute, value] of Object.entries(owned)) {
			if (element.getAttribute(attribute) === value) element.removeAttribute(attribute);
		}
		native_scroll_regions.delete(element);
	};
	const native_control_named = element => Boolean(element.getAttribute("aria-label")?.trim()
			|| element.getAttribute("title")?.trim()
			|| [...(element.labels || [])].some(label => label.textContent.trim())
			|| (element.getAttribute("aria-labelledby") || "").split(/\s+/).some(id => document.getElementById(id)?.textContent.trim())
			|| (/^(BUTTON|A)$/.test(element.tagName) && /[\p{L}\p{N}]/u.test(element.innerText || "")));
	ui.label_native_list_controls = function (root) {
		const named = native_control_named;
		const field_label = element => {
			const field = element.closest("[data-original-title], [data-fieldname]");
			return field?.getAttribute("data-original-title") || element.getAttribute("placeholder")
				|| field?.getAttribute("data-fieldname") || __("Field");
		};
		root.querySelectorAll(".frappe-list input.list-row-checkbox[data-name]").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", __("Select {0}", [element.dataset.name]));
		});
		root.querySelectorAll(".page-form.list-page-form .match-type-dropdown-btn").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", __("Match type for {0}", [field_label(element)]));
		});
		root.querySelectorAll(".page-form.list-page-form .filter-button").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", __("Filter records"));
		});
		root.querySelectorAll(".page-form.list-page-form select").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", field_label(element));
		});
		root.querySelectorAll(".page-head .page-actions button[data-original-title]").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", element.getAttribute("data-original-title"));
		});
		root.querySelectorAll(".page-head .view-switcher button").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", __("Change view"));
		});
		// Native phone metadata is appended after the other cells. At the intermediate
		// table width, use its existing field identities to match the native header order.
		const list = window.cur_list;
		if (list?.page?.wrapper?.[0] !== root) return;
		const order = new Map([...root.querySelectorAll(".list-row-head .list-row-col[data-fieldname]")]
			.map((element, index) => [element.dataset.fieldname, index]));
		const mobile = list.get_mobile_columns?.() || [];
		root.querySelectorAll(".frappe-list .result-container").forEach(element => {
			if (element.scrollWidth <= element.clientWidth + 1) { release_scroll_region(element); return; }
			if (element.hasAttribute("tabindex")) return;
			const owned = { tabindex: "0" };
			if (!element.hasAttribute("role")) owned.role = "region";
			if (!named(element)) owned["aria-label"] = __("Scrollable records");
			for (const [attribute, value] of Object.entries(owned)) element.setAttribute(attribute, value);
			native_scroll_regions.set(element, owned);
		});
		root.querySelectorAll(".frappe-list .list-row").forEach(row => {
			const align = (element, fieldname) => {
				if (order.has(fieldname)) element.style.setProperty("--isp-list-column-order", order.get(fieldname));
			};
			row.querySelectorAll(".list-row-col[data-fieldname]").forEach(element => align(element, element.dataset.fieldname));
			row.querySelectorAll(".mobile-layout-line > .mobile-layout").forEach((element, index) => {
				const cell = element.querySelector(".list-row-col");
				if (cell) align(cell, mobile[index]?.df?.fieldname);
			});
		});
	};
	ui.label_native_form_controls = function (root, doctype) {
		const frm = window.cur_frm;
		if (frm?.doc?.doctype !== doctype) return;
		// Native Link suggestions can be removed while their last active option ID remains.
		root.querySelectorAll("[role='combobox'][aria-activedescendant]").forEach(element => {
			if (!document.getElementById(element.getAttribute("aria-activedescendant"))) element.removeAttribute("aria-activedescendant");
		});
		root.querySelectorAll("[role='combobox'][aria-owns]").forEach(element => {
			const controls = element.getAttribute("aria-controls");
			if (controls?.trim() && controls.trim().split(/\s+/).every(id => document.getElementById(id))) return;
			const owns = element.getAttribute("aria-owns"), popup = document.getElementById(owns);
			if (!popup || popup.getAttribute("role") !== "listbox" || !root.contains(popup)) return;
			if (!native_combobox_controls.has(element)) native_combobox_controls.set(element, { previous: controls, value: owns });
			else native_combobox_controls.get(element).value = owns;
			element.setAttribute("aria-controls", owns);
		});
		const named = native_control_named;
		root.querySelectorAll(".grid-row-check").forEach(element => {
			if (named(element)) return;
			const table = element.closest(".frappe-control[data-fieldtype^='Table']");
			const label = frm.fields_dict[table?.dataset.fieldname]?.df?.label;
			if (!label) return;
			const row = element.closest(".grid-row");
			const index = row?.querySelector(".row-index")?.textContent.trim().match(/\d+/)?.[0] || row?.dataset.name || "";
			element.setAttribute("aria-label", element.closest(".grid-heading-row")
				? __("Select all {0} rows", [__(label)]) : __("Select {0} row {1}", [__(label), index]));
		});
		root.querySelectorAll("input:not([type='hidden']), textarea, select").forEach(element => {
			if (named(element)) return;
			const control = element.closest(".frappe-control[data-fieldname]");
			const fieldname = element.dataset.fieldname || control?.dataset.fieldname;
			const child = element.closest(".grid-row, .form-in-grid");
			const df = child ? (element.dataset.doctype && frappe.meta?.get_docfield?.(element.dataset.doctype, fieldname)) : frm.fields_dict[fieldname]?.df;
			const label = df?.label || (!child && control?.querySelector(".control-label")?.textContent.trim()) || element.getAttribute("placeholder");
			if (label) element.setAttribute("aria-label", __(String(label).replace(/<[^>]*>/g, "")));
		});
		root.querySelectorAll("button[data-original-title]").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", element.getAttribute("data-original-title"));
		});
		for (const [selector, label] of [[".prev-doc", __("Previous record")], [".next-doc", __("Next record")]]) {
			root.querySelectorAll(selector).forEach(element => { if (!named(element)) element.setAttribute("aria-label", label); });
		}
		root.querySelectorAll(".document-link .btn-new[data-doctype]").forEach(element => {
			if (!named(element)) element.setAttribute("aria-label", __("Add {0}", [__(element.dataset.doctype)]));
		});
		root.querySelectorAll(".form-tabs[role='tablist'] > li:not([role])").forEach(element => {
			if (element.querySelector(":scope > [role='tab']")) element.setAttribute("role", "presentation");
		});
	};
	if (typeof MutationObserver === "function" && frappe.router?.on && !ui.native_list_route_watch) {
		let observer, pending, watched_root, resized;
		const detach = () => {
			observer?.disconnect(); window.clearTimeout(pending);
			if (resized) window.removeEventListener("resize", resized);
			watched_root?.querySelectorAll(".frappe-list .result-container").forEach(release_scroll_region);
			watched_root?.querySelectorAll("[role='combobox'][aria-controls]").forEach(release_combobox_controls);
			watched_root = null;
		};
		const attach = () => {
			detach();
			const route = frappe.get_route();
			if (!Array.isArray(route) || !["List", "Form"].includes(route[0])) return;
			const [kind, doctype, name] = route;
			const record = kind === "List" ? window.cur_list : window.cur_frm;
			const root = document.getElementById(kind === "Form" ? `page-${doctype}` : `page-${route.join("/")}`)
				|| (record?.doctype === doctype && record.page?.wrapper?.[0]);
			if (!root) return;
			const label = () => {
				const current = frappe.get_route();
				if (!root.isConnected || !Array.isArray(current) || current[0] !== kind || current[1] !== doctype) return;
				if (kind === "List") ui.label_native_list_controls(root);
				else if (current[2] === name && window.cur_frm?.doc?.name === name) ui.label_native_form_controls(root, doctype);
			};
			label();
			const schedule = () => { window.clearTimeout(pending); pending = window.setTimeout(label, 32); };
			observer = new MutationObserver(schedule);
			observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-original-title", "aria-activedescendant", "aria-expanded"] });
			watched_root = root; resized = schedule;
			window.addEventListener("resize", resized);
		};
		const after_route = () => { detach(); frappe.after_ajax(attach); };
		frappe.router.on("change", after_route);
		frappe.after_ajax(attach);
		ui.native_list_route_watch = true;
	}
})();
