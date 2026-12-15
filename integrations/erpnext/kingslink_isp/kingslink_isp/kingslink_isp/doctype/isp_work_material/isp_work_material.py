from frappe.model.document import Document
from kingslink_isp.operations import validate_document

class ISPWorkMaterial(Document):
    def validate(self):
        validate_document(self)
