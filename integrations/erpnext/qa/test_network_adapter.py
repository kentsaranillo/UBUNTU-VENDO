"""GenieACS contract/security fixtures. No sockets, DB, credentials or hardware."""
import json
import ssl
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "kingslink_isp"))
from kingslink_isp import network_transport as network


class Response:
    def __init__(self, status=200, content=b'[]', headers=None, drip=None):
        self.status, self.content, self.headers, self.drip = status, content, headers or {}, drip
        self.closed, self.reads, self.socket = False, 0, None
    def getheader(self, name, default=None): return self.headers.get(name, default)
    def read1(self, size):
        self.reads += 1
        if self.drip:
            self.drip()
            if self.socket.aborted: raise OSError("Fictional interrupted read")
            return b' '
        value, self.content = self.content[:size], self.content[size:]
        return value
    def close(self): self.closed = True


class Clock:
    def __init__(self): self.now, self.timers = 0, []
    def monotonic(self): return self.now
    def advance(self, seconds):
        self.now += seconds
        for timer in self.timers:
            if timer.started and not timer.cancelled and not timer.fired and self.now >= timer.deadline:
                timer.fired = True
                timer.callback()
    def timer(self, interval, callback):
        clock = self
        class Timer:
            def __init__(self):
                self.deadline, self.callback = clock.now + interval, callback
                self.started = self.cancelled = self.fired = self.daemon = False
            def start(self): self.started = True
            def cancel(self): self.cancelled = True
        result = Timer(); self.timers.append(result)
        return result


class FakeSocket:
    def __init__(self): self.timeouts, self.aborted, self.shutdown_calls = [], False, []
    def settimeout(self, value): self.timeouts.append(value)
    def shutdown(self, how): self.aborted = True; self.shutdown_calls.append(how)


class FakeHTTPSConnection:
    def __init__(self, response, connect_error=None, header_drip=None):
        self.response, self.connect_error, self.header_drip = response, connect_error, header_drip
        self.sock, self.calls, self.closed, self.constructor = None, [], False, None
    def connect(self):
        if self.connect_error: raise self.connect_error
        self.sock = FakeSocket(); self.response.socket = self.sock
    def request(self, *args, **kwargs): self.calls.append((args, kwargs))
    def getresponse(self):
        if self.header_drip:
            self.header_drip()
            if self.sock.aborted: raise OSError("Fictional interrupted headers")
        return self.response
    def close(self): self.closed = True


@contextmanager
def fake_transport(response, clock=None, connect_error=None, header_drip=None):
    clock = clock or Clock()
    connection = FakeHTTPSConnection(response, connect_error, header_drip)
    def create(*args, **kwargs): connection.constructor = (args, kwargs); return connection
    with patch.object(network.http.client, "HTTPSConnection", side_effect=create), patch.object(network.time, "monotonic", clock.monotonic), patch.object(network.threading, "Timer", clock.timer):
        yield connection, clock


