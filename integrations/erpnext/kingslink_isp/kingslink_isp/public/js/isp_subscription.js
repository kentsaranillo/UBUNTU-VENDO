frappe.ui.form.on("ISP Subscription", {
	refresh(frm) {
		$(frm.page.wrapper).addClass("isp-subscription-page");
		$(frm.page.wrapper).find(".prev-doc").attr("aria-label", __("Previous subscriber"));
		$(frm.page.wrapper).find(".next-doc").attr("aria-label", __("Next subscriber"));
		$(frm.page.wrapper).find(".isp-subscription-actions").remove();
		const hidden = ["external_key", "configuration_revision", "plan_snapshot", "onboard_request_id", "onboard_fingerprint", "onboard_installation_work_order", "desired_fingerprint", "desired_sequence", "observed_sequence", "observed_fresh", "last_reconciled_at"];
		hidden.forEach(field => frm.toggle_display(field, false));
		// These are controlled by scoped lifecycle actions, not by ordinary contact edits.
		["company", "branch", "gateway", "customer", "plan", "billing_mode", "billing_start", "due_days", "grace_days", "account_mode", "username", "password", "mac_address", "ip_address"].forEach(field => frm.set_df_property(field, "read_only", 1));
		frm.toggle_display("password", false);
		if (frm.is_new()) return;
		const name = frm.doc.name, modified = frm.doc.modified, user = frappe.session.user;
		const configuration_revision = Number(frm.doc.configuration_revision);
		const has_configuration_revision = Number.isSafeInteger(configuration_revision) && configuration_revision > 0;
		const current = () => frappe.session.user === user && !frm.is_new() && frm.doc.name === name &&
			(has_configuration_revision ? Number(frm.doc.configuration_revision) === configuration_revision : frm.doc.modified === modified) &&
			Array.isArray(frappe.get_route()) && frappe.get_route()[0] === "Form" && frappe.get_route()[1] === "ISP Subscription" && frappe.get_route()[2] === name;
		const ready = () => {
			if (!current()) return;
			kingslink_isp.ui.label_controls(frm);
			const actions = $("<div class='isp-subscription-actions'></div>").insertBefore(frm.layout.wrapper);
			const add_action = (label, action) => {
				frm.add_custom_button(label, action);
				$("<button type='button' class='btn btn-default btn-sm'></button>").text(label).on("click", action).appendTo(actions);
			};
			kingslink_isp.ui.call("subscription_status", { subscription: name }).then(status => {
				if (!current()) return;
				const ui = kingslink_isp.ui, block = document.createElement("div");
				block.className = "isp-subscription-status";
				block.append(ui.status_element({ ...frm.doc, ...status }));
				const observed = document.createElement("span");
				observed.className = "text-muted";
				observed.textContent = `${__("Observed")}: ${ui.when(status.observed_at)}`;
				block.append(observed);
				frm.dashboard.clear_headline();
				frm.dashboard.set_headline(block.outerHTML);
			}).catch(() => {
				if (current()) frm.dashboard.set_headline(__("Gateway status unavailable. The saved record is unchanged."));
			});
			const roles = frappe.user_roles || [];
			kingslink_isp.ui.call("directory", { branch: frm.doc.branch, query: name, offset: 0, limit: 1, status: "All" }).then(data => {
				if (!current()) return;
				const row = data.rows?.find(row => row.name === name); if (!row) return;
				if (data.permissions?.finance && Number(row.outstanding_amount) > 0 && frappe.model.can_create?.("Payment Entry")) {
					let preparing = false;
					add_action(__("Pay"), async () => {
						if (preparing || !current()) return;
						if (frm.is_dirty()) { frappe.msgprint(__("Save the subscriber changes first.")); return; }
						preparing = true;
						try { await kingslink_isp.ui.pay(name, current); }
						catch (error) { if (current()) frappe.msgprint(kingslink_isp.ui.error_message(error)); }
						finally { preparing = false; }
					});
				}
				if (row.invoice && kingslink_isp.ui.can_read("Sales Invoice")) {
					add_action(__("Invoice"), () => frappe.set_route("Form", "Sales Invoice", row.invoice));
					add_action(__("Print"), () => frappe.set_route("print", "Sales Invoice", row.invoice));
				}
			}).catch(() => { /* Invoice actions stay hidden when the scoped read is unavailable. */ });
			if (["System Manager", "ISP Owner"].some(role => roles.includes(role)) && !frm.doc.closed) {
				add_action(frm.doc.manual_hold ? __("Release hold") : __("Suspend"), () => {
					if (!current()) return;
					if (frm.is_dirty()) { frappe.msgprint(__("Save the subscriber changes first.")); return; }
					kingslink_isp.ui.hold_dialog({ subscription: name, modified, configuration_revision, held: !frm.doc.manual_hold,
						current, can_save: () => !frm.is_dirty(), on_complete: () => frm.reload_doc() });
				});
				add_action(__("Close service"), () => {
					if (!current()) return;
					if (frm.is_dirty()) { frappe.msgprint(__("Save the subscriber changes first.")); return; }
					kingslink_isp.ui.close_service_dialog({ subscription: name, configuration_revision,
						current: () => current() && !frm.is_dirty(), on_complete: () => frm.reload_doc() });
				});
			}
			let kind = "";
			try { kind = JSON.parse(frm.doc.plan_snapshot || "{}").access_kind; } catch { /* An unknown agreement must not reveal credentials. */ }
			if (["System Manager", "ISP Owner", "ISP Operator"].some(role => roles.includes(role)) && kind === "pppoe" && !frm.doc.closed) {
				let loading_credentials = false;
				add_action(__("PPPoE account"), async () => {
					if (loading_credentials || !current()) return;
					loading_credentials = true;
					try {
						const credentials = await kingslink_isp.ui.call("pppoe_credentials", { subscription: name });
						if (typeof credentials.username !== "string" || !credentials.username || typeof credentials.password !== "string" || !credentials.password) throw new Error(__("The PPPoE account is unavailable."));
						kingslink_isp.ui.credentials_dialog(credentials, current);
					} catch (error) { if (current()) frappe.msgprint(kingslink_isp.ui.error_message(error)); }
					finally { loading_credentials = false; }
				});
			}
			if (frm.doc.installation_work_order && kingslink_isp.ui.can_read("ISP Work Order")) add_action(__("Open installation work order"), () => {
				if (current()) frappe.set_route("Form", "ISP Work Order", frm.doc.installation_work_order);
			});
			if (!frm.doc.installation_work_order && ["System Manager", "ISP Owner", "ISP Operator"].some(role => roles.includes(role)) &&
				String(frm.doc.installation_status).toLowerCase() !== "complete" && !frm.doc.manual_hold && !frm.doc.closed) {
				add_action(__("Complete installation"), () => {
					if (frm.is_dirty()) { frappe.msgprint(__("Save the subscriber changes first.")); return; }
					ui_dialog();
				});
			}
			function ui_dialog() {
				kingslink_isp.ui.complete_installation({ subscription: name, modified, configuration_revision,
					current, on_complete: () => frm.reload_doc() });
			}
			if (kingslink_isp.ui.can_read("Sales Invoice")) add_action(__("Invoices"), () => kingslink_isp.ui.list("Sales Invoice", { custom_isp_subscription: name, custom_isp_branch: frm.doc.branch }));
		};
		if (window.kingslink_isp?.ui?.call) ready();
		else frappe.require("isp_ui.bundle.js", ready);
	},
});
