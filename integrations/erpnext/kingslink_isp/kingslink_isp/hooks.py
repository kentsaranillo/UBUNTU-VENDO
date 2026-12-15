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
doctype_js.update({name: "public/js/isp_payments.js" for name in ("ISP Checkout", "ISP Payment Route")})
doctype_js.update({name: "public/js/isp_payments.js" for name in ("Sales Invoice", "ISP Payment Link")})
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

# Scoped operational/native support registration.
doctype_js.update({name: "public/js/isp_operations.js" for name in ("ISP Work Order", "ISP Fiber Node", "ISP Fiber Connection")})
doctype_js.update({name: "public/js/isp_network.js" for name in ("ISP ONU", "ISP OLT", "ISP Network Action")})
doc_events["Issue"] = {"validate": "kingslink_isp.operations.validate_native_issue"}
permission_query_conditions.update({
    "ISP Work Order": "kingslink_isp.operations.work_query",
    "ISP Fiber Node": "kingslink_isp.operations.node_query",
    "ISP Fiber Connection": "kingslink_isp.operations.connection_query",
    "ISP Operation Request": "kingslink_isp.operations.request_query",
    "Issue": "kingslink_isp.permissions.issue_query",
})
has_permission.update({name: "kingslink_isp.operations.document_permission" for name in ("ISP Work Order", "ISP Fiber Node", "ISP Fiber Connection", "ISP Operation Request")})
has_permission["Issue"] = "kingslink_isp.business.native_permission"

# Network adapters are inert until explicitly configured; GET never probes.
permission_query_conditions.update({
    "ISP Network Adapter": "kingslink_isp.network_management.adapter_query",
    "ISP Network Profile": "kingslink_isp.network_management.profile_query",
    "ISP OLT": "kingslink_isp.network_management.olt_query",
    "ISP ONU": "kingslink_isp.network_management.onu_query",
    "ISP Network Action": "kingslink_isp.network_management.action_query",
})
has_permission.update({name: "kingslink_isp.network_management.document_permission" for name in ("ISP Network Adapter", "ISP Network Profile", "ISP OLT", "ISP ONU", "ISP Network Action")})
scheduler_events["cron"]["*/5 * * * *"].append("kingslink_isp.network_management.tick")

# Native purchasing, inventory and HR remain authoritative; ISP adds branch scope.
_business_queries = {
    "Purchase Order": "purchase_order_query", "Purchase Receipt": "purchase_receipt_query",
    "Purchase Invoice": "purchase_invoice_query", "Stock Entry": "stock_entry_query",
    "Asset": "asset_query", "Employee": "employee_query", "Payroll Entry": "payroll_entry_query",
    "Salary Slip": "salary_slip_query", "Expense Claim": "expense_claim_query",
}
for _doctype, _query in _business_queries.items():
    doc_events.setdefault(_doctype, {})["validate"] = "kingslink_isp.business.validate_native"
    permission_query_conditions[_doctype] = "kingslink_isp.business." + _query
    has_permission[_doctype] = "kingslink_isp.business.native_permission"

# Hosted checkout financial evidence is separate from browser-return pages.
permission_query_conditions.update({
    "ISP Payment Route": "kingslink_isp.payments.route_query",
    "ISP Checkout": "kingslink_isp.payments.checkout_query",
    "ISP Payment Event": "kingslink_isp.payments.event_query",
})
has_permission.update({name: "kingslink_isp.payments.document_permission" for name in ("ISP Payment Route", "ISP Checkout", "ISP Payment Event")})
extend_doctype_class = {"Payroll Entry": ["kingslink_isp.business.ScopedPayrollEntry"]}

scheduler_events["cron"]["*/5 * * * *"].append("kingslink_isp.payments.tick")

permission_query_conditions["ISP Payment Link"] = "kingslink_isp.customer_payments.link_query"
has_permission["ISP Payment Link"] = "kingslink_isp.customer_payments.document_permission"

website_route_rules = [{"from_route": "/isp-pay", "to_route": "isp_pay"}]
