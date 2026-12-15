frappe.pages["isp-dashboard"].on_page_load = function (wrapper) {
	$(wrapper).addClass("isp-page");
	const start = () => { wrapper.isp_desk = new KingslinkISPDesk(wrapper); };
	if (window.kingslink_isp?.ui?.call) start();
	else frappe.require("isp_ui.bundle.js", start);
};

frappe.pages["isp-dashboard"].on_page_show = function (wrapper) {
	if (wrapper.isp_desk && !wrapper.isp_desk.loading && Date.now() - wrapper.isp_desk.loaded_at > 30000) wrapper.isp_desk.refresh();
};

class KingslinkISPDesk {
	constructor(wrapper) {
		this.ui = kingslink_isp.ui;
		this.user = frappe.session.user;
		this.page = frappe.ui.make_app_page({ parent: wrapper, title: __("ISP"), single_column: true });
		this.branch = frappe.get_route()[1] === "new" ? (frappe.get_route()[2] || null) : null;
		this.open_requested = frappe.get_route()[1] === "new";
		this.data = null;
		this.epoch = 0;
		this.network_epoch = 0;
		this.loaded_at = 0;
		this.loading = false;
		this.query = "";
		this.dialog = null;
		this.network_kinds = { health: __("Network"), gateways: __("Gateways"), olt: __("OLT"), tr069: __("TR-069"), fiber: __("Fiber"), work: __("Work"), inventory: __("Inventory"), support: __("Support") };
		this.page.set_primary_action({ label: __("Add subscriber"), short_label: __("Add") }, () => this.onboard(), "add");
		this.page.btn_primary?.attr("aria-label", __("Add subscriber"));
		this.page.btn_primary?.hide();
		this.page.set_secondary_action(__("Refresh"), () => this.refresh(), "refresh");
		this.page.btn_secondary?.attr("aria-label", __("Refresh"));
		this.branch_control = this.page.add_field({
			fieldname: "isp_branch", fieldtype: "Select", label: __("Branch"), options: [],
			change: () => {
				const branch = this.branch_control.get_value();
				if (!this.setting_branch && branch && branch !== this.branch) {
					this.branch = branch;
					this.close_dialog();
					this.refresh();
				}
			},
		});
		this.search_control = this.page.add_field({ fieldname: "isp_search", fieldtype: "Data", label: __("Search") });
		this.branch_control.$input.attr("aria-label", __("Branch"));
		this.search_control.$input.attr("aria-label", __("Search records"));
		this.search_control.$input.on("input", () => {
			this.query = this.search_control.get_value().trim().toLocaleLowerCase();
			this.render_records();
		});
		this.root = this.node("div", "isp-desk");
		this.root.setAttribute("aria-busy", "true");
		this.nav = this.node("nav", "isp-links");
		this.nav.setAttribute("aria-label", __("ISP views"));
		this.status = this.node("p", "isp-read-status");
		this.status.setAttribute("role", "status");
		this.content = this.node("section", "isp-section");
		this.business = this.node("section", "isp-business-links");
		this.root.append(this.nav, this.status, this.content, this.business);
		$(this.root).appendTo(this.page.main);
		frappe.router.on("change", () => {
			if (!this.current()) { this.epoch++; this.network_epoch++; this.loading = false; this.close_dialog(); return; }
			this.close_dialog();
			if (frappe.get_route()[1] === "new") {
				this.open_requested = true;
				this.branch = frappe.get_route()[2] || this.branch;
				this.refresh();
				return;
			}
			this.render_navigation();
			this.render_records();
		});
		this.refresh();
	}

	current(epoch = this.epoch, branch = this.branch) {
		return frappe.session.user === this.user && frappe.get_route()[0] === "isp-dashboard" && epoch === this.epoch && branch === this.branch;
	}

	node(tag, class_name = "", text = "") {
		const element = document.createElement(tag);
		if (class_name) element.className = class_name;
		if (text !== "") element.textContent = String(text);
		return element;
	}

	button(label, action, primary = false) {
		const button = this.node("button", `btn btn-${primary ? "primary" : "default"} btn-sm`, label);
		button.type = "button";
		button.addEventListener("click", action);
		return button;
	}

	view() {
		const route = frappe.get_route();
		return route[1] === "network" ? (Object.hasOwn(this.network_kinds, route[2]) ? route[2] : "health") : "subscribers";
	}

