/* Native Desk helpers. All gateway communication remains on the Frappe server. */
frappe.provide("kingslink_isp.ui");

(() => {
	const ui = kingslink_isp.ui;
	const methods = Object.freeze({
		dashboard: "kingslink_isp.api.dashboard",
		onboard: "kingslink_isp.api.onboard",
		complete_installation: "kingslink_isp.api.complete_installation",
		subscription_status: "kingslink_isp.api.subscription_status",
		network_read: "kingslink_isp.api.network_read",
		pppoe_credentials: "kingslink_isp.api.pppoe_credentials",
		set_hold: "kingslink_isp.api.set_hold",
	});
	const writes = new Set(["onboard", "complete_installation", "pppoe_credentials", "set_hold"]);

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
})();
