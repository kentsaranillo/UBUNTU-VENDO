"""Proxy configuration security and pinned-template drift regressions; no services."""
from pathlib import Path
import runpy
import unittest

configure = runpy.run_path(str(Path(__file__).resolve().parents[1] / "configure_frontend_proxy.py"))["configure_template"]
PINNED = """server {
location /socket.io {
proxy_set_header X-Frappe-Site-Name ${FRAPPE_SITE_NAME_HEADER};
proxy_set_header Origin $proxy_x_forwarded_proto://${FRAPPE_SITE_NAME_HEADER};
proxy_set_header Host $host;
}
location @webserver {
proxy_set_header X-Frappe-Site-Name ${FRAPPE_SITE_NAME_HEADER};
proxy_set_header Host $host;
}
}
"""


class FrontendProxy(unittest.TestCase):
    def test_preserves_browser_origin_and_host_port_with_fixed_tenant_header(self):
        fixed = configure(PINNED)
        self.assertIn("proxy_set_header Origin $socketio_origin;", fixed)
        self.assertIn('default $http_origin;', fixed)
        self.assertIn('"" "$proxy_x_forwarded_proto://$http_host";', fixed)
        self.assertEqual(fixed.count("proxy_set_header Host $http_host;"), 2)
        self.assertEqual(fixed.count("X-Frappe-Site-Name ${FRAPPE_SITE_NAME_HEADER};"), 2)
        self.assertNotIn("Origin $proxy_x_forwarded_proto", fixed)
        self.assertEqual(fixed.count("map $http_origin $socketio_origin"), 1)

    def test_refuses_missing_or_ambiguous_upstream_rules(self):
        for changed in (PINNED.replace("Origin ", "Unknown "), PINNED + PINNED,
                        PINNED.replace("proxy_set_header Host $host;", "", 1)):
            with self.assertRaisesRegex(RuntimeError, "Pinned frontend template changed"):
                configure(changed)

    def test_reapplying_or_changed_vendor_template_requires_review(self):
        with self.assertRaises(RuntimeError):
            configure(configure(PINNED))


if __name__ == "__main__":
    unittest.main()