	async refresh() {
		const epoch = ++this.epoch, requested_branch = this.branch;
		this.loading = true;
		this.network_epoch++;
		this.close_dialog();
		this.data = null;
		this.content.replaceChildren(this.empty(__("Loading records…")));
		this.root.setAttribute("aria-busy", "true");
		this.status.textContent = __("Loading records…");
		this.page.btn_primary?.hide();
		try {
			const data = await this.ui.call("dashboard", requested_branch ? { branch: requested_branch } : {});
			if (!this.current(epoch, requested_branch)) return;
			this.data = data;
			this.branch = data.selected_branch || null;
			this.setting_branch = true;
			this.branch_control.df.options = (data.branches || []).map(branch => ({ value: branch.name, label: branch.label || branch.name }));
			this.branch_control.refresh();
			await Promise.resolve(this.branch_control.set_value(this.branch));
			this.setting_branch = false;
			if (!this.current(epoch, this.branch)) return;
			this.loaded_at = Date.now();
			this.page.btn_primary?.toggle(Boolean(data.permissions?.onboard && this.branch));
			this.render_navigation();
			this.render_business();
			this.render_records();
			if (this.open_requested) {
				this.open_requested = false;
				this.onboard();
			}
		} catch (error) {
			if (!this.current(epoch)) return;
			this.data = null;
			this.content.replaceChildren(this.empty(this.ui.error_message(error), true));
			this.status.textContent = __("Records unavailable");
		} finally {
			if (epoch === this.epoch) {
				this.loading = false;
				this.setting_branch = false;
				this.root.setAttribute("aria-busy", "false");
			}
		}
	}

	render_navigation() {
		this.nav.replaceChildren();
		const selected = this.view();
		const subscribers = this.button(__("Subscribers"), () => frappe.set_route("isp-dashboard"));
		if (selected === "subscribers") subscribers.setAttribute("aria-current", "page");
		this.nav.append(subscribers);
		for (const [label, doctype, filters] of [
			[__("Plans"), "ISP Plan", {}],
			[__("Invoices"), "Sales Invoice", { custom_isp_branch: this.branch }],
			[__("Payments"), "Payment Entry", { custom_isp_branch: this.branch }],
		]) if (this.ui.can_read(doctype)) this.nav.append(this.button(label, () => this.ui.list(doctype, filters)));
		for (const [kind, label] of Object.entries(this.network_kinds)) {
			const button = this.button(label, () => frappe.set_route("isp-dashboard", "network", kind));
			if (selected === kind) button.setAttribute("aria-current", "page");
			this.nav.append(button);
		}
		if (this.data?.permissions?.settings) this.nav.append(this.button(__("ISP settings"), () => frappe.set_route("Form", "ISP Settings", "ISP Settings")));
	}

	render_business() {
		this.business.replaceChildren();
		const links = this.node("div", "isp-links");
		for (const [label, doctype] of [
			[__("Customers"), "Customer"], [__("Suppliers"), "Supplier"],
			[__("Purchase orders"), "Purchase Order"], [__("Purchase invoices"), "Purchase Invoice"],
			[__("Items"), "Item"], [__("Stock entries"), "Stock Entry"],
			[__("Accounting"), "Journal Entry"], [__("Tasks"), "Task"], [__("Issues"), "Issue"],
			[__("Staff"), "Employee"], [__("Payroll"), "Payroll Entry"],
		]) {
			if (!this.ui.can_read(doctype)) continue;
			links.append(this.button(label, () => this.ui.list(doctype, doctype === "Customer" ? { custom_isp_branch: this.branch } : {})));
		}
		if (links.children.length) this.business.append(this.node("h3", "", __("ERPNext")), links);
	}

	empty(message, error = false) {
		const box = this.node("div", error ? "isp-error" : "isp-empty");
		box.setAttribute("role", error ? "alert" : "status");
		box.append(this.node("div", "", message));
		if (error) box.append(this.button(__("Retry"), () => this.refresh()));
		return box;
	}

	table(headers, rows) {
		const wrap = this.node("div", "isp-record-wrap"), table = this.node("table", "table isp-record-table");
		wrap.tabIndex = 0;
		wrap.setAttribute("role", "region");
		wrap.setAttribute("aria-label", headers[0] || __("ISP records"));
		const head = this.node("thead"), heading = this.node("tr"), body = this.node("tbody");
		for (const label of headers) { const cell = this.node("th", "", label); cell.scope = "col"; heading.append(cell); }
		head.append(heading);
		for (const cells of rows) {
			const row = this.node("tr");
			cells.forEach((value, index) => {
				const cell = this.node("td");
				cell.dataset.label = headers[index];
				if (value instanceof Node) cell.append(value); else cell.textContent = String(value ?? "—");
				row.append(cell);
			});
			body.append(row);
		}
		table.append(head, body); wrap.append(table); return wrap;
	}

