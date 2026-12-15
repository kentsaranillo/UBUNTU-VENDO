import hashlib
import hmac
import unittest
from datetime import date
from kingslink_isp.logic import period, month_date, utc_deadline, centavos, canonical, signature, uuid_value


class TestLogic(unittest.TestCase):
    def test_month_end_anchor_is_preserved(self):
        anchor = date(2024, 1, 31)
        self.assertEqual(month_date(anchor, 1), date(2024, 2, 29))
        self.assertEqual(month_date(anchor, 2), date(2024, 3, 31))
        self.assertEqual(period(anchor, date(2024, 3, 30)), (date(2024, 2, 29), date(2024, 3, 31)))
        self.assertEqual(period(anchor, date(2024, 3, 31)), (date(2024, 3, 31), date(2024, 4, 30)))

    def test_future_term_and_nonleap_february(self):
        self.assertIsNone(period(date(2027, 1, 31), date(2027, 1, 30)))
        self.assertEqual(month_date(date(2027, 1, 31), 1), date(2027, 2, 28))

    def test_manila_exclusive_end_converts_to_utc(self):
        self.assertEqual(utc_deadline(date(2026, 12, 15)), "2026-12-14T16:00:00Z")

    def test_money_does_not_round(self):
        self.assertEqual(centavos("1299.01"), 129901)
        with self.assertRaises(ValueError): centavos("1.001")

    def test_exact_bridge_signature(self):
        raw = canonical({"request_id": "fixture", "operation": "catalog.read", "payload": {"branch_id": "sample"}}).encode()
        timestamp, nonce, secret = "1800000000", "ab" * 16, "x" * 32
        material = b"v1\nPOST\n/api/erpnext-bridge/v1/request\n" + hashlib.sha256(raw).hexdigest().encode() + b"\n1800000000\n" + nonce.encode()
        expected = hmac.new(secret.encode(), material, hashlib.sha256).hexdigest()
        self.assertEqual(signature(secret, raw, timestamp, nonce), expected)
        self.assertNotEqual(signature(secret, raw + b" ", timestamp, nonce), expected)
        self.assertNotEqual(signature(secret, raw, timestamp, "cd" * 16), expected)

    def test_uuid_and_canonical_fingerprint(self):
        self.assertEqual(canonical({"b": 1, "a": "PHP"}), '{"a":"PHP","b":1}')
        with self.assertRaises(ValueError): uuid_value("not-a-uuid")


if __name__ == "__main__": unittest.main()
