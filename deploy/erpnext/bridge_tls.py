"""Private preview adapter only. No host publication; one bounded bridge route.

Production deployments should terminate TLS in their managed reverse proxy.
"""
import http.client
import ssl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROUTE = "/api/erpnext-bridge/v1/request"
LIMIT = 1024 * 1024


class Handler(BaseHTTPRequestHandler):
    server_version = "KingslinkPreview"

    def log_message(self, *_):
        pass  # Neither signed headers nor provisioning payloads belong in logs.

    def do_POST(self):
        if self.path != ROUTE or self.headers.get("Transfer-Encoding"):
            self.send_error(404)
            return
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        if not 0 < size <= LIMIT:
            self.send_error(413)
            return
        self.connection.settimeout(15)
        body = self.rfile.read(size)
        if len(body) != size:
            self.send_error(400)
            return
        headers = {key: self.headers[key] for key in (
            "Content-Type", "X-Isp-Key-Id", "X-Isp-Timestamp", "X-Isp-Nonce", "X-Isp-Signature"
        ) if self.headers.get(key)}
        connection = http.client.HTTPConnection("gateway", 3080, timeout=15)
        try:
            connection.request("POST", ROUTE, body, headers)
            response = connection.getresponse()
            content = response.read(2 * LIMIT + 1)
            if len(content) > 2 * LIMIT:
                raise ValueError("Bounded response exceeded")
            self.send_response(response.status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
        except (OSError, ValueError, http.client.HTTPException):
            self.send_error(502, "Gateway unavailable")
        finally:
            connection.close()


context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.minimum_version = ssl.TLSVersion.TLSv1_2
context.load_cert_chain("/bridge-config/tls.crt", "/bridge-config/tls.key")
server = ThreadingHTTPServer(("0.0.0.0", 8443), Handler)
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
