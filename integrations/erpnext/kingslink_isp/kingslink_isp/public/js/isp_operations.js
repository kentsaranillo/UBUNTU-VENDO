/* Native ISP operations. Draft dialogs call only the scoped, revision-checked RPCs. */
frappe.provide("kingslink_isp.ui");
(() => {
	const ui = kingslink_isp.ui;
	const choices = (rows, label) => [{ value: "", label: __("Choose…") }, ...(rows || []).map(row => ({ value: row.name, label: row[label] || row.label || row.name }))];
	const required = (value, label, minimum = 1) => { const text = String(value || "").trim(); if (text.length < minimum) throw new Error(__("Complete {0}.", [label])); return text; };
	const coordinates = values => {
		const latitude = String(values.latitude ?? "").trim(), longitude = String(values.longitude ?? "").trim();
		if (!latitude && !longitude) return { latitude: null, longitude: null };
		if (!latitude || !longitude || !Number.isFinite(Number(latitude)) || !Number.isFinite(Number(longitude)) || Math.abs(Number(latitude)) > 90 || Math.abs(Number(longitude)) > 180) throw new Error(__("Enter both valid latitude and longitude."));
		return { latitude: Number(latitude), longitude: Number(longitude) };
	};
	const coordinate_fields = row => [
		{ fieldtype: "Data", fieldname: "latitude", label: __("Latitude"), default: row?.has_coordinates ? String(row.latitude) : "" },
		{ fieldtype: "Data", fieldname: "longitude", label: __("Longitude"), default: row?.has_coordinates ? String(row.longitude) : "" },
	];
	const optional = value => value || null;
	const on_complete = callback => result => { frappe.show_alert({ message: __("Saved"), indicator: "green" }); callback?.(result); };
	if (!ui.operations) ui.operations = {
		work_dialog({ data, branch, order, action = "create", current, on_complete: done }) {
			const create = !order, schedule = create || action === "schedule", complete = action === "complete", installation = complete && order?.kind === "Installation";
			const fields = [];
			if (create) fields.push(
				{ fieldtype: "Link", fieldname: "subscription", label: __("Subscriber"), options: "ISP Subscription", get_query: () => ({ filters: { branch, closed: 0 } }), reqd: 1 },
				{ fieldtype: "Select", fieldname: "kind", label: __("Kind"), options: "Repair\nInstallation", default: "Repair", reqd: 1 },
				{ fieldtype: "Data", fieldname: "subject", label: __("Subject"), reqd: 1 },
				{ fieldtype: "Link", fieldname: "issue", label: __("Support ticket"), options: "Issue", get_query: () => ({ filters: { custom_isp_branch: branch } }) },
			);
			if (schedule) fields.push(
				{ fieldtype: "Select", fieldname: "assignee", label: __("Technician"), options: choices(data.technicians), default: order?.assignee || "", reqd: !create },
				{ fieldtype: "Datetime", fieldname: "scheduled_at", label: __("Scheduled at"), default: order?.scheduled_at || "", reqd: !create },
			);
			if (!create) fields.push({ fieldtype: "Small Text", fieldname: "notes", label: complete ? __("Completion evidence") : __("Work notes"), reqd: 1 });
			if (installation) fields.push({ fieldtype: "Check", fieldname: "billing_confirmed", label: __("I verified the installation. This starts billing and may submit a sales invoice."), reqd: 1 });
			if (action === "cancel") fields.push({ fieldtype: "Check", fieldname: "confirmed", label: __("Cancel this work order"), reqd: 1 });
			const labels = { create: __("Add work order"), schedule: __("Schedule"), start: __("Start work"), complete: __("Complete work"), cancel: __("Cancel work order") };
			return ui.rpc_dialog({ title: labels[action], fields, operation: create ? "create_work_order" : "update_work_order", current, primary: create ? __("Save") : labels[action], on_complete: on_complete(done), payload: values => {
				if (create) return { request_id: ui.uuid(), subscription: values.subscription, kind: values.kind, subject: required(values.subject, __("subject")), assignee: optional(values.assignee), scheduled_at: optional(values.scheduled_at), issue: optional(values.issue) };
				if (action === "cancel" && !values.confirmed) throw new Error(__("Confirm cancellation."));
				const payload = { request_id: ui.uuid(), work_order: order.name, expected_revision: Number(order.revision), action, notes: required(values.notes, complete ? __("completion evidence") : __("work notes"), complete ? 10 : 1) };
				if (action === "schedule") { payload.assignee = values.assignee; payload.scheduled_at = values.scheduled_at; }
				if (installation) {
					if (!values.billing_confirmed) throw new Error(__("Confirm that installation is complete and billing can start."));
					const subscription = data.subscriptions?.find(row => row.name === order.subscription);
					if (!Number.isSafeInteger(Number(subscription?.configuration_revision))) throw new Error(__("Reload the subscriber before recording installation."));
					payload.expected_configuration_revision = Number(subscription.configuration_revision);
				}
				return payload;
			} });
		},
		fiber_dialog({ data, branch, node, current, on_complete: done }) {
			let dialog;
			const parent_kind = { PON: "OLT", FDT: "PON", NAP: "FDT" };
			const update_parent = () => {
				if (!dialog) return;
				const kind = dialog.get_value("kind"), parent = parent_kind[kind];
				dialog.set_df_property("parent", "hidden", !parent); dialog.set_df_property("parent", "reqd", Boolean(parent));
				dialog.set_df_property("capacity", "reqd", kind === "NAP"); ui.label_controls(dialog);
			};
			dialog = ui.rpc_dialog({ title: node ? __("Edit fiber node") : __("Add fiber node"), operation: "save_fiber_node", current, on_complete: on_complete(done), fields: [
				{ fieldtype: "Data", fieldname: "label", label: __("Name"), default: node?.label || "", reqd: 1 },
				{ fieldtype: "Select", fieldname: "kind", label: __("Kind"), options: "OLT\nPON\nFDT\nNAP", default: node?.kind || "OLT", read_only: Boolean(node), reqd: 1, onchange: update_parent },
				{ fieldtype: "Link", fieldname: "parent", label: __("Parent node"), options: "ISP Fiber Node", get_query: () => ({ filters: { branch, kind: parent_kind[dialog?.get_value("kind")] || "OLT", enabled: 1 } }), default: node?.parent_node || "", read_only: Boolean(node) },
				{ fieldtype: "Int", fieldname: "capacity", label: __("Port capacity"), default: node?.capacity || 0 },
				...coordinate_fields(node), { fieldtype: "Check", fieldname: "enabled", label: __("Enabled"), default: node ? node.enabled : 1 },
			], payload: values => ({ request_id: ui.uuid(), branch, kind: node?.kind || values.kind, label: required(values.label, __("name")), parent: node ? optional(node.parent_node) : optional(values.parent), capacity: Number(values.capacity || 0), enabled: values.enabled ? 1 : 0, ...coordinates(values), ...(node ? { node: node.name, expected_revision: Number(node.revision) } : {}) }) });
			update_parent(); return dialog;
		},
		reserve_dialog({ data, branch, current, on_complete: done }) {
			return ui.rpc_dialog({ title: __("Reserve fiber port"), operation: "reserve_fiber", current, on_complete: on_complete(done), fields: [
				{ fieldtype: "Link", fieldname: "subscription", label: __("Subscriber"), options: "ISP Subscription", get_query: () => ({ filters: { branch, closed: 0 } }), reqd: 1 },
				{ fieldtype: "Link", fieldname: "nap", label: __("NAP"), options: "ISP Fiber Node", get_query: () => ({ filters: { branch, kind: "NAP", enabled: 1 } }), reqd: 1 },
				{ fieldtype: "Int", fieldname: "port", label: __("Port"), reqd: 1 },
				{ fieldtype: "Link", fieldname: "serial_no", label: __("Serial number"), options: "Serial No" }, ...coordinate_fields(),
			], payload: values => ({ request_id: ui.uuid(), subscription: values.subscription, nap: values.nap, port: Number(values.port), serial_no: optional(values.serial_no), ...coordinates(values) }) });
		},
		connection_dialog({ connection, state, current, on_complete: done }) {
			return ui.rpc_dialog({ title: state === "Connected" ? __("Record fiber connection") : __("Release port"), primary: state === "Connected" ? __("Record connection") : __("Release port"), operation: "transition_fiber", current, on_complete: on_complete(done), fields: [
				{ fieldtype: "Check", fieldname: "confirmed", label: state === "Connected" ? __("Record this drop as connected. This does not confirm internet access.") : __("Release this port for another subscriber"), reqd: 1 },
			], payload: values => { if (!values.confirmed) throw new Error(__("Confirm this change.")); return { request_id: ui.uuid(), connection: connection.name, expected_revision: Number(connection.revision), state }; } });
		},
		material_dialog({ order, current, on_complete: done }) {
			return ui.rpc_dialog({ title: __("Link material"), operation: "link_work_material", current, on_complete: on_complete(done), fields: [
				{ fieldtype: "HTML", options: `<p>${__("This records material references. Stock movements must be submitted in Stock Entry.")}</p>` },
				{ fieldtype: "Link", fieldname: "item", label: __("Item"), options: "Item", reqd: 1 },
				{ fieldtype: "Float", fieldname: "quantity", label: __("Quantity"), default: 1, reqd: 1 },
				{ fieldtype: "Link", fieldname: "stock_entry", label: __("Submitted stock entry"), options: "Stock Entry", get_query: () => ({ filters: { docstatus: 1, company: order.company, custom_isp_branch: order.branch } }) },
				{ fieldtype: "Link", fieldname: "serial_no", label: __("Serial number"), options: "Serial No" },
				{ fieldtype: "Link", fieldname: "asset", label: __("Submitted asset"), options: "Asset", get_query: () => ({ filters: { docstatus: 1, company: order.company, custom_isp_branch: order.branch } }) },
			], payload: values => {
				if (!values.stock_entry && !values.serial_no && !values.asset) throw new Error(__("Choose a stock entry, serial number or asset."));
				return { request_id: ui.uuid(), work_order: order.name, expected_revision: Number(order.revision), item: values.item, quantity: Number(values.quantity), stock_entry: optional(values.stock_entry), serial_no: optional(values.serial_no), asset: optional(values.asset) };
			} });
		},
		issue_dialog({ data, branch, issue, action, current, on_complete: done }) {
			const create = !issue, labels = { reply: __("Reply"), resolve: __("Resolve ticket"), reopen: __("Reopen ticket") };
			return ui.rpc_dialog({ title: create ? __("Add ticket") : labels[action], primary: create ? __("Save") : labels[action], operation: create ? "create_issue" : "update_issue", current, on_complete: on_complete(done), fields: create ? [
				{ fieldtype: "Link", fieldname: "subscription", label: __("Subscriber"), options: "ISP Subscription", get_query: () => ({ filters: { branch, closed: 0 } }), reqd: 1 },
				{ fieldtype: "Data", fieldname: "subject", label: __("Subject"), reqd: 1 }, { fieldtype: "Small Text", fieldname: "description", label: __("Description"), reqd: 1 },
			] : [{ fieldtype: "Small Text", fieldname: "message", label: __("Message"), reqd: 1 }], payload: values => create ? { request_id: ui.uuid(), subscription: values.subscription, subject: required(values.subject, __("subject")), description: required(values.description, __("description")) } : { request_id: ui.uuid(), issue: issue.name, expected_modified: issue.modified, action, message: required(values.message, __("message")) } });
		},
	};
	if (ui.operations_registered || !frappe.ui?.form?.on) return;
	ui.operations_registered = true;
	const bind = async (frm, kind) => {
		$(frm.page.wrapper).find(".isp-operation-actions").remove();
		if (frm.is_new() || !frm.doc.branch) return;
		const current = ui.form_context(frm), branch = frm.doc.branch;
		try {
			const data = await ui.call("operations_dashboard", { branch }); if (!current()) return;
			const bar = $("<div class='isp-form-actions isp-operation-actions'></div>").insertBefore(frm.layout.wrapper);
			const add = (label, fn) => $("<button type='button' class='btn btn-default btn-sm'></button>").text(label).on("click", () => { if (!current()) return; if (frm.is_dirty()) { frappe.msgprint(__("Save the changes first.")); return; } fn(); }).appendTo(bar);
			const done = () => frm.reload_doc();
			if (kind === "work") {
				const row = frm.doc;
				if (row.kind === "Installation" && !data.subscriptions.some(sub => sub.name === row.subscription)) {
					data.subscriptions.push(await ui.call("subscription_status", { subscription: row.subscription })); if (!current()) return;
				}
				if (data.permissions.operate && !["Completed", "Cancelled"].includes(row.status)) {
					if (row.status !== "In Progress") add(__("Schedule"), () => ui.operations.work_dialog({ data, branch, order: row, action: "schedule", current, on_complete: done }));
					if (["Open", "Scheduled"].includes(row.status) && row.assignee) add(__("Start work"), () => ui.operations.work_dialog({ data, branch, order: row, action: "start", current, on_complete: done }));
					if (row.status === "In Progress") add(__("Complete work"), () => ui.operations.work_dialog({ data, branch, order: row, action: "complete", current, on_complete: done }));
					add(__("Link material"), () => ui.operations.material_dialog({ order: frm.doc, current, on_complete: done }));
					add(__("Cancel work order"), () => ui.operations.work_dialog({ data, branch, order: row, action: "cancel", current, on_complete: done }));
				}
				if (row.installation_invoice && ui.can_read("Sales Invoice")) add(__("Invoice"), () => frappe.set_route("Form", "Sales Invoice", row.installation_invoice));
			} else if (kind === "node" && data.permissions.manage) add(__("Edit node"), () => ui.operations.fiber_dialog({ data, branch, node: frm.doc, current, on_complete: done }));
			else if (kind === "connection" && data.permissions.operate && frm.doc.state !== "Released") {
				if (frm.doc.state === "Reserved") add(__("Record connection"), () => ui.operations.connection_dialog({ connection: frm.doc, state: "Connected", current, on_complete: done }));
				add(__("Release port"), () => ui.operations.connection_dialog({ connection: frm.doc, state: "Released", current, on_complete: done }));
			}
		} catch (error) { if (current()) frappe.msgprint(ui.error_message(error)); }
	};
	frappe.ui.form.on("ISP Work Order", { refresh: frm => bind(frm, "work") });
	frappe.ui.form.on("ISP Fiber Node", { refresh: frm => bind(frm, "node") });
	frappe.ui.form.on("ISP Fiber Connection", { refresh: frm => bind(frm, "connection") });
	frappe.ui.form.on("Issue", { refresh: async frm => {
		$(frm.page.wrapper).find(".isp-operation-actions").remove();
		if (frm.is_new() || !frm.doc.custom_isp_branch) return;
		const current = ui.form_context(frm);
		try {
			const data = await ui.call("operations_dashboard", { branch: frm.doc.custom_isp_branch }); if (!current() || !data.permissions.operate) return;
			const bar = $("<div class='isp-form-actions isp-operation-actions'></div>").insertBefore(frm.layout.wrapper);
			for (const [action, label] of [["reply", __("Reply")], ...(["Closed", "Resolved"].includes(frm.doc.status) ? [["reopen", __("Reopen ticket")]] : [["resolve", __("Resolve ticket")]])]) {
				$("<button type='button' class='btn btn-default btn-sm'></button>").text(label).on("click", () => { if (current() && !frm.is_dirty()) ui.operations.issue_dialog({ issue: frm.doc, action, current, on_complete: () => frm.reload_doc() }); else frappe.msgprint(__("Save the changes first.")); }).appendTo(bar);
			}
		} catch (error) { if (current()) frappe.msgprint(ui.error_message(error)); }
	} });
})();
