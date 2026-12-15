"""Bounded GenieACS NBI transport. Never accepts a browser-supplied destination."""
import base64
import http.client
import ipaddress
import json
import math
import re
import socket
import ssl
import threading
import time
from urllib.parse import urlencode, quote, urlsplit

class NetworkError(Exception):
    """Only these bounded codes may be persisted; upstream exception text is private."""


PRIVATE = tuple(ipaddress.ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7"))
PATH = re.compile(r"(?:Device|InternetGatewayDevice)(?:\.[A-Za-z0-9_]+)+\Z")
IDENTITY_PATHS = tuple(root + suffix for root in ("Device.DeviceInfo.", "InternetGatewayDevice.DeviceInfo.")
                       for suffix in ("Manufacturer", "ModelName", "HardwareVersion", "SoftwareVersion"))


def endpoint(value, allowed_cidr):
    """Literal IP + reviewed private subnet eliminates DNS rebinding and metadata URLs."""
    try:
        uri = urlsplit(value)
        address = ipaddress.ip_address(uri.hostname)
        network = ipaddress.ip_network(allowed_cidr, strict=True)
        if uri.scheme != "https" or uri.username or uri.password or uri.query or uri.fragment or uri.path not in ("", "/"):
            raise ValueError()
        if not any(address.version == item.version and address in item and network.subnet_of(item) for item in PRIVATE):
            raise ValueError()
        if address not in network or (uri.port is not None and not 1 <= uri.port <= 65535):
            raise ValueError()
        return value.rstrip("/")
    except (TypeError, ValueError, AttributeError):
        raise NetworkError("NETWORK_DESTINATION_INVALID") from None


def parameter_path(value, required=False):
    if not value and not required:
        return ""
    if not isinstance(value, str) or len(value) > 240 or not PATH.fullmatch(value):
        raise NetworkError("NETWORK_PARAMETER_PATH_INVALID")
    return value


def read_path(device, path):
    value = device
    for part in path.split("."):
        if not isinstance(value, dict):
            return None, None
        value = value.get(part)
    if not isinstance(value, dict):
        return None, None
    return value.get("_value"), value.get("_timestamp")


def identity(device):
    metadata = device.get("_deviceId") or {}
    def first(suffix):
        for root in ("Device.DeviceInfo.", "InternetGatewayDevice.DeviceInfo."):
            value, _ = read_path(device, root + suffix)
            if value is not None:
                return str(value)[:120]
        return ""
    return {"manufacturer": first("Manufacturer") or str(metadata.get("_Manufacturer") or "")[:120], "model": first("ModelName"),
            "hardware_version": first("HardwareVersion"), "software_version": first("SoftwareVersion"), "oui": str(metadata.get("_OUI") or "").upper(),
            "product_class": str(metadata.get("_ProductClass") or "")[:120],
            "serial": str(metadata.get("_SerialNumber") or "")[:120]}


def identity_matches(actual, profile, serial):
    return all(str(actual.get(key) or "") == str(profile.get(key) or "")
               for key in ("manufacturer", "model", "oui", "product_class", "hardware_version", "software_version")) and actual.get("serial") == serial


def number(value, scale=1):
    if isinstance(value, bool):
        return None
    try:
        result = float(value) * float(scale)
        return result if math.isfinite(result) and -100 <= result <= 100 else None
    except (TypeError, ValueError, OverflowError):
        return None


def read_paths(profile):
    paths = list(IDENTITY_PATHS)
    for key in ("rx_path", "tx_path", "los_path", "ssid_path"):
        value = profile.get(key)
        if not value: continue
        parameter_path(value, True)
        if value == profile.get("wifi_password_path") or re.search(r"password|passphrase|presharedkey|privatekey|secret|credential", value, re.I):
            raise NetworkError("NETWORK_READ_PARAMETER_REJECTED")
        paths.append(value)
    return list(dict.fromkeys(paths))


def task_for(operation, profile, ssid=None, password=None):
    if operation == "refresh":
        return {"name": "getParameterValues", "parameterNames": read_paths(profile)}
    if operation == "reboot":
        return {"name": "reboot"}
    if operation == "wifi":
        values = [[parameter_path(profile.get("ssid_path"), True), ssid, "xsd:string"]]
        if password:
            values.append([parameter_path(profile.get("wifi_password_path"), True), password, "xsd:string"])
        return {"name": "setParameterValues", "parameterValues": values}
    raise NetworkError("NETWORK_OPERATION_UNSUPPORTED")


def request(configuration, method, path, body=None):
    """Direct verified HTTPS, no proxies/redirects/retries, 12-second total budget."""
    base = endpoint(configuration["endpoint_url"], configuration["allowed_cidr"])
    if method not in ("GET", "POST") or not path.startswith(("/devices/?", "/devices/", "/tasks/?")):
        raise NetworkError("NETWORK_OPERATION_UNSUPPORTED")
    raw = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode() if body is not None else None
    if raw and len(raw) > 16384:
        raise NetworkError("NETWORK_REQUEST_TOO_LARGE")
    uri = urlsplit(base)
    context = ssl.create_default_context()
    deadline = time.monotonic() + 12
    connection = http.client.HTTPSConnection(uri.hostname, uri.port or 443, timeout=3, context=context)
    response, timer, transport = None, None, None
    try:
        def abort():
            active = transport or connection.sock
            if active is not None:
                try: active.shutdown(socket.SHUT_RDWR)
                except OSError: pass
        timer = threading.Timer(max(0, deadline - time.monotonic()), abort)
        timer.daemon = True
        timer.start()
        connection.connect()
        transport = connection.sock
        def remaining():
            seconds = deadline - time.monotonic()
            if seconds <= 0:
                raise TimeoutError()
            transport.settimeout(seconds)
        remaining()
        authorization = base64.b64encode((configuration["username"] + ":" + configuration["password"]).encode()).decode("ascii")
        connection.request(method, path, body=raw, headers={"Authorization": "Basic " + authorization,
            "Accept": "application/json", "Content-Type": "application/json", "Accept-Encoding": "identity"})
        remaining()
        response = connection.getresponse()
        if response.status not in ((200,) if method == "GET" else (200, 202)):
            raise NetworkError("NETWORK_HTTP_" + str(response.status))
        if int(response.getheader("Content-Length", "0")) > 512 * 1024:
            raise NetworkError("NETWORK_RESPONSE_TOO_LARGE")
        content = bytearray()
        while True:
            remaining()
            chunk = response.read1(16384)  # One socket read, never a filled-chunk wait.
            remaining()
            if not chunk:
                break
            content.extend(chunk)
            if len(content) > 512 * 1024:
                raise NetworkError("NETWORK_RESPONSE_TOO_LARGE")
        result = json.loads(content)
        remaining()
        return response.status, result
    except NetworkError:
        raise
    except (OSError, http.client.HTTPException, ValueError, TypeError, OverflowError, UnicodeError):
        raise NetworkError("NETWORK_RESULT_UNCONFIRMED") from None
    finally:
        if timer is not None:
            timer.cancel()
        if response is not None:
            response.close()
        connection.close()


def device_path(device_id, profile):
    paths = ["_id", "_deviceId", "_lastInform", "_lastBoot"] + read_paths(profile)
    return "/devices/?" + urlencode({"query": json.dumps({"_id": device_id}, separators=(",", ":")),
                                      "projection": ",".join(dict.fromkeys(paths)), "limit": 1})


def task_path(device_id):
    return "/devices/" + quote(device_id, safe="") + "/tasks?connection_request"


def pending_path(task_id, device_id):
    return "/tasks/?" + urlencode({"query": json.dumps({"_id": task_id, "device": device_id}, separators=(",", ":")),
                                   "projection": "_id,device,name", "limit": 1})
