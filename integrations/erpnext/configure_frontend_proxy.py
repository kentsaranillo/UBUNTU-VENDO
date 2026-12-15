"""Configure the pinned single-site proxy without weakening socket authentication."""
from pathlib import Path


def configure_template(content):
    original_origin = "proxy_set_header Origin $proxy_x_forwarded_proto://${FRAPPE_SITE_NAME_HEADER};"
    original_host = "proxy_set_header Host $host;"
    if content.count(original_origin) != 1 or content.count(original_host) != 2:
        raise RuntimeError("Pinned frontend template changed; review its origin and tenant routing")
    return content.replace(original_origin, "proxy_set_header Origin $http_origin;").replace(
        original_host, "proxy_set_header Host $http_host;"
    )


if __name__ == "__main__":
    target = Path("/templates/nginx/frappe.conf.template")
    target.write_text(configure_template(target.read_text(encoding="utf-8")), encoding="utf-8")
