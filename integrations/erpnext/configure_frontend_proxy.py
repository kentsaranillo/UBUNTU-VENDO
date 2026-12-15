"""Configure the pinned single-site proxy without weakening socket authentication."""
from pathlib import Path
import re


def configure_template(content):
    original_origin = "proxy_set_header Origin $proxy_x_forwarded_proto://${FRAPPE_SITE_NAME_HEADER};"
    original_host = "proxy_set_header Host $host;"
    server_block = r"(?m)^server \{"
    if content.count(original_origin) != 1 or content.count(original_host) != 2 or len(re.findall(server_block, content)) != 1:
        raise RuntimeError("Pinned frontend template changed; review its origin and tenant routing")
    # Same-origin polling GETs omit Origin; cross-origin/browser WebSocket
    # requests provide it and must retain that value for native validation.
    origin_map = '''map $http_origin $socketio_origin {
    default $http_origin;
    "" "$proxy_x_forwarded_proto://$http_host";
}

# Keep the pinned native policy elsewhere, including the staff Desk. Nginx
# appends its security snippet after upstream headers, so payment routes need
# the same no-referrer policy at both layers.
map $uri $kingslink_payment_referrer_policy {
    default "same-origin, strict-origin-when-cross-origin";
    ~^/isp[-_]pay(?:\\.html)?/?$ "no-referrer";
    ~^/api/(v[12]/)?method/kingslink_isp\\.customer_payments\\. "no-referrer";
}

'''
    return re.sub(server_block, lambda _: origin_map + "server {", content, count=1).replace(
        original_origin, "proxy_set_header Origin $socketio_origin;"
    ).replace(
        original_host, "proxy_set_header Host $http_host;"
    )


def configure_security_headers(content):
    pinned = 'add_header Referrer-Policy "same-origin, strict-origin-when-cross-origin" always;'
    if content.count(pinned) != 1:
        raise RuntimeError("Pinned frontend referrer policy changed; review its payment isolation")
    return content.replace(pinned, 'add_header Referrer-Policy $kingslink_payment_referrer_policy always;')


if __name__ == "__main__":
    target = Path("/templates/nginx/frappe.conf.template")
    security = Path("/etc/nginx/snippets/security_headers.conf")
    # Validate both pinned inputs before changing either file.
    template_content = configure_template(target.read_text(encoding="utf-8"))
    security_content = configure_security_headers(security.read_text(encoding="utf-8"))
    target.write_text(template_content, encoding="utf-8")
    security.write_text(security_content, encoding="utf-8")
