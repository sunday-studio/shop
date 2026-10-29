"""A tiny stand-in for the OCR sidecar, for `make telemetry-check` only: answers /healthz and /ocr with a
fixed receipt, so the check needs no 3 GB OCR image. The text is on purpose recognisable: the check
asserts that none of it appears in the telemetry."""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer

ROWS = [("ALBERT HEIJN", ""), ("01-10-2026 10:00", ""), ("HALFVOLLE MELK", "1,29"), ("BROOD SPECIAAL", "2,49"), ("TOTAAL", "3,78")]


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, obj):
        b = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        self._json({"engine": "fake", "ready": True})

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        self.rfile.read(n)
        lines = []
        for i, (left, right) in enumerate(ROWS):
            y = 40 + i * 40
            if left:
                lines.append({"text": left, "conf": 0.99, "box": [10, y, 200, y + 25]})
            if right:
                lines.append({"text": right, "conf": 0.99, "box": [300, y, 360, y + 25]})
        self._json({"engine": "fake", "version": "1", "ms": 5, "width": 400, "height": 400, "lines": lines})


HTTPServer(("0.0.0.0", 8000), H).serve_forever()