class NetworkAdapterTests(unittest.TestCase):
    def test_private_literal_destination_and_explicit_network(self):
        for url, cidr in [("https://10.11.12.13:7557", "10.11.12.0/24"), ("https://[fd11::1]", "fd11::/64")]:
            self.assertEqual(network.endpoint(url, cidr), url)
        invalid = [("http://10.1.1.2", "10.0.0.0/8"), ("https://127.0.0.1", "127.0.0.0/8"),
                   ("https://169.254.169.254", "169.254.0.0/16"), ("https://192.168.1.2", "10.0.0.0/8"),
                   ("https://acs.local", "10.0.0.0/8"), ("https://8.8.8.8", "0.0.0.0/0"),
                   ("https://user:pw@10.1.1.2", "10.0.0.0/8"), ("https://10.1.1.2/?url=evil", "10.0.0.0/8")]
        for url, cidr in invalid:
            with self.subTest(url=url), self.assertRaises(network.NetworkError): network.endpoint(url, cidr)

    def test_official_tasks_and_exact_identifier_encoding(self):
        profile = {"ssid_path": "Device.WiFi.SSID.1.SSID", "wifi_password_path": "Device.WiFi.AccessPoint.1.Security.KeyPassphrase"}
        task = network.task_for("wifi", profile, "Fictional SSID", "fixture-only-key")
        self.assertEqual(task["name"], "setParameterValues")
        self.assertEqual(task["parameterValues"][0], [profile["ssid_path"], "Fictional SSID", "xsd:string"])
        self.assertEqual(network.task_for("reboot", profile), {"name": "reboot"})
        self.assertEqual(network.task_for("refresh", profile)["name"], "getParameterValues")
        self.assertIn("ABC%252D123/tasks?connection_request", network.task_path("ABC%2D123"))
        self.assertNotIn("wifi_password_path", network.device_path("ABC", profile))
        self.assertNotIn("KeyPassphrase", network.device_path("ABC", profile))

    def test_transport_disables_proxies_redirects_and_requires_trusted_tls(self):
        response, configuration = Response(), {"endpoint_url": "https://10.10.0.1:7557", "allowed_cidr": "10.10.0.0/24", "username": "fixture", "password": "not-a-real-secret"}
        with fake_transport(response) as (connection, clock):
            self.assertEqual(network.request(configuration, "GET", network.device_path("ABC", {})), (200, []))
        args, kwargs = connection.constructor
        self.assertEqual(args, ("10.10.0.1", 7557))
        self.assertEqual(kwargs["timeout"], 3)
        self.assertTrue(kwargs["context"].check_hostname)
        self.assertEqual(kwargs["context"].verify_mode, ssl.CERT_REQUIRED)
        args, kwargs = connection.calls[0]
        self.assertEqual(args, ("GET", network.device_path("ABC", {})))
        self.assertEqual(kwargs["headers"]["Accept-Encoding"], "identity")
        self.assertTrue(kwargs["headers"]["Authorization"].startswith("Basic "))
        self.assertNotIn("not-a-real-secret", kwargs["headers"]["Authorization"])
        self.assertEqual(connection.sock.timeouts[0], 12)
        self.assertTrue(connection.closed and response.closed)
        self.assertTrue(all(timer.cancelled for timer in clock.timers))

    def test_redirect_timeout_invalid_and_oversized_responses_are_bounded(self):
        conf = {"endpoint_url": "https://10.10.0.1", "allowed_cidr": "10.10.0.0/24", "username": "fixture", "password": "fixture"}
        for status, content, headers in [(302, b'[]', {}), (200, b'x', {}), (200, b'x' * (512*1024+1), {}),
                                         (200, b'[]', {"Content-Length": str(512*1024+1)})]:
            response = Response(status, content, headers)
            with self.subTest(status=status, length=len(content)), fake_transport(response) as (connection, clock), self.assertRaises(network.NetworkError):
                network.request(conf, "GET", network.device_path("ABC", {}))
            self.assertTrue(connection.closed and response.closed)
            self.assertTrue(all(timer.cancelled for timer in clock.timers))
        with fake_transport(Response(), connect_error=TimeoutError("private exception fixture")) as (connection, clock):
            with self.assertRaisesRegex(network.NetworkError, "^NETWORK_RESULT_UNCONFIRMED$"):
                network.request(conf, "POST", network.task_path("ABC"), {"name": "reboot"})
        self.assertTrue(connection.closed)
        self.assertTrue(all(timer.cancelled for timer in clock.timers))

    def test_slow_drip_is_aborted_at_total_deadline_without_refilling_a_chunk(self):
        clock = Clock()
        response = Response(drip=lambda: clock.advance(3))
        conf = {"endpoint_url": "https://10.10.0.1", "allowed_cidr": "10.10.0.0/24", "username": "fixture", "password": "fixture"}
        with fake_transport(response, clock) as (connection, _):
            with self.assertRaisesRegex(network.NetworkError, "^NETWORK_RESULT_UNCONFIRMED$"):
                network.request(conf, "GET", network.device_path("ABC", {}))
        self.assertEqual(clock.now, 12)
        self.assertEqual(response.reads, 4)
        self.assertTrue(clock.timers[0].fired and clock.timers[0].cancelled)
        self.assertEqual(connection.sock.shutdown_calls, [network.socket.SHUT_RDWR])
        self.assertIn(3, connection.sock.timeouts)
        self.assertTrue(all(a >= b > 0 for a, b in zip(connection.sock.timeouts, connection.sock.timeouts[1:])))
        self.assertTrue(connection.closed and response.closed)

    def test_total_deadline_also_aborts_header_wait_and_preserves_post_uncertainty(self):
        clock = Clock()
        conf = {"endpoint_url": "https://10.10.0.1", "allowed_cidr": "10.10.0.0/24", "username": "fixture", "password": "fixture"}
        with fake_transport(Response(), clock, header_drip=lambda: clock.advance(12)) as (connection, _):
            with self.assertRaisesRegex(network.NetworkError, "^NETWORK_RESULT_UNCONFIRMED$"):
                network.request(conf, "POST", network.task_path("ABC"), {"name": "reboot"})
        self.assertEqual(len(connection.calls), 1)
        self.assertTrue(connection.sock.aborted and connection.closed)
        self.assertTrue(clock.timers[0].fired and clock.timers[0].cancelled)

    def test_identity_and_optical_values_are_exact_and_not_invented(self):
        expected = {"manufacturer": "Fixture", "model": "M1", "oui": "AABBCC", "product_class": "P", "hardware_version": "1", "software_version": "2", "serial": "TEST123"}
        self.assertTrue(network.identity_matches(expected, expected, "TEST123"))
        self.assertFalse(network.identity_matches({**expected, "software_version": "3"}, expected, "TEST123"))
        self.assertFalse(network.identity_matches(expected, expected, "OTHER"))
        self.assertEqual(network.number(-2700, .01), -27)
        for value in [True, None, "NaN", "Infinity", 101]: self.assertIsNone(network.number(value))
        for value in ["../password", "$where", "Device..WiFi", "Device.WiFi.*"]:
            with self.assertRaises(network.NetworkError): network.parameter_path(value)

    def test_static_manufacturer_metadata_and_nonsecret_refresh_paths(self):
        value = {"_deviceId": {"_Manufacturer": "Fixture", "_OUI": "AABBCC", "_ProductClass": "P", "_SerialNumber": "TEST123"},
                 "Device": {"DeviceInfo": {"ModelName": {"_value": "M1"}, "HardwareVersion": {"_value": "1"}, "SoftwareVersion": {"_value": "2"}}}}
        self.assertEqual(network.identity(value)["manufacturer"], "Fixture")
        for profile in ({"ssid_path": "Device.WiFi.AccessPoint.1.Security.KeyPassphrase"},
                        {"rx_path": "Device.Custom.Key", "wifi_password_path": "Device.Custom.Key"}):
            with self.assertRaises(network.NetworkError): network.device_path("ABC", profile)
            with self.assertRaises(network.NetworkError): network.task_for("refresh", profile)


if __name__ == "__main__": unittest.main()
