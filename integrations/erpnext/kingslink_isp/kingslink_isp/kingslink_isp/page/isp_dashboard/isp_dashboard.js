frappe.pages["isp-dashboard"].on_page_load = function (wrapper) {
	$(wrapper).addClass("isp-page");
	const start = () => { wrapper.isp_desk = new KingslinkISPDesk(wrapper); };
	if (window.kingslink_isp?.ui?.call) start(); else frappe.require("isp_ui.bundle.js", start);
};
frappe.pages["isp-dashboard"].on_page_show = function (wrapper) {
	if (wrapper.isp_desk && !wrapper.isp_desk.loading && Date.now() - wrapper.isp_desk.loaded_at > 30000) wrapper.isp_desk.refresh();
};

class KingslinkISPDesk {
	constructor(wrapper) {
		this.ui = kingslink_isp.ui; this.user = frappe.session.user;
		this.page = frappe.ui.make_app_page({ parent: wrapper, title: __("ISP"), single_column: true });
		const route = this.ui.route();
		this.branch = route[1] === "new" ? (route[2] || null) : null;
		this.open_requested = route[1] === "new";
		this.data = null; this.epoch = 0; this.network_epoch = 0; this.loaded_at = 0; this.loading = false;
		this.query = ""; this.directory_status = "All"; this.offset = 0; this.dialog = null;
		this.groups = { customer: __("Customers"), billing: __("Billing"), network: __("Network"), operations: __("Operations"), business: __("Business"), settings: __("Settings") };
		const sidebarRoutes = new Set((frappe.boot?.module_sidebars?.["Kingslink ISP"]?.items || [])
			.filter(item => item.link_type === "Page" && item.link_to === "isp-dashboard").map(item => item.route || ""));
		$(wrapper).toggleClass("isp-sidebar-navigation", ["", "billing", "network", "operations", "business", "settings"].every(route => sidebarRoutes.has(route)));
		this.network_kinds = { health: __("Gateways"), gateways: __("Gateways"), olt: __("OLT observations"), tr069: __("TR-069 observations"), fiber: __("Fiber observations") };
		this.page.set_secondary_action(__("Refresh"), () => this.refresh(), "refresh");
		this.page.btn_secondary?.attr("aria-label", __("Refresh"));
		this.branch_control = this.page.add_field({ fieldname: "isp_branch", fieldtype: "Select", label: __("Branch"), options: [], change: () => {
			const branch = this.branch_control.get_value();
			if (!this.setting_branch && branch && branch !== this.branch) { this.branch = branch; this.offset = 0; this.close_dialog(); this.refresh(); }
		} });
		this.search_control = this.page.add_field({ fieldname: "isp_search", fieldtype: "Data", label: __("Search") });
		this.filter_control = this.page.add_field({ fieldname: "isp_status", fieldtype: "Select", label: __("Status"), options: [
			{ value: "All", label: __("All subscribers") }, { value: "installation", label: __("Installation") }, { value: "active", label: __("Access eligible") },
			{ value: "suspended", label: __("Suspended") }, { value: "overdue", label: __("Overdue") }, { value: "unpaid", label: __("Unpaid") },
		], change: () => { const value = this.filter_control.get_value() || "All"; if (value !== this.directory_status) { this.directory_status = value; this.offset = 0; this.render_records(); } } });
		for (const [control, label] of [[this.branch_control, __("Branch")], [this.search_control, __("Search subscribers")], [this.filter_control, __("Subscriber status")]]) control.$input.attr("aria-label", label);
		this.search_control.$input.on("input", () => {
			this.query = this.search_control.get_value().trim(); this.offset = 0; window.clearTimeout(this.search_timer);
			this.search_timer = window.setTimeout(() => { if (this.current() && this.view() === "customer") this.render_records(); }, 200);
		});
		this.root = this.node("div", "isp-desk"); this.root.setAttribute("aria-busy", "true");
		this.nav = this.node("nav", "isp-groups"); this.nav.setAttribute("aria-label", __("Workspace"));
		this.status = this.node("p", "isp-read-status"); this.status.setAttribute("role", "status");
		this.content = this.node("section", "isp-section"); this.root.append(this.nav, this.status, this.content); $(this.root).appendTo(this.page.main);
		frappe.router.on("change", () => {
			if (!this.current()) { this.epoch++; this.network_epoch++; this.loading = false; window.clearTimeout(this.search_timer); this.close_dialog(); return; }
			this.close_dialog(); this.offset = 0; this.open_requested = false;
			if (this.ui.route()[1] === "new") { this.open_requested = true; this.branch = this.ui.route()[2] || this.branch; this.refresh(); return; }
			this.render_navigation(); this.render_records();
		});
		this.refresh();
	}
	current(epoch = this.epoch, branch = this.branch) { return frappe.session.user === this.user && this.ui.route()[0] === "isp-dashboard" && epoch === this.epoch && branch === this.branch; }
	context() { const epoch = this.epoch, branch = this.branch, request = this.network_epoch; return () => this.current(epoch, branch) && request === this.network_epoch; }
	node(tag, class_name = "", text = "") { const element = document.createElement(tag); if (class_name) element.className = class_name; if (text !== "") element.textContent = String(text); return element; }
	button(label, action, primary = false) { const button = this.node("button", `btn btn-${primary ? "primary" : "default"} btn-sm`, label); button.type = "button"; button.addEventListener("click", action); return button; }
	can_create(doctype) { return typeof frappe.model.can_create === "function" && frappe.model.can_create(doctype); }
	view() { const key = this.ui.route()[1]; return Object.hasOwn(this.groups, key) ? key : "customer"; }
	php(value) { return value == null || !Number.isFinite(Number(value)) ? "—" : this.ui.money(Math.round(Number(value) * 100)); }
	section(title, actions = []) { const box = this.node("section", "isp-workspace-section"), head = this.node("div", "isp-section-head"); head.append(this.node("h3", "", title)); const toolbar = this.node("div", "isp-record-actions"); actions.forEach(action => { if (action) toolbar.append(action); }); head.append(toolbar); box.append(head); return box; }
	native_link(label, doctype, filters = {}, add = false, values = {}) { if (!this.ui.can_read(doctype)) return null; return this.button(label, () => add ? this.ui.native_new(doctype, values) : this.ui.list(doctype, filters)); }
	empty(message, error = false) { const box = this.node("div", error ? "isp-error" : "isp-empty"); box.setAttribute("role", error ? "alert" : "status"); box.append(this.node("div", "", message)); if (error) box.append(this.button(__("Retry"), () => this.data ? this.render_records() : this.refresh())); return box; }

