#!/usr/bin/env python3
"""JSON-lines sidecar for the social-medium Instagram adapter.

Protocol: one JSON request per stdin line, one JSON response per stdout line.

Requests
--------
{"op": "login", "credentials": {"username": "...", "password": "...",
                                "session": "/path/to/settings.json",
                                "cookies": "/path/to/cookies.json"}}
{"op": "verify", "session": {"accountId": "...", "material": {"settings": "..."}}}
{"op": "post", "session": {...}, "input": {"text": "...",
                                          "media": [{"path": "...", "mime": "image/jpeg"}]}}

Responses
---------
{"ok": true, "session": {"accountId": "...", "material": {"settings": "..."}}}
{"ok": true, "account": {"accountId": "...", "handle": "..."}}
{"ok": true, "receipt": {"remoteId": "...", "url": "...", "publishedAt": "..."}}
{"ok": false, "error": {"kind": "auth", "message": "..."}}

This process never writes credentials, cookies, or session material to logs.
It only emits JSON responses on stdout; diagnostics are deliberately suppressed.
"""

from __future__ import annotations

import json
import mimetypes
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ERROR_KINDS = frozenset(
    {"auth", "verification", "rate-limit", "unsupported", "transport", "rejected"}
)

# instagrapi raises a large family of exceptions. Classify by class name so the
# sidecar can start (and report a useful error) even when instagrapi is absent.
_AUTH_EXCEPTIONS = frozenset(
    {
        "LoginRequired",
        "BadPassword",
        "TwoFactorRequired",
        "ChallengeRequired",
        "ChallengeSelfieCaptcha",
        "SelectContactPointRecovery",
        "RecaptchaChallengeForm",
        "ConsentRequired",
        "UserInactive",
        "AccountSuspended",
    }
)
_RATE_LIMIT_EXCEPTIONS = frozenset(
    {
        "RateLimitError",
        "PleaseWaitFewMinutes",
        "ClientThrottledError",
        "RateLimit",
        "RequestLimitError",
    }
)
_UNSUPPORTED_EXCEPTIONS = frozenset(
    {
        "UnsupportedError",
        "UnsupportedRequest",
        "MediaTypeNotSupported",
    }
)
_REJECTED_EXCEPTIONS = frozenset(
    {
        "ClientError",
        "MediaError",
        "MediaNotFound",
        "MediaConfigureError",
        "MediaConfigureTimelineError",
        "MediaConfigureToIgtvError",
        "PhotoNotUpload",
        "VideoNotUpload",
        "AlbumNotDownload",
        "InvalidMedia",
    }
)


class SidecarError(Exception):
    """A protocol-level error with a SocialMediumError-compatible kind."""

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind if kind in ERROR_KINDS else "transport"
        self.message = str(message)


def _load_client_class() -> Any:
    """Import instagrapi lazily so protocol errors stay JSON even without it."""
    try:
        from instagrapi import Client  # type: ignore[import-not-found]
    except ImportError as exc:  # pragma: no cover - environment dependent
        raise SidecarError(
            "unsupported",
            "instagrapi is not installed; run "
            "`pip install -r sidecars/instagram/requirements.txt`",
        ) from exc
    return Client


def _as_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    return str(value).strip()


def _as_record(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _now_iso() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="seconds")
        .replace("+00:00", "Z")
    )


def _classify(exc: BaseException) -> str:
    name = type(exc).__name__
    if name in _AUTH_EXCEPTIONS:
        return "auth"
    if name in _RATE_LIMIT_EXCEPTIONS:
        return "rate-limit"
    if name in _UNSUPPORTED_EXCEPTIONS:
        return "unsupported"
    if name in _REJECTED_EXCEPTIONS:
        return "rejected"
    return "transport"


def _redact(text: Any, secrets: tuple[str, ...] = ()) -> str:
    message = str(text)
    for secret in secrets:
        if secret and len(secret) >= 4:
            message = message.replace(secret, "[redacted]")
    return message


def _translate(exc: BaseException, secrets: tuple[str, ...] = ()) -> SidecarError:
    if isinstance(exc, SidecarError):
        return exc
    message = _redact(exc, secrets) or type(exc).__name__
    return SidecarError(_classify(exc), message)


def _read_json_file(path_value: Any, label: str) -> Any:
    path = Path(_as_text(path_value)).expanduser()
    if not path.is_file():
        raise SidecarError("rejected", f"{label} file was not found")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise SidecarError("rejected", f"{label} file is not readable JSON") from exc


def _read_cookies_file(path_value: Any) -> Any:
    path = Path(_as_text(path_value)).expanduser()
    if not path.is_file():
        raise SidecarError("rejected", "cookies file was not found")
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise SidecarError("rejected", "cookies file could not be read") from exc
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        # Netscape cookies.txt is a legitimate fallback.
        return text


