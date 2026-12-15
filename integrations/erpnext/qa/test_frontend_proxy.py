"""Proxy configuration security and pinned-template drift regressions; no services."""
from pathlib import Path
import re
import runpy
import unittest

helpers = runpy.run_path(str(Path(__file__).resolve().parents[1] / "configure_frontend_proxy.py"))
configure = helpers["configure_template"]
configure_security = helpers["configure_security_headers"]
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

    def test_payment_referrer_map_is_scoped_and_preserves_native_policy_elsewhere(self):
        fixed = configure(PINNED)
        self.assertEqual(fixed.count("map $uri $kingslink_payment_referrer_policy"), 1)
        self.assertIn('default "same-origin, strict-origin-when-cross-origin";', fixed)
        self.assertIn('~^/isp[-_]pay(?:\\.html)?/?$ "no-referrer";', fixed)
        self.assertIn('~^/api/(v[12]/)?method/kingslink_isp\\.customer_payments\\. "no-referrer";', fixed)
        patterns = [re.compile(pattern) for pattern in re.findall(r'(?m)^\s*~(\S+) "no-referrer";', fixed)]
        self.assertEqual(len(patterns), 2)
        for uri in ("/isp-pay", "/isp_pay/", "/isp-pay.html", "/isp_pay.html/",
                    "/api/method/kingslink_isp.customer_payments.issue_link",
                    "/api/v1/method/kingslink_isp.customer_payments.link_status",
                    "/api/v2/method/kingslink_isp.customer_payments.create_link_checkout"):
            with self.subTest(uri=uri): self.assertTrue(any(pattern.search(uri) for pattern in patterns))
        for uri in ("/desk", "/login", "/isp-payment", "/nested/isp-pay", "/isp-pay.htm",
                    "/api/method/kingslink_isp.customer_payments_extra.link_status",
                    "/api/v2/method/other_app.issue_link", "/api/resource/Customer"):
            with self.subTest(uri=uri): self.assertFalse(any(pattern.search(uri) for pattern in patterns))
        native = 'add_header X-Frame-Options "SAMEORIGIN" always;\nadd_header Referrer-Policy "same-origin, strict-origin-when-cross-origin" always;\n'
        mapped = configure_security(native)
        self.assertIn('add_header Referrer-Policy $kingslink_payment_referrer_policy always;', mapped)
        self.assertIn('add_header X-Frame-Options "SAMEORIGIN" always;', mapped)

    def test_missing_duplicate_or_already_mapped_security_policy_refuses_build(self):
        pinned = 'add_header Referrer-Policy "same-origin, strict-origin-when-cross-origin" always;'
        for value in ("", pinned + "\n" + pinned, configure_security(pinned), pinned.replace("same-origin", "no-referrer")):
            with self.subTest(value=value), self.assertRaisesRegex(RuntimeError, "Pinned frontend referrer policy changed"):
                configure_security(value)


if __name__ == "__main__":
    unittest.main()
