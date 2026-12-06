"""HTTPS CONNECT egress for the reviewer: only the selected model/auth hosts are reachable."""

import json
import os
import select
import socket
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


ALLOWED = frozenset(json.loads(os.environ['MALM_MODEL_HOSTS']))


class ModelProxy(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_CONNECT(self):
        host, separator, port = self.path.rpartition(':')
        if not separator or host not in ALLOWED or port != '443':
            self.send_error(403, 'Destination is not an approved model endpoint')
            return
        try:
            upstream = socket.create_connection((host, 443), timeout=20)
        except OSError:
            self.send_error(502, 'Model endpoint is unavailable')
            return
        with upstream:
            self.send_response(200, 'Connection established')
            self.end_headers()
            peers = [self.connection, upstream]
            while True:
                ready, _, _ = select.select(peers, [], [], 1950)
                if not ready:
                    return
                for source in ready:
                    data = source.recv(65536)
                    if not data:
                        return
                    (upstream if source is self.connection else self.connection).sendall(data)


if __name__ == '__main__':
    server = ThreadingHTTPServer(('0.0.0.0', 3128), ModelProxy)
    server.daemon_threads = True
    server.serve_forever()