def _extract_sessionid(cookies: Any) -> str:
    """Pull a sessionid from a JSON cookie jar, Playwright list, or cookies.txt."""
    if isinstance(cookies, dict):
        for key in ("sessionid", "sessionId", "session_id"):
            value = cookies.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        for value in cookies.values():
            if isinstance(value, str) and value.startswith("sessionid="):
                candidate = value.split("=", 1)[1].strip()
                if candidate:
                    return candidate
        return ""

    if isinstance(cookies, list):
        for item in cookies:
            record = _as_record(item)
            if _as_text(record.get("name")) == "sessionid":
                value = record.get("value")
                if isinstance(value, str) and value.strip():
                    return value.strip()
        return ""

    if isinstance(cookies, str):
        for line in cookies.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            parts = stripped.split("\t")
            if len(parts) >= 7 and parts[5] == "sessionid" and parts[6].strip():
                return parts[6].strip()
    return ""


def _field(obj: Any, name: str) -> Any:
    if isinstance(obj, dict):
        return obj.get(name)
    return getattr(obj, name, None)


def _account_id(info: Any) -> str:
    for key in ("pk", "user_id", "id"):
        value = _field(info, key)
        if value is not None and str(value).strip():
            return str(value).strip()
    return ""


def _account_handle(info: Any) -> str:
    return _as_text(_field(info, "username"))


def _material_for(client: Any) -> dict[str, str]:
    try:
        settings = client.get_settings()
    except Exception as exc:  # noqa: BLE001 - translated with a stable kind
        raise _translate(exc) from None
    if not isinstance(settings, dict):
        raise SidecarError("transport", "Instagram returned invalid session settings")
    try:
        serialized = json.dumps(settings, ensure_ascii=False, sort_keys=True)
    except (TypeError, ValueError) as exc:
        raise SidecarError(
            "transport", "Instagram session settings are not serializable"
        ) from exc
    return {"settings": serialized}


def _restore_client(session: Any) -> Any:
    material = _as_record(_as_record(session).get("material"))
    raw = material.get("settings")
    if not raw:
        raise SidecarError("auth", "session material is missing Instagram settings")
    try:
        settings = json.loads(raw) if isinstance(raw, str) else raw
    except json.JSONDecodeError as exc:
        raise SidecarError("auth", "session material is not valid JSON") from exc
    if not isinstance(settings, dict):
        raise SidecarError("auth", "session material must be a JSON object")

    Client = _load_client_class()
    client = Client()
    try:
        client.set_settings(settings)
    except Exception as exc:  # noqa: BLE001 - translated with a stable kind
        raise _translate(exc) from None
    return client


def _handle_login(credentials: Any) -> dict[str, Any]:
    record = _as_record(credentials)
    username = _as_text(record.get("username"))
    password = record.get("password") if isinstance(record.get("password"), str) else ""
    session_file = _as_text(
        record.get("session") or record.get("sessionFile") or record.get("settings")
    )
    cookies_file = _as_text(record.get("cookies") or record.get("cookieFile"))

    if not username and not (session_file or cookies_file):
        raise SidecarError(
            "auth", "login requires username/password or a session/cookies file"
        )
    if username and not password and not (session_file or cookies_file):
        raise SidecarError(
            "auth", "login requires a password, a session file, or a cookies file"
        )

    secrets: list[str] = [password] if password else []
    Client = _load_client_class()
    client = Client()
    info: Any = None
    last_error: BaseException | None = None

    if session_file:
        try:
            settings = _read_json_file(session_file, "Instagram session")
            if not isinstance(settings, dict):
                raise SidecarError(
                    "rejected", "Instagram session file must contain a JSON object"
                )
            client.set_settings(settings)
            info = client.account_info()
        except SidecarError:
            raise
        except Exception as exc:  # noqa: BLE001 - invalid cached session, maybe re-login
            last_error = exc
            info = None

    if info is None and cookies_file:
        try:
            cookies = _read_cookies_file(cookies_file)
            sessionid = _extract_sessionid(cookies)
            if not sessionid:
                raise SidecarError(
                    "auth", "cookies file does not contain an Instagram sessionid"
                )
            secrets.append(sessionid)
            client = Client()
            client.login_by_sessionid(sessionid)
            info = client.account_info()
        except SidecarError:
            raise
        except Exception as exc:  # noqa: BLE001 - stale cookies, maybe re-login
            last_error = exc
            info = None

    if info is None:
        if not (username and password):
            if last_error is not None:
                raise _translate(last_error, tuple(secrets)) from None
            raise SidecarError(
                "auth",
                "the stored Instagram session is no longer valid; provide a "
                "password, session file, or cookies file",
            )
        client = Client()
        try:
            client.login(username, password)
            info = client.account_info()
        except Exception as exc:  # noqa: BLE001 - translated to auth/rate-limit/etc.
            raise _translate(exc, tuple(secrets)) from None

    account_id = _account_id(info)
    if not account_id:
        raise SidecarError("verification", "Instagram did not return an account id")

    return {
        "ok": True,
        "session": {
            "accountId": account_id,
            "material": _material_for(client),
        },
    }