	render_records() {
		if (!this.data) return;
		if (!this.branch) {
			this.content.replaceChildren(this.empty(__("No ISP branch is assigned to this login.")));
			this.status.textContent = "";
			return;
		}
		if (this.view() !== "subscribers") { this.load_network(); return; }
		const heading = this.node("div", "isp-section-head");
		heading.append(this.node("h3", "", __("Subscribers")), this.button(__("Open list"), () => this.ui.list("ISP Subscription", { branch: this.branch })));
		const rows = (this.data.subscriptions || []).filter(row => !this.query || [row.name, row.customer_name, row.customer, row.plan].join(" ").toLocaleLowerCase().includes(this.query));
		this.content.replaceChildren(heading);
		if (!rows.length) this.content.append(this.empty(__("No subscribers match this view.")));
		else this.content.append(this.table([__("Subscriber"), __("Plan"), __("Billing"), __("Access"), __("Observed"), __("Actions")], rows.map(row => {
			const name = this.node("div", "", row.customer_name || row.customer || row.name);
			name.append(this.node("small", "isp-secondary", row.name));
			const actions = this.node("div", "isp-record-actions");
			const can_write = typeof frappe.model.can_write === "function" && frappe.model.can_write("ISP Subscription");
			actions.append(this.button(can_write ? __("Edit") : __("Open"), () => frappe.set_route("Form", "ISP Subscription", row.name)));
			if (this.ui.can_read("Sales Invoice")) actions.append(this.button(__("Invoices"), () => this.ui.list("Sales Invoice", { custom_isp_branch: this.branch, custom_isp_subscription: row.name })));
			if (this.data.permissions?.complete_installation && this.data.bridge?.enabled && String(row.installation_status).toLowerCase() !== "complete" && !row.manual_hold && !row.closed) {
				actions.append(this.button(__("Complete installation"), () => {
					const epoch = this.epoch, branch = this.branch;
					this.dialog = this.ui.complete_installation({ subscription: row.name, modified: row.modified, configuration_revision: Number(row.configuration_revision),
						current: () => this.current(epoch, branch), on_complete: () => this.refresh() });
				}));
			}
			return [name, this.data.plans?.find(plan => plan.name === row.plan)?.plan_name || row.plan, row.billing_mode, this.ui.status_element(row), this.ui.when(row.observed_at), actions];
		})));
		this.status.textContent = !this.data.bridge?.enabled ? __("Gateway connection not configured") : __("Gateway results are cached; they do not confirm an individual internet connection.");
	}

	async load_network() {
		const kind = this.view(), branch = this.branch, epoch = this.epoch, request = ++this.network_epoch;
		this.content.replaceChildren(this.empty(__("Loading cached records…")));
		this.status.textContent = __("Cached gateway records · read only");
		try {
			const result = await this.ui.call("network_read", { branch, kind });
			if (!this.current(epoch, branch) || request !== this.network_epoch || this.view() !== kind) return;
			const data = result?.data && typeof result.data === "object" ? result.data : result;
			const keys = { health: ["gateways", "devices"], gateways: ["gateways"], olt: ["devices"], tr069: ["devices"], fiber: ["circuits", "assets"], inventory: ["items"], support: ["tickets"], work: ["orders"] };
			let records = Array.isArray(data) ? data : (Array.isArray(data?.rows) ? data.rows : (keys[kind].map(key => data?.[key]).find(Array.isArray) || []));
			records = records.filter(row => !this.query || [row.id, row.name, row.number, row.kind, row.subject, row.title, row.reference, row.sku, row.identity?.serial, row.identity?.model].join(" ").toLocaleLowerCase().includes(this.query));
			this.content.replaceChildren(this.node("h3", "", this.network_kinds[kind]));
			if (result?.available === false) {
				this.content.append(this.empty(result.state === "BRIDGE_DISABLED" || !this.data.bridge?.enabled ? __("Gateway connection not configured") : __("Cached gateway records are unavailable."), true));
			} else if (!records.length) this.content.append(this.empty(!this.data.bridge?.enabled ? __("Gateway connection not configured") : __("No cached records for this view.")));
			else this.content.append(this.network_table(kind, records));
			if (kind === "fiber" && Array.isArray(data?.links) && data.links.length) {
				this.content.append(this.node("h3", "", __("Fiber links")), this.table([__("From"), __("To"), __("Port")], data.links.map(row => [row.from_id, row.to_id, row.port])));
			}
		} catch (error) {
			if (!this.current(epoch, branch) || request !== this.network_epoch) return;
			this.content.replaceChildren(this.empty(this.ui.error_message(error), true));
		}
	}

