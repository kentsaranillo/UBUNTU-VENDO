app_name = "kingslink_isp"
app_title = "Kingslink ISP"
app_publisher = "Kingslink"
app_description = "ISP subscriptions with native ERPNext accounting"
app_email = "support@example.invalid"
app_license = "MIT"
required_apps = ["erpnext", "hrms"]
app_include_css = ["isp_desk.bundle.css"]
app_include_js = ["isp_ui.bundle.js"]
doctype_js = {"ISP Subscription": "public/js/isp_subscription.js", "ISP Plan": "public/js/isp_plan.js"}
doctype_list_js = {"ISP Subscription": "public/js/isp_subscription_list.js"}
add_to_apps_screen = [{"name": "kingslink_isp", "logo": "/assets/kingslink_isp/images/isp.svg", "title": "ISP", "route": "/app/isp-dashboard", "has_permission": "kingslink_isp.permissions.app_visible"}]
after_install = "kingslink_isp.install.after_install"
before_install = "kingslink_isp.install.ensure_roles"
after_migrate = "kingslink_isp.install.after_install"
scheduler_events = {"cron": {"*/5 * * * *": ["kingslink_isp.billing.tick", "kingslink_isp.bridge.dispatch"]}}
doc_events = {
    "Sales Invoice": {"validate": "kingslink_isp.billing.validate_native", "on_submit": "kingslink_isp.billing.financial_event", "on_cancel": "kingslink_isp.billing.financial_event"},
    "Payment Entry": {"validate": "kingslink_isp.billing.validate_native", "on_submit": "kingslink_isp.billing.financial_event", "on_cancel": "kingslink_isp.billing.financial_event"},
    "Customer": {"validate": "kingslink_isp.billing.validate_native"},
}
permission_query_conditions = {
    "ISP Branch": "kingslink_isp.permissions.branch_query", "ISP Gateway": "kingslink_isp.permissions.gateway_query",
    "ISP Subscription": "kingslink_isp.permissions.subscription_query", "ISP Billing Period": "kingslink_isp.permissions.period_query",
    "ISP Outbox": "kingslink_isp.permissions.outbox_query", "Customer": "kingslink_isp.permissions.customer_query",
    "Sales Invoice": "kingslink_isp.permissions.invoice_query", "Payment Entry": "kingslink_isp.permissions.payment_query",
}
has_permission = {name: "kingslink_isp.permissions.document_permission" for name in ("ISP Branch", "ISP Gateway", "ISP Subscription", "ISP Billing Period", "ISP Outbox")}
has_permission.update({name: "kingslink_isp.permissions.native_permission" for name in ("Customer", "Sales Invoice", "Payment Entry")})
