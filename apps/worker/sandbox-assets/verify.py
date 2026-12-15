# Executed as the scanner UID in a restored, deny-all candidate.
import os
import socket
import subprocess
from pathlib import Path

def require(condition, message):
    if not condition:
        raise RuntimeError(message)

require(os.getuid() == 10001, "unexpected scanner UID")
require(subprocess.run(["sudo", "-n", "true"], capture_output=True).returncode != 0, "scanner has sudo")
for name in ("GITHUB_TOKEN", "GITHUB_APP_PRIVATE_KEY", "DATABASE_URL", "REDIS_URL",
             "RABBITMQ_URL", "TAVILY_API_KEY", "VERCEL_TOKEN", "VERCEL_OIDC_TOKEN"):
    require(name not in os.environ, "worker credential in guest")
for item in ("/input/head", "/input/head/routes.ts", "/rules/security.yaml",
             "/app/dist/apps/scanner-runner/src/index.js", "/opt/thirdeye/cache/db/trivy.db",
             "/usr/local/bin/node", "/usr/local/bin/trivy", "/usr/local/bin/opengrep"):
    require(Path(item).exists() and not os.access(item, os.W_OK), "unprotected input or scanner asset")
try:
    socket.getaddrinfo("example.com", 443)
except socket.gaierror:
    pass
else:
    raise RuntimeError("external DNS resolved")
try:
    socket.create_connection(("1.1.1.1", 443), timeout=3).close()
except OSError:
    pass
else:
    raise RuntimeError("external IP reachable")