	network_table(kind, rows) {
		const value = row => row.state || row.status || row.monitor?.status || __("Unknown");
		const observed = row => this.ui.when(row.sampled_at || row.last_seen_at || row.last_inform || row.last_success_at || row.monitor?.last_success_at);
		if (kind === "inventory") return this.table([__("Item"), __("SKU"), __("Available"), __("Unit")], rows.map(row => [row.name, row.sku, row.available ?? row.available_quantity, row.unit || row.stock_uom]));
		if (kind === "support") return this.table([__("Ticket"), __("Customer"), __("State"), __("Priority")], rows.map(row => [row.number || row.id, row.customer_name || row.customer_id, value(row), row.priority]));
		if (kind === "work") return this.table([__("Work"), __("Kind"), __("Customer"), __("State"), __("Scheduled")], rows.map(row => [row.title || row.reference || row.name || row.id, row.kind, row.customer_name || row.customer_id, value(row), this.ui.when(row.scheduled_at)]));
		if (kind === "fiber") return this.table([__("Asset"), __("Kind"), __("Vendor"), __("Model")], rows.map(row => [row.name || row.id, row.kind, row.vendor, row.model]));
		if (kind === "olt") return this.table([__("OLT"), __("Vendor"), __("Model"), __("Read status"), __("Observed")], rows.map(row => [row.name, row.vendor, row.model, value(row), observed(row)]));
		if (kind === "tr069") return this.table([__("Device"), __("Service"), __("Revision"), __("Observed")], rows.map(row => [row.id, row.service_id, row.revision, observed(row)]));
		return this.table([__("Gateway"), __("Type"), __("Registration"), __("Last seen")], rows.map(row => [row.name || row.gateway_name, row.local_node ? __("Local") : __("Remote"), row.revoked ? __("Revoked") : __("Not revoked"), this.ui.when(row.last_seen_at)]));
	}

	close_dialog() {
		if (!this.dialog) return;
		if (this.dialog.fields_dict?.password) this.dialog.set_value("password", "");
		this.dialog.hide();
		this.dialog = null;
	}