def _handle_verify(session: Any) -> dict[str, Any]:
    client = _restore_client(session)
    try:
        info = client.account_info()
    except Exception as exc:  # noqa: BLE001 - translated to auth/rate-limit/etc.
        raise _translate(exc) from None

    account_id = _account_id(info) or _as_text(_as_record(session).get("accountId"))
    if not account_id:
        raise SidecarError("verification", "Instagram account id is unavailable")
    return {
        "ok": True,
        "account": {"accountId": account_id, "handle": _account_handle(info)},
    }


def _media_mime(item: dict[str, Any]) -> str:
    mime = _as_text(item.get("mime")).lower()
    if not mime:
        guessed, _ = mimetypes.guess_type(_as_text(item.get("path")))
        mime = (guessed or "").lower()
    return mime


def _media_kind(mime: str, path: str) -> str:
    """Return ``image``, ``video``, or an empty string when unsupported."""
    if not mime:
        guessed, _ = mimetypes.guess_type(path)
        mime = (guessed or "").lower()
    if mime.startswith("image/"):
        return "image"
    if mime.startswith("video/"):
        return "video"
    return ""


def _media_remote_id(media: Any) -> str:
    for key in ("pk", "id"):
        value = _field(media, key)
        if value is not None and str(value).strip():
            return str(value).strip()
    return ""


def _media_code(media: Any) -> str:
    return _as_text(_field(media, "code"))


def _handle_post(session: Any, payload: Any) -> dict[str, Any]:
    record = _as_record(payload)
    media = record.get("media")
    if not isinstance(media, list) or not media:
        raise SidecarError(
            "unsupported", "Instagram posts require at least one media item"
        )
    if _as_text(record.get("scheduleAt")):
        raise SidecarError("unsupported", "scheduled Instagram posts are not supported")

    text = record.get("text")
    caption = text.strip() if isinstance(text, str) else ""

    items: list[tuple[str, str]] = []
    for index, item in enumerate(media):
        entry = _as_record(item)
        path = _as_text(entry.get("path"))
        if not path:
            raise SidecarError("rejected", f"media item {index} is missing a path")
        expanded = str(Path(path).expanduser())
        if not Path(expanded).is_file():
            raise SidecarError("rejected", f"media item {index} file was not found")
        kind = _media_kind(_media_mime(entry), expanded)
        if not kind:
            raise SidecarError(
                "unsupported",
                f"media item {index} is not an image or video (mime must be image/* or video/*)",
            )
        items.append((expanded, kind))

    client = _restore_client(session)
    try:
        if len(items) == 1:
            path, kind = items[0]
            if kind == "image":
                result = client.photo_upload(path, caption=caption)
            else:
                result = client.clip_upload(path, caption=caption)
        else:
            result = client.album_upload(
                [path for path, _ in items], caption=caption
            )
    except Exception as exc:  # noqa: BLE001 - translated to rejected/etc.
        raise _translate(exc) from None

    remote_id = _media_remote_id(result)
    if not remote_id:
        raise SidecarError("transport", "Instagram did not return a media id")
    code = _media_code(result)
    return {
        "ok": True,
        "receipt": {
            "remoteId": remote_id,
            "url": f"https://www.instagram.com/p/{code}/" if code else "",
            "publishedAt": _now_iso(),
        },
    }


def _dispatch(request: Any) -> dict[str, Any]:
    if not isinstance(request, dict):
        raise SidecarError("rejected", "request must be a JSON object")
    op = _as_text(request.get("op"))
    if op == "login":
        return _handle_login(request.get("credentials"))
    if op == "verify":
        return _handle_verify(request.get("session"))
    if op == "post":
        return _handle_post(request.get("session"), request.get("input"))
    raise SidecarError("unsupported", f"unsupported operation: {op or '(missing)'}")


def _failure(exc: BaseException) -> dict[str, Any]:
    translated = _translate(exc)
    return {
        "ok": False,
        "error": {"kind": translated.kind, "message": translated.message},
    }


def main() -> int:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            response = _failure(
                SidecarError("rejected", "request is not valid JSON")
            )
        else:
            try:
                response = _dispatch(request)
            except Exception as exc:  # noqa: BLE001 - every line gets a JSON reply
                response = _failure(exc)
        sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
