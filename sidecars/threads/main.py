#!/usr/bin/env python3
"""JSON-lines sidecar for the Threads adapter.

Protocol (one JSON object per stdin line, one JSON object per stdout line):

    login  -> {"action": "login", "credentials": {...}}
    verify -> {"action": "verify", "session": {"accountId": "...", "material": {...}}}
    post   -> {"action": "post", "session": {...}, "post": {"text": "...", "media": [...]}}

Every reply is either ``{"ok": true, ...}`` or
``{"ok": false, "error": {"kind": "...", "message": "..."}}`` where ``kind`` is
one of auth, verification, rate-limit, rejected, unsupported, transport.

The sidecar never writes credentials to stdout/stderr: threads-api chatter is
redirected to an in-memory sink and only the JSON reply is emitted.
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import logging
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import uuid
from contextlib import redirect_stdout
from datetime import datetime, timezone
from typing import Any, Iterable

# threads-api reads LOG_LEVEL in ThreadsAPI.__init__; keep it quiet so tokens
# and request bodies cannot leak through DEBUG logging.
os.environ["LOG_LEVEL"] = "WARNING"
logging.getLogger("ThreadsAPILogger").setLevel(logging.WARNING)

ERROR_KINDS = frozenset(
    {"auth", "verification", "rate-limit", "rejected", "unsupported", "transport"}
)
IMAGE_EXTENSIONS = frozenset({"jpg", "jpeg", "png", "webp", "heic"})
SECRET_KEYS = frozenset(
    {"password", "sessionid", "session", "token", "cookies", "cookies_str", "authorization"}
)


class SidecarError(Exception):
    """A typed failure that is safe to serialize back to the caller."""

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind if kind in ERROR_KINDS else "transport"
        self.message = message


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _secret_values(*sources: Any) -> tuple[str, ...]:
    values: list[str] = []
    for source in sources:
        if not isinstance(source, dict):
            continue
        for key, value in source.items():
            if isinstance(value, str) and value and key in SECRET_KEYS:
                values.append(value)
    return tuple(values)


def _redact(message: object, secrets: Iterable[str]) -> str:
    text = str(message)
    for secret in secrets:
        if len(secret) >= 4:
            text = text.replace(secret, "[redacted]")
    text = " ".join(text.split())
    return text[:500] if text else "sidecar operation failed"


def _map_exception(
    exc: BaseException, default_kind: str, secrets: Iterable[str]
) -> SidecarError:
    message = _redact(exc, secrets)
    lowered = message.lower()
    if any(
        term in lowered
        for term in ("rate limit", "rate-limit", "429", "too many requests", "try again later")
    ):
        kind = "rate-limit"
    elif any(
        term in lowered
        for term in (
            "logged out",
            "login required",
            "login_required",
            "challenge_required",
            "unauthorized",
            "not logged in",
            "authentication",
        )
    ):
        kind = "auth"
    elif any(
        term in lowered
        for term in ("timed out", "timeout", "connection", "network", "temporarily unavailable")
    ):
        kind = "transport"
    else:
        kind = default_kind
    return SidecarError(kind, message)


def _threads_api_class() -> Any:
    try:
        from threads_api.src.threads_api import ThreadsAPI
    except Exception as exc:  # missing package or transitive import
        raise SidecarError(
            "transport", "threads-api is not installed in the sidecar environment"
        ) from exc
    return ThreadsAPI


def _credentials(request: dict[str, Any]) -> dict[str, str]:
    raw = request.get("credentials")
    if not isinstance(raw, dict) or not raw:
        raise SidecarError("auth", "login requires credentials")
    credentials = {
        key: value
        for key, value in raw.items()
        if isinstance(key, str) and isinstance(value, str) and value
    }
    if not credentials:
        raise SidecarError("auth", "login requires non-empty string credentials")
    return credentials


def _session(request: dict[str, Any], kind: str) -> tuple[str, dict[str, str]]:
    raw = request.get("session")
    if not isinstance(raw, dict):
        raise SidecarError(kind, "request requires a session")
    account_id = raw.get("accountId")
    material = raw.get("material")
    if not isinstance(account_id, str) or not account_id:
        raise SidecarError(kind, "session is missing accountId")
    if not isinstance(material, dict):
        raise SidecarError(kind, "session is missing material")
    clean = {
        key: value
        for key, value in material.items()
        if isinstance(key, str) and isinstance(value, str)
    }
    if not clean:
        raise SidecarError(kind, "session material is empty")
    return account_id, clean


def _post_input(request: dict[str, Any]) -> tuple[str, list[dict[str, str]]]:
    raw = request.get("post")
    if not isinstance(raw, dict):
        raise SidecarError("rejected", "post requires a post object")
    text = raw.get("text")
    if text is not None and not isinstance(text, str):
        raise SidecarError("rejected", "post text must be a string")
    media = raw.get("media")
    if media is None:
        media = []
    if not isinstance(media, list):
        raise SidecarError("unsupported", "post media must be a list")
    entries: list[dict[str, str]] = []
    for item in media:
        if not isinstance(item, dict):
            raise SidecarError("unsupported", "each media item must be an object")
        path = item.get("path")
        if not isinstance(path, str) or not path:
            raise SidecarError("unsupported", "each media item requires a path")
        mime = item.get("mime")
        if mime is not None and not isinstance(mime, str):
            raise SidecarError("unsupported", "media mime must be a string")
        entries.append({"path": path, "mime": mime or ""})
    if not (isinstance(text, str) and text.strip()) and not entries:
        raise SidecarError("rejected", "Threads post requires text or media")
    return (text or ""), entries


def _extension(path: str) -> str:
    return os.path.splitext(path)[1].lower().lstrip(".")


def _user_id_from_sessionid(sessionid: str) -> str | None:
    match = re.match(r"^(\d+)", sessionid)
    return match.group(1) if match else None


def _build_igt_token(sessionid: str, user_id: str) -> str:
    # instagrapi/threads-api use a base64 JSON blob as the IGT:2 token.
    payload = {
        "ds_user_id": str(user_id),
        "sessionid": sessionid,
        "should_use_header_over_cookies": True,
    }
    encoded = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return base64.b64encode(encoded).decode("ascii")


def _auth_headers(token: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer IGT:2:{token}",
        "User-Agent": "Barcelona 289.0.0.77.109 Android",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
    }


def _restore_api(account_id: str, material: dict[str, str]) -> Any:
    ThreadsAPI = _threads_api_class()
    token = material.get("token")
    user_id = material.get("userId") or account_id
    if not token or not user_id:
        raise SidecarError("auth", "Threads session material is incomplete")
    try:
        numeric_user_id: Any = int(user_id)
    except (TypeError, ValueError):
        numeric_user_id = user_id
    with redirect_stdout(io.StringIO()):
        api = ThreadsAPI(settings_path=None)
    api.token = token
    api.user_id = numeric_user_id
    api.username = material.get("username") or ""
    api.auth_headers = _auth_headers(token)
    api.is_logged_in = True
    return api


async def _close_api(api: Any) -> None:
    try:
        with redirect_stdout(io.StringIO()):
            await api.close_gracefully()
    except Exception:
        pass


async def _login_with_password(
    username: str, password: str, credentials: dict[str, str]
) -> dict[str, Any]:
    ThreadsAPI = _threads_api_class()
    secrets = _secret_values(credentials)
    api: Any = None
    try:
        with redirect_stdout(io.StringIO()):
            api = ThreadsAPI(settings_path=None)
            ok = await api.login(username, password)
        if not ok or not api.token:
            raise SidecarError("auth", "Threads rejected the username/password login")
        user_id = api.user_id
        token = api.token
        handle = getattr(api, "username", None) or username
    except SidecarError:
        raise
    except Exception as exc:
        raise _map_exception(exc, "auth", secrets) from exc
    finally:
        if api is not None:
            await _close_api(api)
    if user_id is None:
        raise SidecarError("auth", "Threads login did not return an account id")
    material = {
        "token": str(token),
        "userId": str(user_id),
        "username": str(handle),
    }
    return {"accountId": str(user_id), "material": material}


def _login_with_cookies(
    credentials: dict[str, str], sessionid: str, username: str
) -> dict[str, Any]:
    user_id = (
        credentials.get("userId")
        or credentials.get("user_id")
        or credentials.get("ds_user_id")
        or _user_id_from_sessionid(sessionid)
    )
    if not user_id:
        raise SidecarError(
            "auth",
            "sessionid login requires ds_user_id when the sessionid does not embed it",
        )
    token = _build_igt_token(sessionid, str(user_id))
    material = {"token": token, "userId": str(user_id)}
    if username:
        material["username"] = username
    return {"accountId": str(user_id), "material": material}


def _http_json(url: str, token: str, *, timeout: int = 30) -> dict[str, Any]:
    headers = _auth_headers(token)
    req = urllib.request.Request(url, headers=headers, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as response:
        body = response.read().decode("utf-8")
    value = json.loads(body)
    if not isinstance(value, dict):
        raise SidecarError("verification", "Threads returned a non-object response")
    return value


def _cookie_verify(account_id: str, material: dict[str, Any]) -> dict[str, Any]:
    token = material.get("token")
    if not isinstance(token, str) or not token:
        raise SidecarError("auth", "session has no IGT token")
    user_id = str(material.get("userId") or account_id)
    value = _http_json(f"https://i.instagram.com/api/v1/users/{user_id}/info/", token)
    user = value.get("user")
    if not isinstance(user, dict):
        raise SidecarError("verification", "Threads user info returned no user")
    handle = user.get("username")
    if not isinstance(handle, str) or not handle:
        raise SidecarError("verification", "Threads user info returned no username")
    return {"ok": True, "account": {"accountId": str(user.get("pk") or user_id), "handle": handle}}


def _cookie_post(account_id: str, material: dict[str, Any], post: dict[str, Any]) -> dict[str, Any]:
    token = material.get("token")
    if not isinstance(token, str) or not token:
        raise SidecarError("auth", "session has no IGT token")
    user_id = str(material.get("userId") or account_id)
    text = post.get("text")
    if not isinstance(text, str) or not text.strip():
        raise SidecarError("rejected", "text post requires non-empty text")
    if post.get("media"):
        raise SidecarError("unsupported", "cookie-session image posts are not implemented yet")
    payload = {
        "text_post_app_info": {"reply_control": 0},
        "timezone_offset": str(-time.timezone if time.timezone else 0),
        "source_type": "4",
        "caption": text,
        "_uid": user_id,
        "device_id": f"android-{uuid.uuid4().hex}",
        "upload_id": int(time.time()),
        "device": {
            "manufacturer": "Google",
            "model": "Pixel 6",
            "android_version": 33,
            "android_release": "13",
            "os_type": "android",
            "app_version": "289.0.0.77.109",
            "software_version": "289.0.0.77.109",
        },
        "publish_mode": "text_post",
    }
    encoded = urllib.parse.quote(json.dumps(payload, separators=(",", ":")), safe="!~*'()")
    body = f"signed_body=SIGNATURE.{encoded}".encode("utf-8")
    headers = _auth_headers(token)
    headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
    req = urllib.request.Request(
        "https://i.instagram.com/api/v1/media/configure_text_only_post/",
        data=body,
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as response:
        value = json.loads(response.read().decode("utf-8"))
    media = value.get("media") if isinstance(value, dict) else None
    if not isinstance(media, dict):
        raise SidecarError("rejected", "Threads create post returned no media")
    media_id = media.get("pk") or media.get("id")
    code = media.get("code")
    return {
        "ok": True,
        "receipt": {
            "remoteId": str(media_id or code or ""),
            "url": f"https://www.threads.com/@{material.get('username', 'me')}/post/{code}" if code else "https://www.threads.com/",
            "publishedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
    }


async def _handle_login(request: dict[str, Any]) -> dict[str, Any]:
    credentials = _credentials(request)
    username = (
        credentials.get("username")
        or credentials.get("identifier")
        or credentials.get("user")
        or ""
    ).strip()
    password = credentials.get("password") or ""
    sessionid = (credentials.get("sessionid") or credentials.get("session") or "").strip()

    if username and password:
        session = await _login_with_password(username, password, credentials)
    elif sessionid:
        session = _login_with_cookies(credentials, sessionid, username)
    else:
        raise SidecarError(
            "auth", "provide username/password or a sessionid cookie with ds_user_id"
        )
    return {"ok": True, "session": session}


async def _handle_verify(request: dict[str, Any]) -> dict[str, Any]:
    account_id, material = _session(request, "verification")
    if material.get("token"):
        return _cookie_verify(account_id, material)
    secrets = _secret_values(material)
    api: Any = None
    try:
        api = _restore_api(account_id, material)
        with redirect_stdout(io.StringIO()):
            if api.username:
                user_id = await api.get_user_id_from_username(api.username)
            else:
                user_id = api.user_id or account_id
            # The profile read is the verification; an empty thread list is not
            # a valid reason to fail a cookie session.
            profile = await api.get_user_profile(str(user_id))
    except SidecarError:
        raise
    except Exception as exc:
        raise _map_exception(exc, "verification", secrets) from exc
    finally:
        if api is not None:
            await _close_api(api)

    handle = getattr(profile, "username", None)
    if not handle:
        raise SidecarError("verification", "Threads profile did not include a handle")
    profile_id = getattr(profile, "pk", None) or user_id or account_id
    account: dict[str, str] = {"accountId": str(profile_id), "handle": str(handle)}
    display_name = getattr(profile, "full_name", None)
    if display_name:
        account["displayName"] = str(display_name)
    return {"ok": True, "account": account}


async def _handle_post(request: dict[str, Any]) -> dict[str, Any]:
    account_id, material = _session(request, "auth")
    if material.get("token"):
        post = _record(request.get("post") or {}, "post")
        return _cookie_post(account_id, material, post)
    text, media = _post_input(request)
    secrets = _secret_values(material)

    image_paths: list[str] = []
    for entry in media:
        path = entry["path"]
        mime = entry["mime"]
        if not os.path.isfile(path):
            raise SidecarError("rejected", f"media file does not exist: {os.path.basename(path)}")
        if mime and not mime.startswith("image/"):
            raise SidecarError("unsupported", "Threads supports image media only")
        if not mime and _extension(path) not in IMAGE_EXTENSIONS:
            raise SidecarError("unsupported", "Threads supports image media only")
        image_paths.append(path)
    if len(image_paths) > 10:
        raise SidecarError("unsupported", "Threads accepts at most 10 images per post")

    api: Any = None
    try:
        api = _restore_api(account_id, material)
        with redirect_stdout(io.StringIO()):
            if not image_paths:
                result = await api.post(caption=text)
            elif len(image_paths) == 1:
                result = await api.post(caption=text, image_path=image_paths[0])
            else:
                result = await api.post(caption=text, image_path=image_paths)
    except SidecarError:
        raise
    except Exception as exc:
        raise _map_exception(exc, "rejected", secrets) from exc
    finally:
        if api is not None:
            await _close_api(api)

    media_obj = getattr(result, "media", None)
    remote_id = None
    if media_obj is not None:
        remote_id = (
            getattr(media_obj, "pk", None)
            or getattr(media_obj, "id", None)
            or getattr(media_obj, "code", None)
        )
    if not remote_id:
        raise SidecarError("rejected", "Threads did not return a post identifier")

    code = getattr(media_obj, "code", None) if media_obj is not None else None
    receipt: dict[str, str] = {
        "remoteId": str(remote_id),
        "publishedAt": _now_iso(),
    }
    if code:
        receipt["url"] = f"https://www.threads.net/t/{code}"
    return {"ok": True, "receipt": receipt}


async def _dispatch(request: dict[str, Any]) -> dict[str, Any]:
    action = request.get("action")
    if action == "login":
        return await _handle_login(request)
    if action == "verify":
        return await _handle_verify(request)
    if action == "post":
        return await _handle_post(request)
    raise SidecarError("unsupported", f"unsupported action: {action!r}")


def _respond(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def main() -> None:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise SidecarError("unsupported", "request must be a JSON object")
            response = asyncio.run(_dispatch(request))
        except json.JSONDecodeError:
            response = {
                "ok": False,
                "error": {"kind": "unsupported", "message": "request is not valid JSON"},
            }
        except SidecarError as exc:
            response = {"ok": False, "error": {"kind": exc.kind, "message": exc.message}}
        except Exception:
            response = {
                "ok": False,
                "error": {"kind": "transport", "message": "unexpected sidecar failure"},
            }
        _respond(response)


if __name__ == "__main__":
    main()
