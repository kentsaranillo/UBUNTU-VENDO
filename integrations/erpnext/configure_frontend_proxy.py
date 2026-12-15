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

'''
    return re.sub(server_block, lambda _: origin_map + "server {", content, count=1).replace(
        original_origin, "proxy_set_header Origin $socketio_origin;"
    ).replace(
        original_host, "proxy_set_header Host $http_host;"
    )


if __name__ == "__main__":
    target = Path("/templates/nginx/frappe.conf.template")
    target.write_text(configure_template(target.read_text(encoding="utf-8")), encoding="utf-8")
