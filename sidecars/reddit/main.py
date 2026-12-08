#!/usr/bin/env python3
"""JSON-lines Reddit sidecar backed by PRAW.

Request:  {"op":"login","credentials":{...}}
          {"op":"verify","session":{"accountId":"...","material":{...}}}
          {"op":"post","session":{...},"input":{"text":"...","options":{"subreddit":"...","title":"..."}}}

Reply:    {"ok":true,"session":{...}} | {"ok":true,"account":{...}} |
          {"ok":true,"receipt":{...}} |
          {"ok":false,"error":{"kind":"auth|verification|rate-limit|rejected|unsupported|transport","message":"..."}}
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from typing import Any

try:
    import praw
    from praw.exceptions import APIException, ClientException, PRAWException
except ImportError:  # pragma: no cover
    praw = None
    APIException = ClientException = PRAWException = Exception

MAX = 500


class SidecarError(Exception):
    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message


def _record(value: Any, what: str, kind: str = "rejected") -> dict[str, Any]:
    if not isinstance(value, dict):
        raise SidecarError(kind, f"{what} must be a JSON object")
    return value


def _str(value: Any, what: str, kind: str = "rejected") -> str:
    if not isinstance(value, str) or not value.strip():
        raise SidecarError(kind, f"{what} must be a non-empty string")
    return value.strip()


def _error(kind: str, message: str) -> dict[str, Any]:
    return {"ok": False, "error": {"kind": kind, "message": message[:MAX]}}


def _require() -> None:
    if praw is None:
        raise SidecarError("transport", "praw is not installed; pip install -r sidecars/reddit/requirements.txt")


def _client(credentials: dict[str, Any]) -> Any:
    _require()
    return praw.Reddit(
        client_id=_str(credentials.get("clientId") or credentials.get("client_id"), "clientId", "auth"),
        client_secret=_str(credentials.get("clientSecret") or credentials.get("client_secret"), "clientSecret", "auth"),
        username=_str(credentials.get("username"), "username", "auth"),
        password=_str(credentials.get("password"), "password", "auth"),
        user_agent=_str(credentials.get("userAgent") or credentials.get("user_agent"), "userAgent", "auth"),
    )


def _material(credentials: dict[str, Any]) -> dict[str, str]:
    return {
        "clientId": _str(credentials.get("clientId") or credentials.get("client_id"), "clientId", "auth"),
        "clientSecret": _str(credentials.get("clientSecret") or credentials.get("client_secret"), "clientSecret", "auth"),
        "username": _str(credentials.get("username"), "username", "auth"),
        "password": _str(credentials.get("password"), "password", "auth"),
        "userAgent": _str(credentials.get("userAgent") or credentials.get("user_agent"), "userAgent", "auth"),
    }


def _restore(material: dict[str, Any]) -> Any:
    return _client(material)


def _login(req: dict[str, Any]) -> dict[str, Any]:
    credentials = _record(req.get("credentials"), "credentials", "auth")
    material = _material(credentials)
    reddit = _client(material)
    try:
        me = reddit.user.me()
    except Exception as exc:  # noqa: BLE001
        raise SidecarError("auth", f"Reddit login failed: {str(exc)[:200]}") from exc
    if me is None:
        raise SidecarError("auth", "Reddit returned no user")
    return {"ok": True, "session": {"accountId": str(me.id), "material": material}}


def _verify(req: dict[str, Any]) -> dict[str, Any]:
    session = _record(req.get("session"), "session", "verification")
    material = _record(session.get("material"), "session.material", "verification")
    reddit = _restore(material)
    try:
        me = reddit.user.me()
    except Exception as exc:  # noqa: BLE001
        raise SidecarError("verification", f"Reddit profile read failed: {str(exc)[:200]}") from exc
    if me is None:
        raise SidecarError("auth", "Reddit session is no longer valid")
    return {"ok": True, "account": {"accountId": str(me.id), "handle": str(me.name)}}


def _post(req: dict[str, Any]) -> dict[str, Any]:
    session = _record(req.get("session"), "session", "auth")
    material = _record(session.get("material"), "session.material", "auth")
    inp = _record(req.get("input"), "input")
    options = _record(inp.get("options") or {}, "input.options")
    subreddit = _str(options.get("subreddit"), "options.subreddit", "unsupported")
    title = _str(options.get("title"), "options.title", "unsupported")
    text = inp.get("text")
    if not isinstance(text, str):
        text = ""
    if inp.get("media"):
        raise SidecarError("unsupported", "Reddit media posts are not implemented; use a text post")
    reddit = _restore(material)
    try:
        submission = reddit.subreddit(subreddit).submit(title=title, selftext=text)
    except (APIException, ClientException, PRAWException) as exc:
        raise SidecarError("rejected", f"Reddit rejected the post: {str(exc)[:200]}") from exc
    return {
        "ok": True,
        "receipt": {
            "remoteId": str(submission.id),
            "url": f"https://www.reddit.com{submission.permalink}",
            "publishedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        },
    }


def main() -> int:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            op = req.get("op")
            if op == "login":
                out = _login(req)
            elif op == "verify":
                out = _verify(req)
            elif op == "post":
                out = _post(req)
            else:
                out = _error("unsupported", f"unknown op: {op}")
        except SidecarError as exc:
            out = _error(exc.kind, exc.message)
        except Exception as exc:  # noqa: BLE001
            out = _error("transport", f"Reddit sidecar failed: {str(exc)[:200]}")
        print(json.dumps(out), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
