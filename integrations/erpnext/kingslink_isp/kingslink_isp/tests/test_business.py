"""Rollback-only native business flows on the marked development ERP site."""
from uuid import uuid4
from decimal import Decimal
from unittest.mock import patch
import frappe
from frappe.tests import IntegrationTestCase
from frappe.utils import getdate, now_datetime
from kingslink_isp import api, business, billing
from kingslink_isp.tests import test_flow as flow


class TestISPBusiness(IntegrationTestCase):
    setUp = flow.TestISPFlow.setUp
    onboard = flow.TestISPFlow.onboard
    install = flow.TestISPFlow.install
    receipt = flow.TestISPFlow.receipt

    def test_plan_policy_is_snapshotted_and_existing_terms_preserved(self):
        plan = frappe.get_doc("ISP Plan",self.plan)
        plan.due_days,plan.grace_days = 5,2
        plan.save()
        result,_ = self.onboard(billing_mode="Postpaid")
        sub = frappe.get_doc("ISP Subscription",result["subscription"])
        self.assertEqual((sub.due_days,sub.grace_days),(5,2))
        plan.due_days,plan.grace_days = 20,9
        plan.save()
        sub.reload()
        self.assertEqual((sub.due_days,sub.grace_days),(5,2))
        plan.due_days = 32
        with self.assertRaises(frappe.ValidationError): plan.save()

    def test_directory_payment_draft_and_filters(self):
        result, _ = self.onboard()
        installed = self.install(result)
        row = api.directory(self.branch, query=result["subscription"], status="unpaid")
        self.assertEqual(row["total"], 1)
        self.assertEqual(row["rows"][0]["invoice"], installed["invoice"])
        self.assertEqual(row["rows"][0]["outstanding_amount"], 1299)
        counts = [frappe.db.count(dt) for dt in ("Payment Entry", "GL Entry")]
        draft = api.prepare_payment(result["subscription"])
        self.assertEqual(draft["payment_entry"]["docstatus"], 0)
        self.assertEqual(counts, [frappe.db.count(dt) for dt in ("Payment Entry", "GL Entry")])
        self.assertFalse(api.subscription_status(result["subscription"])["desired_enabled"])
        pe = self.receipt(installed["invoice"], 1299)
        billing.reconcile(result["subscription"])  # Execute the mocked after-commit job.
        self.assertEqual(api.directory(self.branch, query=result["subscription"], status="unpaid")["total"], 0)
        paid = api.directory(self.branch, query=result["subscription"], status="active")["rows"][0]
        self.assertEqual(paid["billing_status"], "Paid")
        self.assertEqual(paid["outstanding_amount"], 0)
        with self.assertRaises(frappe.ValidationError): api.directory(self.branch, limit=10001)
        with self.assertRaises(frappe.ValidationError): api.directory(self.branch, offset=-1)
        with self.assertRaises(frappe.ValidationError): api.directory(self.branch, status="online")

    def test_business_scope_and_no_implicit_payroll_grant(self):
        owner_view = business.dashboard(self.branch)
        self.assertIn("Employee",owner_view["available"])
        self.assertEqual(owner_view["counts"]["Employee"],0)
        self.assertIsInstance(owner_view["purchase_invoices"],list)
        self.assertIsInstance(owner_view["payroll"],list)
        other = frappe.get_doc({"doctype":"ISP Branch", "external_key":str(uuid4()), "branch_name":"Other business branch", "company":"Kingslink", "enabled":1}).insert()
        doc = frappe.new_doc("Stock Entry")
        doc.update({"company":"Kingslink", "custom_isp_branch":other.name})
        email = "qa-business-" + uuid4().hex[:10] + "@example.com"
        user = frappe.get_doc({"doctype":"User","email":email,"first_name":"QA","send_welcome_email":0,"roles":[{"role":"ISP Finance"}]}).insert(ignore_permissions=True)
        frappe.get_doc({"doctype":"ISP Branch Access", "branch":self.branch, "user":user.name}).insert()
        frappe.set_user(user.name)
        with self.assertRaises(frappe.PermissionError): business.dashboard(other.name)
        with self.assertRaises(frappe.PermissionError): business.validate_native(doc)
        self.assertNotIn("Salary Slip", business.dashboard(self.branch)["available"])
        self.assertNotIn("Employee", business.dashboard(self.branch)["available"])
        result = business.dashboard(self.branch)
        self.assertIsNone(result["payroll"])
        frappe.set_user("Administrator")
        forged = frappe.new_doc("Employee")
        forged.update({"company":"Kingslink","custom_isp_branch":self.branch})
        old = frappe._dict(custom_isp_branch=other.name)
        with patch.object(forged,"get_doc_before_save",return_value=old):
            with self.assertRaises(frappe.ValidationError): business.validate_native(forged)

    def _supplier(self, token):
        return frappe.get_doc({"doctype":"Supplier", "supplier_name":"Fictional QA " + token,
            "supplier_group":frappe.db.get_value("Supplier Group",{"is_group":0},"name"),
            "supplier_type":"Company"}).insert()

    def test_native_purchasing_stock_and_payment(self):
        from erpnext.buying.doctype.purchase_order.purchase_order import make_purchase_receipt
        from erpnext.stock.doctype.purchase_receipt.purchase_receipt import make_purchase_invoice
        from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
        token = uuid4().hex[:8]
        company = frappe.get_doc("Company","Kingslink")
        supplier = self._supplier(token)
        warehouse = frappe.db.get_value("Warehouse",{"company":"Kingslink","is_group":0,"disabled":0},"name")
        item = frappe.get_doc({"doctype":"Item","item_code":"QA-STOCK-"+token,"item_name":"Fictional patch cord",
            "item_group":frappe.db.get_value("Item Group",{"is_group":0},"name"),"stock_uom":"Nos","is_stock_item":1}).insert()
        po = frappe.get_doc({"doctype":"Purchase Order", "company":"Kingslink", "supplier":supplier.name,
            "schedule_date":getdate(now_datetime()), "custom_isp_branch":self.branch,
            "items":[{"item_code":item.name,"qty":2,"rate":500,"warehouse":warehouse,"schedule_date":getdate(now_datetime())}]}).insert()
        po.submit()
        receipt = make_purchase_receipt(po.name)
        receipt.insert(); receipt.submit()
        self.assertEqual(receipt.custom_isp_branch,self.branch)
        invoice = make_purchase_invoice(receipt.name)
        invoice.insert(); invoice.submit()
        self.assertEqual(invoice.custom_isp_branch,self.branch)
        self.assertEqual(Decimal(str(invoice.grand_total)),Decimal("1000"))
        cash = company.default_cash_account or frappe.db.get_value("Account",{"company":"Kingslink","account_type":"Cash","is_group":0},"name")
        payment = get_payment_entry("Purchase Invoice",invoice.name,bank_account=cash)
        payment.reference_no, payment.reference_date = "QA-BUY-"+token, getdate(now_datetime())
        payment.insert(); payment.submit()
        self.assertEqual(payment.custom_isp_branch,self.branch)
        invoice.reload()
        self.assertEqual(invoice.outstanding_amount,0)
        issue = frappe.get_doc({"doctype":"Stock Entry","company":"Kingslink","stock_entry_type":"Material Issue",
            "custom_isp_branch":self.branch, "items":[{"item_code":item.name,"qty":1,"s_warehouse":warehouse,
                "expense_account":company.default_expense_account,"cost_center":company.cost_center}]}).insert()
        issue.submit()
        balance = frappe.db.sql("SELECT SUM(actual_qty) FROM `tabStock Ledger Entry` WHERE item_code=%s AND warehouse=%s AND is_cancelled=0",(item.name,warehouse))[0][0]
        self.assertEqual(balance,1)
        for voucher in (receipt.name,invoice.name,payment.name,issue.name):
            totals = frappe.db.sql("SELECT COALESCE(SUM(debit),0),COALESCE(SUM(credit),0) FROM `tabGL Entry` WHERE voucher_no=%s AND is_cancelled=0",voucher)[0]
            self.assertEqual(totals[0],totals[1])
        receipt.reload()
        receipt.custom_isp_branch = ""
        with self.assertRaises(frappe.ValidationError): business.validate_native(receipt)

    def test_native_twice_monthly_payroll_deductions_and_accounting(self):
        from hrms.payroll.doctype.salary_slip.salary_slip import get_start_end_dates
        today = getdate(now_datetime()); token = uuid4().hex[:8]
        company = frappe.get_doc("Company","Kingslink")
        cash = company.default_cash_account or frappe.db.get_value("Account",{"company":"Kingslink","account_type":"Cash","is_group":0},"name")
        parent = frappe.db.get_value("Account",{"company":"Kingslink","root_type":"Liability","is_group":1},"name")
        payable = frappe.get_doc({"doctype":"Account","account_name":"QA Payroll Payable "+token,"company":"Kingslink","parent_account":parent,"account_currency":"PHP","account_type":"Payable"}).insert().name
        expense = company.default_expense_account
        parent = frappe.db.get_value("Account",{"company":"Kingslink","root_type":"Liability","is_group":1},"name")
        deductions_account = frappe.get_doc({"doctype":"Account","account_name":"QA Payroll Deductions "+token,"company":"Kingslink","parent_account":parent,"account_currency":"PHP"}).insert().name
        components = []
        for label,abbr,kind,formula in (("Base","QB"+token,"Earning","base / 2"),("Fixed","QF"+token,"Deduction","100"),("Percent","QP"+token,"Deduction","base * 0.05 / 2")):
            component = frappe.get_doc({"doctype":"Salary Component","salary_component":"QA "+label+" "+token,
                "salary_component_abbr":abbr,"type":kind,"depends_on_payment_days":0,
                "accounts":[{"company":"Kingslink","account":expense if kind=="Earning" else deductions_account}]}).insert()
            components.append((component.name,kind,formula))
        structure = frappe.get_doc({"doctype":"Salary Structure","name":"QA-BIMONTHLY-"+token,"company":"Kingslink","currency":"PHP",
            "is_active":"Yes","payroll_frequency":"Bimonthly","payment_account":cash,"mode_of_payment":"Cash"})
        for component,kind,formula in components:
            structure.append("earnings" if kind=="Earning" else "deductions",{"salary_component":component,"amount_based_on_formula":1,"formula":formula,"depends_on_payment_days":0})
        structure.insert(); structure.submit()
        gender = frappe.db.get_value("Gender",{},"name")
        employee = frappe.get_doc({"doctype":"Employee","naming_series":"HR-EMP-","first_name":"Fictional Payroll "+token,
            "gender":gender,"date_of_birth":"1990-01-01","date_of_joining":today.replace(day=1),
            "status":"Active","company":"Kingslink","custom_isp_branch":self.branch}).insert()
        calendar = frappe.get_doc({"doctype":"Holiday List","holiday_list_name":"QA calendar "+token,
            "from_date":today.replace(month=1,day=1),"to_date":today.replace(month=12,day=31)}).insert()
        calendar_assignment = frappe.get_doc({"doctype":"Holiday List Assignment","naming_series":"HR-HLA-.YYYY.-",
            "applicable_for":"Employee","assigned_to":employee.name,"holiday_list":calendar.name,"from_date":today.replace(day=1)}).insert()
        calendar_assignment.submit()
        assignment = frappe.get_doc({"doctype":"Salary Structure Assignment","employee":employee.name,"company":"Kingslink",
            "salary_structure":structure.name,"from_date":today.replace(day=1),"base":20000,"currency":"PHP","payroll_payable_account":payable}).insert()
        assignment.submit()
        untagged = frappe.new_doc("Payroll Entry")
        untagged.company = "Kingslink"
        untagged.append("employees",{"employee":employee.name})
        with self.assertRaises(frappe.PermissionError): untagged._isp_check_employees()
        business.validate_native(untagged)
        self.assertEqual(untagged.custom_isp_branch,self.branch)
        for day in (1,16):
            dates = get_start_end_dates("Bimonthly",today.replace(day=day),"Kingslink")
            entry = frappe.get_doc({"doctype":"Payroll Entry","company":"Kingslink","currency":"PHP","exchange_rate":1,
                "posting_date":today,"payroll_frequency":"Bimonthly","start_date":dates.start_date,"end_date":dates.end_date,
                "payroll_payable_account":payable,"payment_account":cash,"cost_center":company.cost_center,
                "custom_isp_branch":self.branch,"employees":[{"employee":employee.name}]}).insert()
            with patch.object(frappe.db,"commit"):
                forged = frappe.get_doc(entry.as_dict())
                forged.custom_isp_branch = ""
                for action in (forged.fill_employee_details,forged.create_salary_slips,forged.submit_salary_slips,forged.make_bank_entry):
                    with self.assertRaises(frappe.PermissionError): action()
                forged.set("__islocal",1)
                with self.assertRaises(frappe.PermissionError): forged._isp_saved_scope()
                entry.submit(); entry.create_salary_slips(); entry.submit_salary_slips()
            slip = frappe.get_doc("Salary Slip",{"payroll_entry":entry.name,"employee":employee.name})
            self.assertEqual(slip.docstatus,1)
            self.assertEqual(slip.custom_isp_branch,self.branch)
            self.assertEqual(slip.gross_pay,10000)
            self.assertEqual(slip.total_deduction,600)
            self.assertEqual(slip.net_pay,9400)
            self.assertTrue(slip.journal_entry)
            accrual = frappe.get_doc("Journal Entry",slip.journal_entry)
            self.assertEqual(accrual.docstatus,1)
            self.assertEqual(sum(Decimal(str(r.credit_in_account_currency or 0)) for r in accrual.accounts if r.account == payable),Decimal("9400"))
            self.assertEqual(sum(Decimal(str(r.credit_in_account_currency or 0)) for r in accrual.accounts if r.account == deductions_account),Decimal("600"))
            payment = entry.make_bank_entry()
            self.assertTrue(payment)
            payment.cheque_no,payment.cheque_date = "QA-PAY-"+token+"-"+str(day),today
            payment.save(); payment.submit()
            self.assertEqual(payment.docstatus,1)
            for journal in (accrual,payment):
                self.assertEqual(sum(Decimal(str(r.debit_in_account_currency or 0)) for r in journal.accounts),sum(Decimal(str(r.credit_in_account_currency or 0)) for r in journal.accounts))
            printed = frappe.get_print("Salary Slip",slip.name)
            self.assertIn(employee.employee_name,printed)
            self.assertIn("9,400",printed)