	onboard() {
		if (!this.data?.permissions?.onboard || !this.branch || !this.current()) return;
		const branch = this.branch, epoch = this.epoch, plans = this.data.plans || [], gateways = this.data.gateways || [];
		if (!plans.length || !gateways.length) {
			frappe.msgprint(__("Add an ISP plan and a gateway for this branch before adding a subscriber."));
			return;
		}
		let busy = false, payload = null, dialog;
		const current = () => this.current(epoch, branch);
		const plan_choice = () => plans.find(plan => plan.name === dialog.get_value("plan"));
		const credentials = () => {
			if (!dialog) return;
			const kind = String(plan_choice()?.access_kind || "").toLowerCase(), ipoe = kind === "ipoe";
			dialog.set_df_property("account_mode", "hidden", ipoe);
			dialog.set_df_property("mac_address", "hidden", !ipoe);
			dialog.set_df_property("mac_address", "reqd", ipoe);
			const manual = !ipoe && dialog.get_value("account_mode") === "manual";
			for (const field of ["username", "password"]) {
				dialog.set_df_property(field, "hidden", !manual);
				dialog.set_df_property(field, "reqd", manual);
				if (!manual) dialog.set_value(field, "");
			}
			this.ui.label_controls(dialog);
		};
		dialog = new frappe.ui.Dialog({
			title: __("Add subscriber"), size: "large",
			fields: [
				{ fieldtype: "Data", fieldname: "customer_name", label: __("Customer name"), reqd: 1 },
				{ fieldtype: "Data", fieldname: "branch_name", label: __("Branch"), read_only: 1, default: this.data.branches?.find(row => row.name === branch)?.label || branch },
				{ fieldtype: "Column Break" },
				{ fieldtype: "Select", fieldname: "plan", label: __("Plan"), reqd: 1, options: [{ value: "", label: __("Choose a plan") }, ...plans.map(plan => ({ value: plan.name, label: `${plan.plan_name || plan.name} · ${this.ui.money(plan.monthly_centavos)}` }))], default: plans.length === 1 ? plans[0].name : "", onchange: credentials },
				{ fieldtype: "Select", fieldname: "gateway", label: __("Gateway"), reqd: 1, options: [{ value: "", label: __("Choose a gateway") }, ...gateways.map(gateway => ({ value: gateway.name, label: gateway.gateway_name || gateway.name }))], default: gateways.length === 1 ? gateways[0].name : "" },
				{ fieldtype: "Section Break" },
				{ fieldtype: "Select", fieldname: "billing_mode", label: __("Billing type"), options: "Prepaid\nPostpaid", default: "Prepaid", reqd: 1 },
				{ fieldtype: "Date", fieldname: "billing_start", label: __("Billing start"), description: __("Leave blank to start when installation is completed.") },
				{ fieldtype: "Column Break" },
				{ fieldtype: "Select", fieldname: "account_mode", label: __("PPPoE account"), options: [{ value: "auto", label: __("Generate automatically") }, { value: "manual", label: __("Enter manually") }], default: "auto", onchange: credentials },
				{ fieldtype: "Data", fieldname: "username", label: __("Username"), hidden: 1 },
				{ fieldtype: "Password", fieldname: "password", label: __("Password"), hidden: 1 },
				{ fieldtype: "Data", fieldname: "mac_address", label: __("Router MAC address"), hidden: 1 },
				{ fieldtype: "Data", fieldname: "ip_address", label: __("Assigned IPv4"), description: __("Use the fixed address required by the selected gateway, if applicable.") },
				{ fieldtype: "Section Break" },
				{ fieldtype: "Data", fieldname: "phone", label: __("Phone") },
				{ fieldtype: "Column Break" },
				{ fieldtype: "Small Text", fieldname: "address", label: __("Installation address") },
			],
			primary_action_label: __("Save"),
			primary_action: async values => {
				if (busy || !current()) return;
				if (!payload) {
					payload = { request_id: this.ui.uuid(), branch, plan: values.plan, gateway: values.gateway,
						customer_name: values.customer_name, billing_mode: values.billing_mode,
						phone: values.phone || "", address: values.address || "" };
					if (values.billing_start) payload.billing_start = values.billing_start;
					if (values.ip_address) payload.ip_address = values.ip_address;
					if (String(plan_choice()?.access_kind).toLowerCase() === "ipoe") payload.mac_address = values.mac_address;
					else {
						payload.account_mode = values.account_mode;
						if (values.account_mode === "manual") { payload.username = values.username; payload.password = values.password; }
					}
					Object.freeze(payload);
				}
				busy = true; dialog.get_primary_btn().prop("disabled", true);
				try {
					const result = await this.ui.call("onboard", payload);
					if (!current()) return;
					const subscription = typeof result.subscription === "string" ? result.subscription : result.subscription?.name;
					if (!subscription) throw new Error(__("The subscriber result was not confirmed. Retry the same request."));
					dialog.set_value("password", ""); dialog.hide(); this.dialog = null;
					frappe.set_route("Form", "ISP Subscription", subscription);
				} catch (error) {
					if (!current()) return;
					dialog.$body.find(".isp-form-message").remove();
					$("<p class='isp-form-message text-danger' role='alert'></p>").text(this.ui.error_message(error)).appendTo(dialog.$body);
					if (this.ui.uncertain(error)) {
						this.ui.lock_controls(dialog, true);
						dialog.get_primary_btn().text(__("Retry same request"));
						this.ui.label_controls(dialog);
					} else {
						payload = null;
						this.ui.lock_controls(dialog, false);
						credentials();
						dialog.get_primary_btn().text(__("Save"));
					}
				} finally { busy = false; if (current()) dialog.get_primary_btn().prop("disabled", false); }
			},
		});
		dialog.$wrapper.addClass("isp-native-dialog");
		dialog.$wrapper.on("hidden.bs.modal.isp", () => {
			payload = null;
			dialog.set_value("password", "");
			if (this.dialog === dialog) this.dialog = null;
			dialog.$wrapper.remove();
		});
		this.dialog = dialog; dialog.show(); credentials();
	}
}
