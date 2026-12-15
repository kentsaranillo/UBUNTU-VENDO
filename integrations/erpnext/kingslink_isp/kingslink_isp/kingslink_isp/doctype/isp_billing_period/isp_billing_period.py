from frappe.model.document import Document
from kingslink_isp.models import before_insert, validate_record

class ISPBillingPeriod(Document):
    def before_insert(self):
        before_insert(self)

    def validate(self):
        validate_record(self)
