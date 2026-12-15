"""Native migration parser requires both sections, even when one is empty."""
import configparser
from pathlib import Path
import unittest


class TestMigrationMetadata(unittest.TestCase):
    def test_both_native_patch_phases_exist(self):
        path = Path(__file__).resolve().parents[1] / "kingslink_isp/kingslink_isp/patches.txt"
        parser = configparser.ConfigParser(allow_no_value=True, delimiters=("=",))
        parser.read(path, encoding="utf-8")
        self.assertTrue(parser.has_section("pre_model_sync"))
        self.assertTrue(parser.has_section("post_model_sync"))
        patch = "kingslink_isp.patches.plan_billing_defaults"
        self.assertIn(patch, parser["post_model_sync"])


if __name__ == "__main__":
    unittest.main()
