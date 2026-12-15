from frappe.model.document import Document
from kingslink_isp.network_management import before_insert, validate_record


class ISPNetworkAdapter(Document):
    def before_insert(self):
        before_insert(self)

    def validate(self):
        validate_record(self)
