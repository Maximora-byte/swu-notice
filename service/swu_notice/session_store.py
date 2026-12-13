import json
import os
import re
from contextlib import contextmanager
from datetime import datetime, timezone
from http.cookiejar import Cookie, CookieJar, DefaultCookiePolicy
from pathlib import Path
from tempfile import NamedTemporaryFile


SESSION_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}\Z")
TOKEN = re.compile(r"[!#$%&'*+\-.^_`|~0-9A-Za-z]+\Z")
DOMAIN = re.compile(r"[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\Z")


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _cookie(row):
    name, value = str(row["name"]), str(row["value"])
    domain = str(row["domain"]).lower().lstrip(".")
    path = str(row.get("path", "/"))
    if (not TOKEN.fullmatch(name) or not DOMAIN.fullmatch(domain) or ".." in domain
            or not path.startswith("/") or any(c in value + path for c in "\r\n\0")):
        raise ValueError("Invalid cookie name, domain, path, or value")
    host_only = row.get("host_only", not str(row["domain"]).startswith("."))
    expires = row.get("expires")
    expires = int(expires) if expires not in (None, "", 0, "0", -1, "-1") else None
    return Cookie(
        version=0, name=name, value=value, port=None, port_specified=False,
        domain=domain if host_only else "." + domain,
        domain_specified=not host_only, domain_initial_dot=not host_only,
        path=path, path_specified=True, secure=bool(row.get("secure", True)),
        expires=expires, discard=expires is None, comment=None, comment_url=None,
        rest={"HttpOnly": None} if row.get("http_only") else {}, rfc2109=False,
    )


def cookie_jar(rows):
    jar = CookieJar(policy=DefaultCookiePolicy(strict_ns_domain=DefaultCookiePolicy.DomainStrictNonDomain))
    for row in rows:
        jar.set_cookie(_cookie(row))
    jar.clear_expired_cookies()
    return jar


def cookie_rows(jar):
    jar.clear_expired_cookies()
    return [
        {"name": cookie.name, "value": cookie.value, "domain": cookie.domain,
         "path": cookie.path, "expires": cookie.expires, "secure": cookie.secure,
         "http_only": any(key.lower() == "httponly" for key in cookie._rest),
         "host_only": not cookie.domain_specified}
        for cookie in jar
    ]


def _parse_cookies(text, domain, format):
    text = text.strip().lstrip("\ufeff")
    if format == "auto":
        format = "json" if text.startswith("[") else "netscape" if "\t" in text else "header"
    if format == "json":
        data = json.loads(text)
        if not isinstance(data, list):
            raise ValueError("Expected a JSON cookie array")
        return [
            {"name": row["name"], "value": row["value"], "domain": row["domain"],
             "path": row.get("path", "/"), "expires": row.get("expirationDate", row.get("expires")),
             "secure": row.get("secure", False), "http_only": row.get("httpOnly", row.get("http_only", False)),
             "host_only": row.get("hostOnly", not str(row["domain"]).startswith("."))}
            for row in data
        ]
    if format == "netscape":
        cookies = []
        for line in text.splitlines():
            http_only = line.startswith("#HttpOnly_")
            if http_only:
                line = line.removeprefix("#HttpOnly_")
            elif not line.strip() or line.startswith("#"):
                continue
            host, children, path, secure, expires, name, value = line.split("\t", 6)
            cookies.append({"name": name, "value": value, "domain": host,
                            "path": path, "secure": secure.upper() == "TRUE", "expires": expires,
                            "host_only": children.upper() != "TRUE", "http_only": http_only})
        return cookies
    if format == "header":
        if not domain:
            raise ValueError("Cookie header import requires --domain")
        text = re.sub(r"^cookie:\s*", "", text, count=1, flags=re.I)
        cookies = []
        for pair in filter(None, (part.strip() for part in text.split(";"))):
            name, value = pair.split("=", 1)
            cookies.append({"name": name.strip(), "value": value, "domain": domain, "host_only": True})
        return cookies
    raise ValueError("Unsupported cookie import format")


class SessionStore:
    def __init__(self, data_dir):
        self.directory = Path(data_dir) / "sessions"

    def _path(self, name):
        if not SESSION_NAME.fullmatch(name):
            raise ValueError("Invalid session name")
        return self.directory / f"{name}.json"

    def load(self, name):
        try:
            return json.loads(self._path(name).read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None

    def _write(self, path, state):
        with NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.directory, delete=False) as output:
            temporary = Path(output.name)
            try:
                os.chmod(temporary, 0o600)
                json.dump(state, output, ensure_ascii=False)
                output.flush()
                os.fsync(output.fileno())
            except BaseException:
                output.close()
                temporary.unlink(missing_ok=True)
                raise
        try:
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

    @contextmanager
    def _locked(self, name):
        path = self._path(name)
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock = os.open(path.with_suffix(".lock"), os.O_CREAT | os.O_RDWR, 0o600)
        with os.fdopen(lock, "r+b") as handle:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl

                fcntl.flock(handle, fcntl.LOCK_EX)
            yield path

    @contextmanager
    def edit(self, name):
        with self._locked(name) as path:
            state = self.load(name)
            snapshot = json.dumps(state)
            yield state
            if state is not None and json.dumps(state) != snapshot:
                state["updated_at"] = timestamp()
                self._write(path, state)

    def import_cookies(self, name, text, domain=None, format="auto"):
        try:
            rows = cookie_rows(cookie_jar(_parse_cookies(text, domain, format)))
        except (KeyError, TypeError, ValueError, OverflowError) as exc:
            # Parsing failures can contain raw cookie text. Keep it out of CLI output.
            raise ValueError("Invalid cookie input or missing --domain for a Cookie header") from None
        if not rows:
            raise ValueError("No usable cookies to import")
        with self._locked(name) as path:
            state = {
                "name": name, "cookies": rows, "updated_at": timestamp(), "last_keepalive_at": None,
                "status": "active", "last_error": None,
            }
            self._write(path, state)
        return state
