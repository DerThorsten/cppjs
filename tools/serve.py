"""Serve a folder for development, cross-origin isolated (the two headers a
page needs for SharedArrayBuffer, that is for the build with threads).

    serve.py [port] [folder] [plain]

plain: without these headers, as a static host like GitHub Pages serves.
"""

import functools
import http.server
import sys

port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
folder = sys.argv[2] if len(sys.argv) > 2 else "."
isolated = sys.argv[3:4] != ["plain"]


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, ".wasm": "application/wasm"}

    def end_headers(self):
        if isolated:
            self.send_header("Cross-Origin-Opener-Policy", "same-origin")
            self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


print(f"http://localhost:{port}/demo/", flush=True)
http.server.ThreadingHTTPServer(("127.0.0.1", port), functools.partial(Handler, directory=folder)).serve_forever()
