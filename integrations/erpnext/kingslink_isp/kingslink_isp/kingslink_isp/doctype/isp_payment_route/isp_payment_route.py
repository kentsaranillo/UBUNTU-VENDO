from frappe.model.document import Document
from kingslink_isp.payments import validate_document

class ISPPaymentRoute(Document):
    def validate(self):
        validate_document(self)
