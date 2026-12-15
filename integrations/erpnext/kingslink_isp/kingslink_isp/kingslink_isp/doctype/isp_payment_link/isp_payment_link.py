from frappe.model.document import Document
from kingslink_isp.customer_payments import validate_document

class ISPPaymentLink(Document):
    def validate(self):
        validate_document(self)
