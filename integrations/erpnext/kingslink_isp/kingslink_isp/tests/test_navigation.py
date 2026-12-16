"""Rollback-only native sidebar upgrades and customization preservation."""
from unittest.mock import patch
from uuid import uuid4
import frappe
from frappe.tests import IntegrationTestCase
from kingslink_isp import navigation


class TestISPSidebar(IntegrationTestCase):
    def setUp(self):
        if not frappe.conf.get("kingslink_isp_test_site"):
            self.skipTest("Marked development site required")
        frappe.set_user("Administrator")
        migration = patch.dict(frappe.flags, {"in_migrate": True})
        migration.start(); self.addCleanup(migration.stop)
        self.title = "QA ISP Sidebar " + uuid4().hex[:10]
        self.patched = patch.object(navigation, "SIDEBAR", self.title)
        self.patched.start(); self.addCleanup(self.patched.stop)

    def tearDown(self):
        frappe.clear_cache()
        super().tearDown()

    def assert_grouped(self, doc):
        sections = [row for row in doc.items if row.item_type == "Section" and row.key.startswith("isp-records-")]
        self.assertEqual([row.label for row in sections], [row[0] for row in navigation.GROUPS])
        current, grouped = None, {}
        for row in doc.items:
            if row.item_type == "Section": current = row.label; grouped[current] = []
            elif row.child and current: grouped[current].append(row)
        for label, route, _ in navigation.GROUPS:
            self.assertEqual(grouped[label][0].item_type, "Page")
            self.assertEqual(grouped[label][0].route or "", route)
        self.assertTrue(all(row.child for row in doc.items if row.item_type == "Page"))
        self.assertEqual([row.idx for row in doc.items], list(range(1, len(doc.items)+1)))

    def test_install_and_replay_preserve_native_keys_and_do_not_add_permissions(self):
        before = frappe.db.count("Custom DocPerm")
        self.assertTrue(navigation.install_sidebar())
        doc = frappe.get_doc("Sidebar", self.title)
        self.assert_grouped(doc)
        from frappe.desk.doctype.sidebar.sidebar import item_key
        keys = [item_key(row) for row in doc.items]
        self.assertEqual(len(keys), len(set(keys)))
        modified, names = doc.modified, [row.name for row in doc.items]
        self.assertFalse(navigation.install_sidebar())
        again = frappe.get_doc("Sidebar", self.title)
        self.assertEqual(again.modified, modified)
        self.assertEqual([row.name for row in again.items], names)
        self.assertEqual(frappe.db.count("Custom DocPerm"), before)

    def test_original_five_links_upgrade_in_place_and_custom_record_preferences_survive(self):
        doc = frappe.get_doc(dict(doctype="Sidebar", title=self.title, module="Kingslink ISP", app="kingslink_isp"))
        doc.append("items", dict(label="ISP", item_type="Page", link_doctype="Page", link_to="isp-dashboard"))
        for name in ("ISP Subscription", "ISP Plan", "ISP Branch", "ISP Gateway"):
            doc.append("items", dict(label=name, item_type="DocType", link_doctype="DocType", link_to=name))
        doc.items[2].label = "Our plans"; doc.items[2].icon = "star"
        doc.append("items", dict(label="Operator guide", item_type="URL", url="https://example.invalid/guide", open_in_new_tab=1))
        doc.append("items", dict(label="Submitted invoices", item_type="DocType", link_doctype="DocType", link_to="Sales Invoice", filters='{"docstatus":1}'))
        doc.insert(ignore_permissions=True)
        old_names = {row.link_to: row.name for row in doc.items if row.link_to and not row.filters}
        self.assertTrue(navigation.install_sidebar())
        saved = frappe.get_doc("Sidebar", self.title)
        self.assert_grouped(saved)
        for target, name in old_names.items():
            self.assertEqual(next(row.name for row in saved.items if row.link_to == target), name)
        plans = next(row for row in saved.items if row.link_to == "ISP Plan")
        self.assertEqual((plans.label, plans.icon), ("Our plans", "star"))
        self.assertEqual(next(row.label for row in saved.items if row.link_to == "ISP Subscription"), "Service accounts")
        self.assertEqual(sum(row.url == "https://example.invalid/guide" for row in saved.items), 1)
        invoices = [row for row in saved.items if row.link_to == "Sales Invoice"]
        self.assertEqual(len(invoices), 2)
        self.assertEqual(next(row.label for row in invoices if row.filters), "Submitted invoices")
        self.assertFalse(navigation.install_sidebar())

    def test_native_records_needed_to_keep_isp_shell_on_forms_are_registered(self):
        navigation.install_sidebar()
        doc = frappe.get_doc("Sidebar", self.title)
        targets = {row.link_to for row in doc.items if row.item_type == "DocType"}
        for target in ("Sales Invoice", "Payment Entry", "ISP OLT", "ISP ONU", "ISP Work Order", "ISP Fiber Node", "Stock Entry", "Employee", "Payroll Entry", "Salary Slip", "Company"):
            self.assertIn(target, targets)
        self.assertTrue(all(not row.open_in_new_tab for row in doc.items if row.item_type in ("Page", "DocType")))

    def test_duplicate_primary_and_record_groups_merge_without_losing_rows_or_identities(self):
        doc = frappe.get_doc(dict(doctype="Sidebar", title=self.title, module="Kingslink ISP", app="kingslink_isp"))
        for label, route, icon in navigation.GROUPS:
            doc.append("items", dict(label=label, item_type="Page", link_doctype="Page", link_to="isp-dashboard", route=route))
        for index, (label, icon, links) in enumerate(navigation.RECORDS):
            doc.append("items", dict(label=label, item_type="Section", key="isp-records-"+str(index)))
            for title, target in links:
                if frappe.db.exists("DocType", target):
                    doc.append("items", dict(label=title, item_type="DocType", link_doctype="DocType", link_to=target, child=1))
        doc.insert(ignore_permissions=True)
        from frappe.desk.doctype.sidebar.sidebar import item_key
        original = {item_key(row): row.name for row in doc.items}
        self.assertTrue(navigation.install_sidebar())
        saved = frappe.get_doc("Sidebar", self.title)
        self.assert_grouped(saved)
        self.assertEqual({item_key(row): row.name for row in saved.items}, original)
        self.assertEqual([row.label for row in saved.items if not row.child], [row[0] for row in navigation.GROUPS])
        self.assertFalse(navigation.install_sidebar())

    def test_foreign_sidebar_with_same_title_is_not_adopted(self):
        doc = frappe.get_doc(dict(doctype="Sidebar", title=self.title, module="Accounts", app="erpnext"))
        doc.append("items", dict(label="Invoices", item_type="DocType", link_doctype="DocType", link_to="Sales Invoice"))
        doc.insert(ignore_permissions=True)
        modified = doc.modified
        self.assertFalse(navigation.install_sidebar())
        saved = frappe.get_doc("Sidebar", self.title)
        self.assertEqual((saved.app, frappe.utils.get_datetime(saved.modified), len(saved.items)),
                         ("erpnext", frappe.utils.get_datetime(modified), 1))
