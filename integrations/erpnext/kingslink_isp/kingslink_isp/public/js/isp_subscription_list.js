frappe.listview_settings["ISP Subscription"] = {
	onload(listview) {
		$(listview.page.wrapper).addClass("isp-subscription-page");
		if (frappe.boot.read_only || !["System Manager", "ISP Owner", "ISP Operator"].some(role => (frappe.user_roles || []).includes(role))) return;
		// Onboarding owns the atomic Customer + Subscription insert; native New is disabled.
		listview.page.add_inner_button(__("Add subscriber"), () => {
			const branch = listview.filter_area?.get().find(filter => filter[0] === "ISP Subscription" && filter[1] === "branch" && filter[2] === "=" && typeof filter[3] === "string")?.[3];
			frappe.set_route("isp-dashboard", "new", ...(branch ? [branch] : []));
		});
	},
};