	async refresh() {
		const epoch = ++this.epoch, requested_branch = this.branch; this.loading = true; this.network_epoch++; this.close_dialog(); this.data = null;
		this.content.replaceChildren(this.empty(__("Loading records…"))); this.root.setAttribute("aria-busy", "true"); this.status.textContent = ""; this.page.btn_primary?.hide();
		try {
			const data = await this.ui.call("dashboard", requested_branch ? { branch: requested_branch } : {});
			if (!this.current(epoch, requested_branch)) return;
			this.data = data; this.branch = data.selected_branch || null; this.setting_branch = true;
			this.branch_control.df.options = (data.branches || []).map(branch => ({ value: branch.name, label: branch.label || branch.name })); this.branch_control.refresh();
			await Promise.resolve(this.branch_control.set_value(this.branch)); this.setting_branch = false;
			if (!this.current(epoch, this.branch)) return;
			this.loaded_at = Date.now(); this.render_navigation(); await this.render_records();
			if (this.current(epoch, this.branch) && this.open_requested && this.ui.route()[1] === "new") { this.open_requested = false; this.onboard(); }
		} catch (error) { if (this.current(epoch)) { this.data = null; this.content.replaceChildren(this.empty(this.ui.error_message(error), true)); } }
		finally { if (epoch === this.epoch) { this.loading = false; this.setting_branch = false; this.root.setAttribute("aria-busy", "false"); } }
	}
	render_navigation() {
		this.nav.replaceChildren(); const group = this.view();
		for (const [key, label] of Object.entries(this.groups)) {
			if (key === "settings" && !this.data?.permissions?.settings) continue;
			const button = this.button(label, () => frappe.set_route("isp-dashboard", key)); if (key === group) button.setAttribute("aria-current", "page"); this.nav.append(button);
		}
		this.search_control.$wrapper.toggle(group === "customer"); this.filter_control.$wrapper.toggle(group === "customer");
		this.page.btn_primary?.hide();
		if (group === "customer" && this.branch && this.data?.permissions?.onboard) {
			this.page.set_primary_action({ label: __("Add subscriber"), short_label: __("Add") }, () => this.onboard(), "add"); this.page.btn_primary?.attr("aria-label", __("Add subscriber")).show();
		}
	}
	table(headers, rows) {
		const wrap = this.node("div", "isp-record-wrap"), table = this.node("table", "table isp-record-table"); wrap.tabIndex = 0; wrap.setAttribute("role", "region"); wrap.setAttribute("aria-label", headers[0] || __("Records"));
		const head = this.node("thead"), heading = this.node("tr"), body = this.node("tbody");
		for (const label of headers) { const cell = this.node("th", "", label); cell.scope = "col"; heading.append(cell); } head.append(heading);
		for (const cells of rows) { const row = this.node("tr"); cells.forEach((value, index) => { const cell = this.node("td"); cell.dataset.label = headers[index]; if (value instanceof Node) cell.append(value); else cell.textContent = String(value ?? "—"); row.append(cell); }); body.append(row); }
		table.append(head, body); wrap.append(table); return wrap;
	}
	async render_records() {
		if (!this.data) return; this.render_navigation(); const group = this.view(), branch = this.branch, epoch = this.epoch, request = ++this.network_epoch;
		this.status.textContent = ""; this.content.classList.toggle("isp-business-grid", group === "business");
		if (!branch) { this.content.replaceChildren(this.empty(__("No ISP branch is assigned to this login."))); return; }
		this.content.replaceChildren(this.empty(__("Loading records…"))); this.root.setAttribute("aria-busy", "true");
		const current = () => this.current(epoch, branch) && request === this.network_epoch && this.view() === group;
		try {
			if (group === "customer") { const query = this.query, data = await this.ui.call("directory", { branch, query, offset: this.offset, limit: 50, status: this.directory_status }); if (current() && query === this.query) this.render_directory(data); }
			else if (group === "billing" || group === "business" || group === "settings") { const data = await this.ui.call("business_dashboard", { branch }); if (current()) this.render_company(group, data); }
			else if (group === "operations") { const data = await this.ui.call("operations_dashboard", { branch }); if (current()) this.render_operations(data); }
			else {
				const kind = this.ui.route()[2];
				if (kind && Object.hasOwn(this.network_kinds, kind)) { const data = await this.ui.call("network_read", { branch, kind }); if (current()) this.render_cached(kind, data); }
				else { const [network, operations] = await Promise.all([this.ui.call("network_dashboard", { branch, offset: this.offset, limit: 50 }), this.ui.call("operations_dashboard", { branch })]); if (current()) this.render_network(network, operations); }
			}
		} catch (error) { if (current()) this.content.replaceChildren(this.empty(this.ui.error_message(error), true)); }
		finally { if (current()) this.root.setAttribute("aria-busy", "false"); }
	}
	render_directory(data) {
		const current = this.context(), heading = this.section(__("Subscribers"), [this.native_link(__("Open list"), "ISP Subscription", { branch: this.branch }), this.native_link(__("Customers"), "Customer", { custom_isp_branch: this.branch })]);
		const rows = data.rows || []; this.content.replaceChildren(heading);
		if (!rows.length) heading.append(this.empty(__("No subscribers match this view.")));
		else heading.append(this.table([__("Subscriber"), __("Plan"), __("Billing"), __("Outstanding"), __("Access"), __("Actions")], rows.map(row => {
			const name = this.node("div", "", row.customer_name || row.customer || row.name); if (row.phone) name.append(this.node("small", "isp-secondary", row.phone));
			const billing = this.node("div", "", row.billing_status || row.billing_mode); billing.append(this.node("small", "isp-secondary", row.billing_mode));
			const actions = this.node("div", "isp-record-actions");
			if (data.permissions?.finance && this.can_create("Payment Entry") && Number(row.outstanding_amount) > 0) actions.append(this.button(__("Pay"), async event => { const button = event.currentTarget; button.disabled = true; try { await this.ui.pay(row.name, current); } catch (error) { if (current()) frappe.msgprint(this.ui.error_message(error)); } finally { if (current()) button.disabled = false; } }, true));
			actions.append(this.button(frappe.model.can_write?.("ISP Subscription") ? __("Edit") : __("Open"), () => frappe.set_route("Form", "ISP Subscription", row.name)));
			if (row.invoice && this.ui.can_read("Sales Invoice")) { actions.append(this.button(__("Invoice"), () => frappe.set_route("Form", "Sales Invoice", row.invoice))); actions.append(this.button(__("Print"), () => frappe.set_route("print", "Sales Invoice", row.invoice))); }
			if (data.permissions?.owner && !row.closed) actions.append(this.button(row.manual_hold ? __("Release hold") : __("Suspend"), () => { this.dialog = this.ui.hold_dialog({ subscription: row.name, modified: row.modified, configuration_revision: Number(row.configuration_revision), held: !row.manual_hold, current, on_complete: () => this.render_records() }); }));
			if (row.installation_work_order && row.installation_status !== "Complete" && this.ui.can_read("ISP Work Order")) actions.append(this.button(__("Open installation work order"), () => { if (current()) frappe.set_route("Form", "ISP Work Order", row.installation_work_order); }));
			else if (!row.installation_work_order && data.permissions?.operate && this.data.bridge?.enabled && row.installation_status !== "Complete" && !row.manual_hold && !row.closed) actions.append(this.button(__("Complete installation"), () => { this.dialog = this.ui.complete_installation({ subscription: row.name, modified: row.modified, configuration_revision: Number(row.configuration_revision), current, on_complete: () => this.render_records() }); }));
			return [name, row.plan_name || row.plan, billing, this.node("span", "isp-amount", this.php(row.outstanding_amount)), this.ui.status_element(row), actions];
		})));
		this.pagination(heading, data.offset || 0, data.limit || 50, data.has_more, data.total);
		this.status.textContent = this.data.bridge?.enabled ? __("Gateway results are cached; they do not confirm an individual internet connection.") : __("Gateway connection not configured");
	}
	pagination(parent, offset, limit, more, total) {
		const controls = this.node("div", "isp-pagination");
		if (total != null) controls.append(this.node("span", "isp-secondary", __("{0} records", [total])));
		const previous = this.button(__("Previous"), () => { this.offset = Math.max(0, offset - limit); this.render_records(); }); previous.disabled = offset === 0;
		const next = this.button(__("Next"), () => { this.offset = offset + limit; this.render_records(); }); next.disabled = !more; controls.append(previous, next); parent.append(controls);
	}
	render_company(group, data) {
		this.company_data = data; this.content.replaceChildren(); this.content.classList.toggle("isp-business-grid", group === "business");
		const filters = { custom_isp_branch: this.branch }, values = { ...filters, company: data.company };
		if (data.cost_center) values.cost_center = data.cost_center;
		const add = (label, type, defaults = values) => this.can_create(type) ? this.native_link(label, type, {}, true, defaults) : null;
		const panel = (title, entries) => {
			const box = this.section(title); const links = this.node("div", "isp-module-links");
			for (const [label, type, scoped = true] of entries) {
				if (!this.ui.can_read(type)) continue;
				const row = this.node("div", "isp-module-row"); row.append(this.native_link(label, type, scoped ? filters : {}));
				if (data.counts?.[type] != null) row.append(this.node("span", "isp-module-count", data.counts[type]));
				const defaults = scoped ? { ...values } : {};
				if (data.hr_branch && ["Employee", "Payroll Entry"].includes(type)) defaults.branch = data.hr_branch;
				const button = add(__("Add {0}", [label.toLocaleLowerCase()]), type, defaults); if (button) row.append(button); links.append(row);
			}
			if (links.children.length) { box.append(links); this.content.append(box); }
		};
		if (group === "billing") {
			panel(__("Billing"), [[__("Plans"), "ISP Plan", false], [__("Invoices"), "Sales Invoice"], [__("Payments"), "Payment Entry"], [__("Checkouts"), "ISP Checkout"], [__("Payment events"), "ISP Payment Event"]]);
			if (this.ui.can_read("Sales Invoice")) {
				const box = this.section(__("Collections")), links = this.node("div", "isp-links");
				links.append(this.native_link(__("Unpaid invoices"), "Sales Invoice", { ...filters, docstatus: 1, outstanding_amount: [">", 0] }));
				box.append(links); this.content.append(box);
			}
			return;
		}
		if (group === "settings") {
			if (!this.data.permissions?.settings) { this.content.append(this.empty(__("Settings are not available for this login."))); return; }
			const box = this.section(__("Settings")), links = this.node("div", "isp-links");
			if (data.company && this.ui.can_read("Company")) links.append(this.button(__("Company"), () => frappe.set_route("Form", "Company", data.company)));
			for (const [label, type, terms] of [[__("Branches"), "ISP Branch", {}], [__("Gateways"), "ISP Gateway", { branch: this.branch }], [__("Adapters"), "ISP Network Adapter", { branch: this.branch }], [__("Device profiles"), "ISP Network Profile", { branch: this.branch }], [__("Payment routes"), "ISP Payment Route", { branch: this.branch }]]) {
				const link = this.native_link(label, type, terms); if (!link) continue;
				const row = this.node("div", "isp-module-row"); row.append(link);
				if (this.can_create(type)) row.append(this.native_link(__("Add {0}", [label.toLocaleLowerCase()]), type, {}, true, type === "ISP Branch" ? { company: data.company } : { branch: this.branch }));
				links.append(row);
			}
			links.append(this.button(__("ISP settings"), () => frappe.set_route("Form", "ISP Settings", "ISP Settings"))); box.append(links); this.content.append(box); return;
		}
		panel(__("Purchasing"), [[__("Suppliers"), "Supplier", false], [__("Purchase orders"), "Purchase Order"], [__("Purchase receipts"), "Purchase Receipt"], [__("Purchase invoices"), "Purchase Invoice"]]);
		panel(__("Stock"), [[__("Items"), "Item", false], [__("Stock entries"), "Stock Entry"], [__("Assets"), "Asset"]]);
		panel(__("Accounts"), [[__("Invoices"), "Sales Invoice"], [__("Payments"), "Payment Entry"]]);
		panel(__("Staff"), [[__("Employees"), "Employee"], [__("Expense claims"), "Expense Claim"]]);
		panel(__("Payroll"), [[__("Payroll entries"), "Payroll Entry"], [__("Salary slips"), "Salary Slip"]]);
		for (const [title, rows, headers, map] of [
			[__("Purchase invoices"), data.purchase_invoices, [__("Invoice"), __("Supplier"), __("Total"), __("Outstanding"), __("Actions")], row => [row.name, row.supplier_name, this.php(row.grand_total), this.php(row.outstanding_amount), this.button(__("Open"), () => frappe.set_route("Form", "Purchase Invoice", row.name))]],
			[__("Payroll"), data.payroll, [__("Payroll"), __("From"), __("To"), __("Status"), __("Actions")], row => [row.name, row.start_date, row.end_date, row.status, this.button(__("Open"), () => frappe.set_route("Form", "Payroll Entry", row.name))]],
		]) if (Array.isArray(rows) && rows.length) { const box = this.section(title); box.append(this.table(headers, rows.map(map))); this.content.append(box); }
		if (!this.content.children.length) this.content.append(this.empty(__("No business modules are assigned to this login.")));
	}
	render_operations(data) {
		const current = this.context(), ops = this.ui.operations;
		const work = this.section(__("Work orders"), [data.permissions?.operate && ops ? this.button(__("Add work order"), () => { this.dialog = ops.work_dialog({ data, branch: this.branch, current, on_complete: () => this.render_records() }); }, true) : null, this.native_link(__("Open list"), "ISP Work Order", { branch: this.branch })]);
		const rows = data.work_orders || [];
		work.append(rows.length ? this.table([__("Work order"), __("Subscriber"), __("Status"), __("Assigned"), __("Scheduled"), __("Actions")], rows.map(row => [row.subject, data.subscriptions?.find(sub => sub.name === row.subscription)?.customer_name || row.subscription, row.status, data.technicians?.find(person => person.name === row.assignee)?.label || row.assignee || "—", this.ui.when(row.scheduled_at), this.button(__("Open"), () => frappe.set_route("Form", "ISP Work Order", row.name))])) : this.empty(__("No work orders in this branch.")));
		const support = this.section(__("Support"), [data.permissions?.operate && ops ? this.button(__("Add ticket"), () => { this.dialog = ops.issue_dialog({ data, branch: this.branch, current, on_complete: () => this.render_records() }); }) : null, this.native_link(__("Open list"), "Issue", { custom_isp_branch: this.branch })]);
		const issues = data.issues || []; support.append(issues.length ? this.table([__("Ticket"), __("Subject"), __("Status"), __("Actions")], issues.map(row => [row.name, row.subject, row.status, this.button(__("Open"), () => frappe.set_route("Form", "Issue", row.name))])) : this.empty(__("No support tickets in this branch.")));
		this.content.replaceChildren(work, support);
	}
	render_network(data, operations) {
		const current = this.context(); this.content.replaceChildren();
		const devices = this.section(__("ONU"), [this.can_create("ISP ONU") ? this.native_link(__("Add ONU"), "ISP ONU", {}, true, { branch: this.branch }) : null, this.native_link(__("Open list"), "ISP ONU", { branch: this.branch })]);
		const rows = data.onus || [];
		devices.append(rows.length ? this.table([__("ONU"), __("Subscriber"), __("OLT / PON"), __("Optical"), __("Status"), __("Actions")], rows.map(row => {
			const actions = this.node("div", "isp-record-actions"); actions.append(this.button(data.permissions?.manage ? __("Configure") : __("Open"), () => frappe.set_route("Form", "ISP ONU", row.name)));
			if (data.permissions?.operate && this.ui.network) for (const [kind, label] of [["refresh", __("Refresh device")], ["reboot", __("Reboot")], ["wifi", __("Wi-Fi")]]) if (row.capabilities?.[kind]) actions.append(this.button(label, () => { this.dialog = this.ui.network.action_dialog({ onu: row, operation: kind, current, on_complete: () => this.render_records() }); }));
			return [row.onu_name || row.name, operations.subscriptions?.find(sub => sub.name === row.subscription)?.customer_name || row.subscription || "—", [row.olt, row.pon_port].filter(Boolean).join(" / ") || "—", row.rx_dbm == null ? "—" : `${row.rx_dbm} dBm`, row.status || __("Unknown"), actions];
		})) : this.empty(__("No ONU records in this branch.")));
		this.pagination(devices, data.page?.offset || 0, data.page?.limit || 50, data.page?.has_more); this.content.append(devices);
		const olt = this.section(__("OLT"), [this.can_create("ISP OLT") ? this.native_link(__("Add OLT"), "ISP OLT", {}, true, { branch: this.branch }) : null, this.native_link(__("Open list"), "ISP OLT", { branch: this.branch })]);
		olt.append(data.olts?.length ? this.table([__("OLT"), __("Status"), __("Observed"), __("Actions")], data.olts.map(row => [row.olt_name || row.name, row.status || __("Unknown"), this.ui.when(row.observed_at), this.button(data.permissions?.manage ? __("Configure") : __("Open"), () => frappe.set_route("Form", "ISP OLT", row.name))])) : this.empty(__("No OLT records in this branch."))); this.content.append(olt);
		const fiber = this.section(__("Fiber"), [operations.permissions?.manage && this.ui.operations ? this.button(__("Add node"), () => { this.dialog = this.ui.operations.fiber_dialog({ data: operations, branch: this.branch, current, on_complete: () => this.render_records() }); }) : null, operations.permissions?.operate && this.ui.operations ? this.button(__("Reserve port"), () => { this.dialog = this.ui.operations.reserve_dialog({ data: operations, branch: this.branch, current, on_complete: () => this.render_records() }); }) : null, this.native_link(__("Nodes"), "ISP Fiber Node", { branch: this.branch }), this.native_link(__("Connections"), "ISP Fiber Connection", { branch: this.branch })]);
		fiber.append(operations.fiber_nodes?.length ? this.table([__("Node"), __("Kind"), __("Parent"), __("Capacity"), __("Actions")], operations.fiber_nodes.map(row => [row.label, row.kind, operations.fiber_nodes.find(parent => parent.name === row.parent_node)?.label || "—", row.capacity, this.button(__("Open"), () => frappe.set_route("Form", "ISP Fiber Node", row.name))])) : this.empty(__("No fiber nodes in this branch."))); this.content.append(fiber);
		const configuration = this.section(__("Network settings"), [this.native_link(__("Adapters"), "ISP Network Adapter", { branch: this.branch }), this.native_link(__("Profiles"), "ISP Network Profile", { branch: this.branch }), this.native_link(__("Gateways"), "ISP Gateway", { branch: this.branch }), this.native_link(__("Action history"), "ISP Network Action", { branch: this.branch }), this.button(__("TR-069 observations"), () => frappe.set_route("isp-dashboard", "network", "tr069"))]); this.content.append(configuration);
		this.status.textContent = __("Device results are cached. Commands and observed results are separate.");
	}
	render_cached(kind, result) {
		const data = result?.data || result, keys = { health: ["gateways", "devices"], gateways: ["gateways"], olt: ["devices"], tr069: ["devices"], fiber: ["circuits", "assets"] };
		const rows = Array.isArray(data) ? data : (Array.isArray(data?.rows) ? data.rows : keys[kind].map(key => data?.[key]).find(Array.isArray) || []);
		const box = this.section(this.network_kinds[kind], [this.button(__("Network"), () => frappe.set_route("isp-dashboard", "network"))]);
		box.append(rows.length ? this.table([__("Record"), __("Status"), __("Observed")], rows.map(row => [row.name || row.id, row.state || row.status || row.monitor?.status || __("Unknown"), this.ui.when(row.sampled_at || row.last_seen_at || row.last_inform || row.monitor?.last_success_at)])) : this.empty(result?.available === false ? __("Cached records are unavailable.") : __("No cached records.")));
		this.content.replaceChildren(box); this.status.textContent = __("Cached gateway observations · read only");
	}
	close_dialog() { if (!this.dialog) return; if (this.dialog.fields_dict?.password) this.dialog.set_value("password", ""); this.dialog.hide(); this.dialog = null; }

	onboard() {
		if (!this.data?.permissions?.onboard || !this.branch || !this.current() || this.view() !== "customer") return;
		const branch = this.branch, epoch = this.epoch, plans = this.data.plans || [], gateways = this.data.gateways || [];
		if (!plans.length || !gateways.length) {
			frappe.msgprint(__("Add an ISP plan and a gateway for this branch before adding a subscriber."));
			return;
		}
		let busy = false, payload = null, dialog;
		const current = this.context();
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
					if (result.work_order) frappe.set_route("Form", "ISP Work Order", result.work_order);
					else frappe.set_route("Form", "ISP Subscription", subscription);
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
