"""Rollback-only native editable print metadata and Jinja rendering."""
from uuid import uuid4
from unittest.mock import patch
import frappe
from frappe.tests import IntegrationTestCase
from kingslink_isp import print_formats


class TestKingslinkPayslip(IntegrationTestCase):
    def setUp(self):
        if not frappe.conf.get("kingslink_isp_test_site"):
            self.skipTest("Marked disposable development site required")
        frappe.set_user("Administrator")
        self.invoice_default=frappe.get_meta("Sales Invoice").default_print_format

    def tearDown(self):
        frappe.clear_cache(doctype="Salary Slip")
        frappe.clear_cache(doctype="Print Format")
        super().tearDown()

    def default(self,value):
        from frappe.custom.doctype.property_setter.property_setter import make_property_setter
        make_property_setter("Salary Slip",None,"default_print_format",value,"Data",for_doctype=True)
        frappe.clear_cache(doctype="Salary Slip")

    def test_editable_format_is_idempotent_and_uses_native_default_property_setter(self):
        name="QA Kingslink Payslip "+uuid4().hex[:8]
        self.default("Standard")
        with patch.object(print_formats,"PAYSLIP_FORMAT",name):
            first=print_formats.install_payslip();second=print_formats.install_payslip()
        self.assertTrue(first["created"]);self.assertTrue(first["default_set"])
        self.assertFalse(second["created"]);self.assertFalse(second["default_set"])
        record=frappe.get_doc("Print Format",name)
        self.assertEqual((record.doc_type,record.standard,record.font),("Salary Slip","No","Default"))
        self.assertTrue(record.custom_format)
        setter=frappe.db.get_value("Property Setter",{"doc_type":"Salary Slip","doctype_or_field":"DocType","property":"default_print_format"},"value")
        self.assertEqual(setter,name)
        self.assertEqual(frappe.get_meta("Sales Invoice").default_print_format,self.invoice_default)

    def test_operator_edits_and_custom_default_are_preserved(self):
        name="QA Payslip Edit "+uuid4().hex[:8];operator="QA Operator Payslip "+uuid4().hex[:8]
        frappe.get_doc({"doctype":"Print Format","name":operator,"doc_type":"Salary Slip","standard":"No","custom_format":1,"print_format_type":"Jinja","html":"<p>Operator default</p>","font":"Default"}).insert(ignore_permissions=True)
        self.default(operator)
        with patch.object(print_formats,"PAYSLIP_FORMAT",name):
            result=print_formats.install_payslip()
            self.assertTrue(result["created"]);self.assertFalse(result["default_set"])
            record=frappe.get_doc("Print Format",name);record.html="<p>Operator edited this format</p>";record.css="p { color: navy; }";record.save(ignore_permissions=True)
            print_formats.install_payslip()
        saved=frappe.get_doc("Print Format",name)
        self.assertEqual(saved.html,"<p>Operator edited this format</p>");self.assertEqual(saved.css,"p { color: navy; }")
        self.assertEqual(frappe.get_meta("Salary Slip").default_print_format,operator)
        self.assertEqual(frappe.get_meta("Sales Invoice").default_print_format,self.invoice_default)

    def test_native_render_preserves_all_component_rows_totals_and_escapes_names(self):
        doc=frappe.get_doc({"doctype":"Salary Slip","name":"QA-PAYSLIP-PRINT","employee":"QA-EMP-PRINT",
            "employee_name":"<script>alert(1)</script> & Staff","company":"Kingslink <Branch>","currency":"PHP",
            "start_date":"2026-12-01","end_date":"2026-12-15","posting_date":"2026-12-15","payroll_frequency":"Bimonthly",
            "docstatus":1,"gross_pay":10123.45,"total_deduction":723.45,"net_pay":9400,"payment_days":15,"total_working_days":15,
            "payroll_entry":"QA-PAYROLL-PRINT","journal_entry":"ACCRUAL-MUST-NOT-BE-PAYMENT",
            "earnings":[{"salary_component":"Original earning 1","amount":10000},{"salary_component":"Original earning 2 <extra>","amount":123.45},{"salary_component":"Original zero earning","amount":0}],
            "deductions":[{"salary_component":"Original fixed deduction","amount":100},{"salary_component":"Original percent deduction","amount":500},{"salary_component":"Original loan deduction","amount":123.45}],
            "employer_contributions":[{"salary_component":"Original employer contribution","amount":50},{"salary_component":"Original zero employer contribution","amount":0}]})
        html=frappe.render_template(print_formats.payslip_template(),{"doc":doc})
        for value in ("Original earning 1","Original earning 2 &lt;extra&gt;","Original zero earning","Original fixed deduction","Original percent deduction","Original loan deduction","Original employer contribution","Original zero employer contribution","10,123.45","723.45","9,400.00","Submitted","QA-PAYROLL-PRINT"):
            self.assertIn(value,html)
        self.assertNotIn("<script>",html);self.assertIn("&lt;script&gt;alert(1)&lt;/script&gt; &amp; Staff",html)
        self.assertIn("Kingslink &lt;Branch&gt;",html)
        self.assertNotIn("ACCRUAL-MUST-NOT-BE-PAYMENT",html)
        self.assertNotIn("googleapis",html);self.assertNotIn("fonts.google",html)

    def test_print_template_does_not_disclose_bank_details_or_claim_accrual_paid(self):
        doc=frappe.get_doc({"doctype":"Salary Slip","name":"QA-PAYSLIP-PRIVATE","employee":"QA-EMP-PRIVATE","employee_name":"QA Staff","company":"Kingslink","currency":"PHP","posting_date":"2026-12-15","start_date":"2026-12-01","end_date":"2026-12-15","payroll_frequency":"Bimonthly","docstatus":1,"gross_pay":10000,"total_deduction":600,"net_pay":9400,"bank_account_no":"FULL-BANK-ACCOUNT-MUST-NOT-PRINT","journal_entry":"ACCRUAL-ONLY-MUST-NOT-PRINT","earnings":[],"deductions":[]})
        html=frappe.render_template(print_formats.payslip_template(),{"doc":doc})
        self.assertNotIn("FULL-BANK-ACCOUNT-MUST-NOT-PRINT",html);self.assertNotIn("ACCRUAL-ONLY-MUST-NOT-PRINT",html)
        self.assertIn("Submitted",html);self.assertNotIn(">Paid<",html)
