from frappe.model.document import Document
from kingslink_isp.operations import validate_document

class ISPFiberConnection(Document):
    def validate(self):
        validate_document(self)
