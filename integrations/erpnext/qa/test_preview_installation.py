"""Preview fixtures follow linked installation jobs without breaking old replays."""
import ast
from datetime import datetime
from pathlib import Path
from types import ModuleType, SimpleNamespace
import sys
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4


def load_helper(frappe, api, operations):
    path = Path(__file__).with_name("frappe_preview.py")
    function = next(node for node in ast.parse(path.read_text()).body
                    if isinstance(node, ast.FunctionDef) and node.name == "complete_fictional_installation")
    package = ModuleType("kingslink_isp")
    package.api, package.operations = api, operations
    utils = ModuleType("frappe.utils")
    utils.now_datetime = lambda: datetime(2026,12,15,10,0)
    namespace = {"frappe":frappe, "check":lambda condition, code: condition or (_ for _ in ()).throw(AssertionError(code))}
    with patch.dict(sys.modules,{"kingslink_isp":package,"frappe.utils":utils}):
        exec(compile(ast.Module(body=[function],type_ignores=[]),str(path),"exec"),namespace)
        yield namespace["complete_fictional_installation"]


class TestPreviewInstallation(unittest.TestCase):
    def test_legacy_unlinked_installation_uses_original_api(self):
        api = SimpleNamespace(complete_installation=Mock(return_value={"invoice":"old-invoice"}))
        frappe = SimpleNamespace(get_doc=Mock())
        sub = SimpleNamespace(name="legacy",modified="saved",installation_work_order=None)
        for helper in load_helper(frappe,api,SimpleNamespace()):
            self.assertEqual(helper(sub),{"invoice":"old-invoice"})
        api.complete_installation.assert_called_once()
        frappe.get_doc.assert_not_called()

    def test_linked_jobs_complete_once_and_completed_replay_has_no_actions(self):
        job = SimpleNamespace(name="job",revision=1,status="Open",installation_invoice=None,reload=lambda:None)
        sub = SimpleNamespace(name="sub",modified="saved",installation_work_order="job",onboard_request_id=str(uuid4()),configuration_revision=4,reload=lambda:None)
        calls = []
        def update(request_id,name,expected,action,**values):
            self.assertEqual((name,expected),(job.name,job.revision))
            calls.append((request_id,action))
            job.status = {"schedule":"Scheduled","start":"In Progress","complete":"Completed"}[action]
            job.revision += 1
            if action=="complete":
                self.assertEqual(values["expected_configuration_revision"],4)
                job.installation_invoice="new-invoice"
            return {"work_order":job.name}
        api = SimpleNamespace(complete_installation=Mock(side_effect=AssertionError("Linked job cannot bypass work completion")))
        frappe = SimpleNamespace(get_doc=lambda *args:job,session=SimpleNamespace(user="Administrator"))
        for helper in load_helper(frappe,api,SimpleNamespace(update_work_order=update)):
            self.assertEqual(helper(sub),{"subscription":"sub","invoice":"new-invoice"})
            self.assertEqual(helper(sub),{"subscription":"sub","invoice":"new-invoice"})
        self.assertEqual([action for _,action in calls],["schedule","start","complete"])
        self.assertEqual(len({key for key,_ in calls}),3)
        api.complete_installation.assert_not_called()


if __name__=="__main__":unittest.main()
