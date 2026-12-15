frappe.ui.form.on("ISP Plan", {
	refresh(frm) {
		const wrapper = $(frm.page.wrapper);
		wrapper.addClass("isp-plan-page");
		wrapper.find(".prev-doc").attr("aria-label", __("Previous plan"));
		wrapper.find(".next-doc").attr("aria-label", __("Next plan"));
		wrapper.find('button[data-original-title="Edit"],button[title="Edit"]').attr("aria-label", __("Edit plan"));
		wrapper.find('[data-original-title="Print"],[title="Print"]').attr("aria-label", __("Print plan"));
		const label = () => kingslink_isp.ui.label_controls(frm);
		if (window.kingslink_isp?.ui?.label_controls) label();
		else frappe.require("isp_ui.bundle.js", label);
	},
});
