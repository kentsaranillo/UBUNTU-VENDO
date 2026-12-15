"""Editable native print metadata; existing operator content/defaults win."""
from pathlib import Path
import frappe

PAYSLIP_FORMAT="Kingslink Payslip"


def payslip_template():
    return (Path(__file__).parent/"templates"/"print_formats"/"kingslink_payslip.html").read_text(encoding="utf-8")


def install_payslip():
    if not frappe.db.exists("DocType","Salary Slip"):
        return {"created":False,"default_set":False}
    created=False
    if not frappe.db.exists("Print Format",PAYSLIP_FORMAT):
        values={"doctype":"Print Format","name":PAYSLIP_FORMAT,"doc_type":"Salary Slip",
                "standard":"No","custom_format":1,"print_format_type":"Jinja",
                "font":"Default","html":payslip_template(),"disabled":0}
        meta=frappe.get_meta("Print Format")
        for field,value in {"paper_size":"A4","margin_top":12,"margin_bottom":12,
                            "margin_left":12,"margin_right":12}.items():
            if meta.has_field(field):values[field]=value
        frappe.get_doc(values).insert(ignore_permissions=True)
        created=True
    else:
        existing=frappe.get_doc("Print Format",PAYSLIP_FORMAT)
        # Do not adopt a conflicting name or overwrite operator edits.
        if existing.doc_type!="Salary Slip" or existing.standard!="No" or existing.disabled:
            return {"created":False,"default_set":False,"preserved":True}
    current=frappe.get_meta("Salary Slip").default_print_format
    if current==PAYSLIP_FORMAT:
        return {"created":created,"default_set":False}
    if current not in (None,"","Standard"):
        previous=frappe.db.get_value("Print Format",current,["doc_type","standard"],as_dict=True)
        if not previous or previous.doc_type!="Salary Slip" or previous.standard!="Yes":
            return {"created":created,"default_set":False,"preserved":True}
    # Native helper writes a DocType Property Setter, never the upstream format.
    from frappe.printing.doctype.print_format.print_format import make_default
    make_default(PAYSLIP_FORMAT)
    return {"created":created,"default_set":True}
