"""Persistent fictional fixtures. Only the explicitly marked local preview site."""
import json
import os
import sys
from uuid import uuid4
from decimal import Decimal
from datetime import timedelta
from unittest.mock import patch

os.chdir('/home/frappe/frappe-bench/sites')
import frappe
frappe.init(site='kingslink.localhost', sites_path='/home/frappe/frappe-bench/sites')
frappe.connect()
frappe.set_user('Administrator')

def guard():
    if not frappe.conf.get('kingslink_isp_test_site') or not frappe.conf.get('kingslink_isp_preview') or not os.path.exists('/.dockerenv'):
        raise RuntimeError('Preview marker required')
    if not frappe.db.exists('Company', 'Kingslink'):
        raise RuntimeError('Fictional company required')

def seed(params):
    initial = frappe.get_single('ISP Settings')
    if initial.company and initial.company != 'Kingslink':
        raise RuntimeError('Fictional fixture cannot change an existing company')
    if not initial.company:
        initial.company = 'Kingslink'
        initial.save(ignore_permissions=True)
    branch = frappe.db.get_value('ISP Branch', {'external_key': params['branch_id']}, 'name')
    branch = frappe.get_doc('ISP Branch', branch) if branch else frappe.new_doc('ISP Branch')
    branch.update({'external_key': params['branch_id'], 'branch_name': 'Development branch', 'company': 'Kingslink', 'enabled': 1,
                   'bridge_url': params['bridge_url'], 'bridge_key_id': params['key_id'],
                   'bridge_secret': params['secret'], 'bridge_ca_path': '/bridge-trust/ca.crt'})
    branch.save(ignore_permissions=True)
    gateway = frappe.db.get_value('ISP Gateway', {'external_key': params['gateway_id']}, 'name')
    gateway = frappe.get_doc('ISP Gateway', gateway) if gateway else frappe.new_doc('ISP Gateway')
    gateway.update({'external_key': params['gateway_id'], 'gateway_name': 'Development gateway (simulated test0)', 'branch': branch.name, 'enabled': 1})
    gateway.save(ignore_permissions=True)
    item_name = 'DEVELOPMENT-ISP-SERVICE'
    if not frappe.db.exists('Item', item_name):
        frappe.get_doc({'doctype': 'Item', 'item_code': item_name, 'item_name': 'Fictional development connectivity',
                        'item_group': frappe.db.get_value('Item Group', {'is_group': 0}, 'name'), 'stock_uom': 'Nos', 'is_stock_item': 0}).insert(ignore_permissions=True)
    plans = {}
    for kind in ('pppoe', 'ipoe'):
        label = 'Development 100 Mbps ' + kind.upper()
        name = frappe.db.get_value('ISP Plan', {'plan_name': label, 'company': 'Kingslink'}, 'name')
        plan = frappe.get_doc('ISP Plan', name) if name else frappe.new_doc('ISP Plan')
        plan.update({'plan_name': label, 'company': 'Kingslink', 'item': item_name, 'access_kind': kind,
                     'monthly_centavos': 129900, 'download_kbps': 100000, 'upload_kbps': 20000, 'enabled': 1})
        plan.save(ignore_permissions=True)
        plans[kind] = plan.name
    settings = frappe.get_single('ISP Settings')
    settings.update({'company': 'Kingslink', 'enabled': 1, 'bridge_branch': branch.name,
                     'bridge_url': params['bridge_url'], 'bridge_key_id': params['key_id'],
                     'bridge_secret': params['secret'], 'bridge_ca_path': '/bridge-trust/ca.crt'})
    settings.save(ignore_permissions=True)
    frappe.db.commit()
    from kingslink_isp import bridge
    catalog = bridge.request(branch.name, 'catalog.read', {'branch_id': params['branch_id']})
    assert catalog['branch']['id'] == params['branch_id']
    assert any(row['id'] == params['gateway_id'] for row in catalog['gateways'])
    return {'stage': 'seed', 'branch': branch.name, 'gateway': gateway.name, 'plans': plans, 'catalog_tls_verified': True}

def check(condition, code):
    if not condition: raise AssertionError(code)

def load_sub(params, kind):
    return frappe.get_doc('ISP Subscription', params['subscriptions'][kind])

