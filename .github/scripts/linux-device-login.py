"""Complete the local set-password and device-approval pages without a browser."""

import json
import re
import secrets
import subprocess
import sys
from http.cookiejar import CookieJar
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import (
    HTTPCookieProcessor,
    HTTPRedirectHandler,
    ProxyHandler,
    Request,
    build_opener,
)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def local_login(origin, email, organization, reset_url):
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}", origin):
        raise ValueError("the acceptance API origin is not loopback")
    reset = urlsplit(reset_url)
    if f"{reset.scheme}://{reset.netloc}" != origin or reset.path != "/reset-password":
        raise ValueError("the set-password URL does not match the local server")
    token = parse_qs(reset.query).get("token", [])
    if len(token) != 1 or not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", token[0]):
        raise ValueError("the local set-password link has no valid token")

    browser = build_opener(
        ProxyHandler({}), NoRedirect(), HTTPCookieProcessor(CookieJar())
    )

    def request(path, data=None):
        headers = {"Origin": origin}
        payload = None
        if data is not None:
            payload = json.dumps(data).encode()
            headers["Content-Type"] = "application/json"
        with browser.open(
            Request(origin + path, data=payload, headers=headers), timeout=10
        ) as response:
            payload = response.read(65536)
            return json.loads(payload) if payload else None

    password = secrets.token_urlsafe(32)
    request("/api/auth/reset-password", {"newPassword": password, "token": token[0]})
    with subprocess.Popen(
        [
            "malm",
            "--api-origin",
            origin,
            "--allow-loopback-http",
            "--profile",
            "local",
            "login",
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    ) as login:
        try:
            for line in login.stderr:
                prompt = re.fullmatch(
                    r"Open (\S+) and enter code ([A-Za-z0-9-]{4,32})\.\n", line
                )
                if prompt:
                    break
            else:
                raise ValueError("malm login did not print a device approval prompt")
            url, code = prompt.groups()
            approval = urlsplit(url)
            if (
                f"{approval.scheme}://{approval.netloc}" != origin
                or approval.path != "/device"
            ):
                raise ValueError(
                    "the device approval URL does not match the local server"
                )
            code = code.replace("-", "").upper()
            request("/api/auth/sign-in/email", {"email": email, "password": password})
            device = request("/api/auth/device?" + urlencode({"user_code": code}))
            if device.get("status") != "pending" or not device.get("client_id"):
                raise ValueError("the device code is not pending for the local account")
            organizations = request("/api/auth/organization/list")
            matches = [
                item["id"] for item in organizations if item["name"] == organization
            ]
            if len(matches) != 1:
                raise ValueError(
                    "the local account does not have exactly one matching organization"
                )
            request(
                "/api/auth/cli/device/approve",
                {"userCode": code, "organizationId": matches[0]},
            )
            if login.wait(timeout=45):
                raise ValueError("malm login failed to save its device sign-in")
        finally:
            if login.poll() is None:
                login.kill()


if __name__ == "__main__":
    try:
        local_login(*sys.argv[1:], sys.stdin.read().strip())
    except HTTPError as error:
        sys.exit(f"Local sign-in failed (HTTP {error.code}).")
    except (
        OSError,
        URLError,
        subprocess.TimeoutExpired,
        ValueError,
        TypeError,
        KeyError,
    ) as error:
        sys.exit(f"Local sign-in could not finish ({type(error).__name__}).")
