from frappe.model.document import Document
from kingslink_isp.payments import validate_document

class ISPCheckout(Document):
    def validate(self):
        validate_document(self)