def receipt(invoice_name, reference, fraction=1):
    from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry
    from frappe.utils import getdate, now_datetime
    prior=frappe.db.get_value('Payment Entry',{'reference_no':reference},'name')
    if prior:return prior
    invoice=frappe.get_doc('Sales Invoice', invoice_name)
    amount=Decimal(str(invoice.outstanding_amount))*Decimal(str(fraction))
    check(amount>0,'RECEIPT_REQUIRES_BALANCE')
    cash=frappe.db.get_value('Company','Kingslink','default_cash_account') or frappe.db.get_value('Account',{'company':'Kingslink','account_type':'Cash','is_group':0},'name')
    check(bool(cash),'PHP_CASH_ACCOUNT_REQUIRED')
    doc=get_payment_entry('Sales Invoice',invoice.name,party_amount=float(amount),bank_account=cash)
    doc.reference_no=reference
    doc.reference_date=getdate(now_datetime())
    doc.insert(ignore_permissions=True)
    doc.submit()
    return doc.name

def drain(names):
    from kingslink_isp import bridge
    frappe.db.commit()
    for _ in range(12):
        pending=frappe.get_all('ISP Outbox',filters={'subscription':['in',names],'state':'Pending'},fields=['name','last_error'])
        if not pending:break
        bridge.dispatch()
    pending=frappe.get_all('ISP Outbox',filters={'subscription':['in',names],'state':'Pending'},fields=['name','last_error'])
    check(not pending,'SIGNED_OUTBOX_NOT_DELIVERED')

def summary(params):
    from kingslink_isp import api, bridge
    rows={}
    for kind,name in params['subscriptions'].items():
        sub=frappe.get_doc('ISP Subscription',name)
        bridge.refresh_status(sub)
        row=api.subscription_status(name)
        row['external_service_key']=sub.external_key
        rows[kind]=row
    frappe.db.commit()
    return rows

def complete_fictional_installation(sub):
    """Exercise the normal linked job; preserve historical unlinked replays."""
    from uuid import UUID, uuid5
    from kingslink_isp import api, operations
    from frappe.utils import now_datetime
    evidence = 'Fictional QA installation checklist; no physical hardware connected'
    if not sub.installation_work_order:
        return api.complete_installation(sub.name, str(sub.modified), evidence)
    job = frappe.get_doc('ISP Work Order', sub.installation_work_order)
    def apply(action, **extra):
        result = operations.update_work_order(
            str(uuid5(UUID(sub.onboard_request_id), 'qa-install-' + action)), job.name, job.revision,
            action, notes=evidence, **extra)
        job.reload()
        return result
    if job.status == 'Open':
        apply('schedule', assignee=frappe.session.user, scheduled_at=str(now_datetime()))
    if job.status == 'Scheduled': apply('start')
    if job.status == 'In Progress':
        sub.reload()
        apply('complete', expected_configuration_revision=sub.configuration_revision)
    check(job.status == 'Completed', 'FICTIONAL_INSTALLATION_JOB_NOT_COMPLETE')
    return {'subscription': sub.name, 'invoice': job.installation_invoice}


