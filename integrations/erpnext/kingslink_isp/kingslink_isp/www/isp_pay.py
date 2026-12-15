"""Static capability shell: no token, invoice lookup, provider or financial GET."""
import frappe
from frappe.sessions import get_csrf_token
from kingslink_isp.customer_payments import secure_headers

no_cache = 1
sitemap = 0


def get_context(context):
    secure_headers()
    frappe.local.response_headers.update({
        "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    })
    context.no_cache = 1
    context.no_header = True
    context.no_breadcrumbs = True
    context.csrf_token = get_csrf_token()
    return context