def journey(params, stage):
    from kingslink_isp import api, billing
    from kingslink_isp.models import save_internal
    from frappe.utils import getdate, now_datetime
    with patch('frappe.enqueue'):
        if stage=='begin':
            branch=frappe.db.get_value('ISP Branch',{'external_key':params['branch_id']},'name')
            gateway=frappe.db.get_value('ISP Gateway',{'external_key':params['gateway_id']},'name')
            plan=frappe.db.get_value('ISP Plan',{'plan_name':'Development 100 Mbps PPPOE'},'name')
            check(bool(branch and gateway and plan),'SEED_REQUIRED')
            subscriptions={};invoices={}
            for kind in ('prepaid','postpaid','historical'):
                args={'request_id':params['onboard_requests'][kind],'branch':branch,'plan':plan,'gateway':gateway,
                      'customer_name':'Fictional Development QA '+kind+' '+params['run_id'],
                      'billing_mode':'Prepaid' if kind=='prepaid' else 'Postpaid','account_mode':'auto'}
                if kind=='postpaid':
                    import hashlib,hmac
                    from frappe.utils.password import get_encryption_key
                    password=hmac.new(get_encryption_key().encode(),('preview-manual:'+params['run_id']).encode(),hashlib.sha256).hexdigest()
                    args.update(account_mode='manual',username='dev-'+params['run_id'],password=password)
                created=api.onboard(**args)
                sub=frappe.get_doc('ISP Subscription',created['subscription'])
                installed=complete_fictional_installation(sub)
                subscriptions[kind]=sub.name;invoices[kind]=installed['invoice']
                if kind=='historical':
                    # Explicit historical fixture, never an adoption: all records
                    # were just created in this marked fictional preview. Native
                    # invoices still post today; overdue contractual periods are
                    # generated by the real bounded catch-up reconciliation.
                    from kingslink_isp.logic import month_date
                    sub=frappe.get_doc('ISP Subscription',sub.name)
                    sub.billing_start=month_date(getdate(now_datetime()),-2)
                    if sub.meta.has_field('billing_cursor'):sub.billing_cursor=None
                    save_internal(sub)
                    for _ in range(5):billing.reconcile(sub.name)
            params.update(subscriptions=subscriptions,invoices=invoices,receipts={})
        elif stage=='partial':
            params['receipts']['prepaid_partial']=receipt(params['invoices']['prepaid'],'DEV-QA-'+params['run_id']+'-partial',Decimal('0.5'))
        elif stage=='paid':
            params['receipts']['prepaid_final']=receipt(params['invoices']['prepaid'],'DEV-QA-'+params['run_id']+'-final')
            for row in frappe.get_all('ISP Billing Period',filters={'subscription':params['subscriptions']['historical']},fields=['invoice'],order_by='period_start asc'):
                if Decimal(str(frappe.db.get_value('Sales Invoice',row.invoice,'outstanding_amount')))>0:
                    pay=receipt(row.invoice,'DEV-QA-'+params['run_id']+'-historical-'+row.invoice)
                    params['receipts'].setdefault('historical_first',pay)
        elif stage=='cancel':
            for name in ('prepaid_final','historical_first'):
                doc=frappe.get_doc('Payment Entry',params['receipts'][name]);doc.cancel()
        elif stage=='reconnect':
            params['receipts']['prepaid_replacement']=receipt(params['invoices']['prepaid'],'DEV-QA-'+params['run_id']+'-replacement')
            for row in frappe.get_all('ISP Billing Period',filters={'subscription':params['subscriptions']['historical']},fields=['invoice']):
                if Decimal(str(frappe.db.get_value('Sales Invoice',row.invoice,'outstanding_amount')))>0:receipt(row.invoice,'DEV-QA-'+params['run_id']+'-restore-'+row.invoice)
        elif stage in ('hold','release'):
            sub=load_sub(params,'prepaid')
            api.set_hold(sub.name,str(sub.modified),held=1 if stage=='hold' else 0,reason='Fictional QA administrative hold exercise')
        elif stage!='status':raise RuntimeError('Unsupported preview stage')
        for name in params['subscriptions'].values():billing.reconcile(name)
        drain(list(params['subscriptions'].values()))
        rows=summary(params)
        if stage in ('begin','partial','cancel','hold'):
            check(not rows['prepaid']['desired_enabled'],'UNPAID_OR_HELD_PREPAID_MUST_BLOCK')
        if stage in ('paid','reconnect','release'):
            check(bool(rows['prepaid']['desired_enabled']),'SETTLED_PREPAID_MUST_REQUEST_ACCESS')
        if stage in ('begin','cancel'):
            check(not rows['historical']['desired_enabled'],'HISTORICAL_OVERDUE_MUST_BLOCK')
        if stage in ('paid','reconnect','release'):
            check(bool(rows['historical']['desired_enabled']),'SETTLED_POSTPAID_MUST_REQUEST_ACCESS')
        check(bool(rows['postpaid']['desired_enabled']),'CURRENT_POSTPAID_WINDOW_MUST_EXIST')
        return {'stage':stage,'state':params,'subscriptions':rows,'signed_outbox_delivered':True,'fictional_financial_documents':True,'physical_hardware_verified':False}

try:
    guard()
    params = json.load(sys.stdin)
    stage = sys.argv[1]
    result = seed(params) if stage=='seed' else journey(params,stage)
    print(json.dumps(result, default=str))
except Exception as error:
    frappe.db.rollback()
    safe={'stage': sys.argv[1] if len(sys.argv) > 1 else 'unknown', 'error_type': type(error).__name__}
    if type(error).__name__=='BridgeError':safe['error_code']=str(error)
    if isinstance(error,AssertionError):safe['error_code']=str(error)
    print(json.dumps(safe))
    sys.exit(1)
finally:
    frappe.destroy()
