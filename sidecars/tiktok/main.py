#!/usr/bin/env python3
"""JSON-lines sidecar for the TikTok adapter (tiktok-uploader 1.2.0).

Protocol (one JSON object per stdin line, one JSON object per stdout line):

    login  -> {"action": "login", "credentials": {...}}
    verify -> {"action": "verify", "session": {"accountId": "...", "material": {...}}}
    post   -> {"action": "post", "session": {...}, "post": {"text": "...", "media": [...]}}

Replies are ``{"ok": true, ...}`` or
``{"ok": false, "error": {"kind": "...", "message": "..."}}`` with kind one of
auth, verification, rate-limit, rejected, unsupported, transport.

tiktok-uploader prints cookie dictionaries from ``auth.py``. All library calls
run under ``redirect_stdout`` and the captured text is discarded, so cookies
never reach this process's stdout or stderr logs.
"""

from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import sys
import uuid
from contextlib import redirect_stdout
from datetime import datetime, timezone
from typing import Any, Iterable

ERROR_KINDS = frozenset(
    {"auth", "verification", "rate-limit", "rejected", "unsupported", "transport"}
)
SECRET_KEYS = frozenset(
    {"password", "sessionid", "session", "token", "cookies", "cookies_str", "authorization"}
)
VIDEO_EXTENSIONS = frozenset(
    {"mp4", "mov", "avi", "wmv", "flv", "webm", "mkv", "m4v", "3gp", "3g2", "gif"}
)

PROFILE_LINK_JS = """
() => {
  const selectors = [
    '[data-e2e="profile-icon"]',
    'a[data-e2e*="profile"]',
    'a[aria-label*="Profile" i]'
  ];
  for (const selector of selectors) {
    const el = document.querySelector(selector);
    if (!el) continue;
    const anchor = el.closest('a') || (el.tagName === 'A' ? el : null);
    const href = anchor && anchor.getAttribute('href');
    if (href && href.startsWith('/@')) return href;
  }
  return null;
}
"""

UNIVERSAL_DATA_JS = """
() => {
  const el = document.querySelector('script#__UNIVERSAL_DATA_FOR_REHYDRATION__');
  if (!el || !el.textContent) return null;
  try {
    const parsed = JSON.parse(el.textContent);
    const scope = parsed.__DEFAULT_SCOPE__ || parsed.defaultScope || {};
    const detail = scope['webapp.user-detail'];
    const user = detail && detail.userInfo && detail.userInfo.user;
    if (!user) return null;
    return {
      id: user.id === undefined || user.id === null ? null : String(user.id),
      handle: user.uniqueId || null
    };
  } catch (err) {
    return null;
  }
}
"""

VIDEO_LINK_JS = """
() => {
  const anchor = document.querySelector('a[href*="/video/"]');
  return anchor ? anchor.getAttribute('href') : null;
}
"""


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
    if type(exc).__name__ == "InsufficientAuth":
        return SidecarError("auth", "TikTok rejected the supplied cookies or sessionid")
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
            "insufficientauth",
            "redirected to",
            "not authenticated",
            "login",
            "sessionid",
            "cookie",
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


def _uploader_class() -> Any:
    try:
        from tiktok_uploader.upload import TikTokUploader
    except Exception as exc:  # missing package or playwright browser tooling
        raise SidecarError(
            "transport", "tiktok-uploader is not installed in the sidecar environment"
        ) from exc
    logging.getLogger("tiktok_uploader").setLevel(logging.CRITICAL)
    return TikTokUploader


def _as_bool(value: str | None, default: bool = True) -> bool:
    if value is None:
        return default
    return value.strip().lower() not in {"0", "false", "no", "off"}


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


def _post_input(request: dict[str, Any]) -> tuple[str, str]:
    raw = request.get("post")
    if not isinstance(raw, dict):
        raise SidecarError("rejected", "post requires a post object")
    text = raw.get("text")
    if not isinstance(text, str) or not text.strip():
        raise SidecarError("rejected", "TikTok requires a non-empty description")
    media = raw.get("media")
    if not isinstance(media, list) or len(media) != 1:
        raise SidecarError("unsupported", "TikTok requires exactly one video path")
    item = media[0]
    if not isinstance(item, dict):
        raise SidecarError("unsupported", "video media must be an object")
    path = item.get("path")
    mime = item.get("mime")
    if not isinstance(path, str) or not path:
        raise SidecarError("rejected", "video media requires a path")
    if not os.path.isfile(path):
        raise SidecarError("rejected", f"video file does not exist: {os.path.basename(path)}")
    if isinstance(mime, str) and mime and not mime.startswith("video/"):
        raise SidecarError("unsupported", "TikTok accepts one video file, not other media")
    extension = os.path.splitext(path)[1].lower().lstrip(".")
    if extension not in VIDEO_EXTENSIONS:
        raise SidecarError("unsupported", "TikTok accepts one video file, not other media")
    return text, path


def _auth_material(credentials: dict[str, str]) -> dict[str, str]:
    material: dict[str, str] = {}
    sessionid = credentials.get("sessionid") or credentials.get("session")
    if sessionid:
        material["sessionid"] = sessionid

    cookies = credentials.get("cookies")
    if cookies:
        if os.path.isfile(cookies):
            material["cookiesPath"] = cookies
        elif "\t" in cookies or "\n" in cookies:
            material["cookies"] = cookies
        else:
            material["cookiesPath"] = cookies

    cookies_text = credentials.get("cookies_str") or credentials.get("cookiesStr")
    if cookies_text:
        material["cookies"] = cookies_text

    cookies_list = credentials.get("cookiesList") or credentials.get("cookies_list")
    if cookies_list:
        material["cookiesList"] = cookies_list

    for option in ("headless", "browser"):
        value = credentials.get(option)
        if value:
            material[option] = value

    if not any(
        key in material for key in ("sessionid", "cookies", "cookiesPath", "cookiesList")
    ):
        raise SidecarError("auth", "TikTok requires a sessionid or cookies")
    return material


def _fingerprint(material: dict[str, str]) -> str:
    encoded = json.dumps(material, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return "tt_" + hashlib.sha256(encoded).hexdigest()[:16]


def _make_uploader(material: dict[str, str], secrets: Iterable[str]) -> Any:
    TikTokUploader = _uploader_class()
    kwargs: dict[str, Any] = {
        "headless": _as_bool(material.get("headless"), default=True),
        "browser": material.get("browser") or "chromium",
    }
    if material.get("sessionid"):
        kwargs["sessionid"] = material["sessionid"]
    if material.get("cookiesPath"):
        kwargs["cookies"] = material["cookiesPath"]
    if material.get("cookies"):
        kwargs["cookies_str"] = material["cookies"]
    if material.get("cookiesList"):
        try:
            parsed = json.loads(material["cookiesList"])
        except json.JSONDecodeError as exc:
            raise SidecarError("auth", "cookiesList must be a JSON array") from exc
        if not isinstance(parsed, list):
            raise SidecarError("auth", "cookiesList must be a JSON array")
        kwargs["cookies_list"] = parsed
    try:
        with redirect_stdout(io.StringIO()):
            return TikTokUploader(**kwargs)
    except SidecarError:
        raise
    except Exception as exc:
        raise _map_exception(exc, "auth", secrets) from exc


def _handle_from_href(href: str | None) -> str | None:
    if not isinstance(href, str):
        return None
    match = re.search(r"/@([A-Za-z0-9._-]+)", href)
    return match.group(1) if match else None


def _read_account(page: Any, fallback_account_id: str) -> dict[str, str]:
    handle: str | None = None
    profile_id: str | None = None
    failure: Exception | None = None

    try:
        with redirect_stdout(io.StringIO()):
            profile_href = page.evaluate(PROFILE_LINK_JS)
            detail = page.evaluate(UNIVERSAL_DATA_JS)
        handle = _handle_from_href(profile_href)
        if isinstance(detail, dict):
            raw_id = detail.get("id")
            raw_handle = detail.get("handle")
            if isinstance(raw_id, str) and raw_id:
                profile_id = raw_id
            if isinstance(raw_handle, str) and raw_handle:
                handle = handle or raw_handle

        if not handle:
            with redirect_stdout(io.StringIO()):
                page.goto(
                    "https://www.tiktok.com/profile",
                    wait_until="domcontentloaded",
                    timeout=45_000,
                )
            current_url = page.url or ""
            if "login" in current_url:
                raise SidecarError("auth", "TikTok session is not authenticated")
            handle = _handle_from_href(current_url)
            if not handle:
                with redirect_stdout(io.StringIO()):
                    detail = page.evaluate(UNIVERSAL_DATA_JS)
                if isinstance(detail, dict):
                    raw_id = detail.get("id")
                    raw_handle = detail.get("handle")
                    if isinstance(raw_id, str) and raw_id:
                        profile_id = raw_id
                    if isinstance(raw_handle, str) and raw_handle:
                        handle = raw_handle
    except SidecarError:
        raise
    except Exception as exc:
        failure = exc

    if not handle:
        if failure is not None:
            raise _map_exception(failure, "verification", ())
        raise SidecarError(
            "verification", "could not determine the authenticated TikTok handle"
        )
    return {
        "accountId": profile_id or fallback_account_id or handle,
        "handle": handle,
    }


def _receipt(uploader: Any) -> dict[str, str]:
    url: str | None = None
    remote_id: str | None = None

    page = getattr(uploader, "_page", None)
    if page is not None:
        try:
            with redirect_stdout(io.StringIO()):
                href = page.evaluate(VIDEO_LINK_JS)
            if isinstance(href, str) and "/video/" in href:
                url = href if href.startswith("http") else f"https://www.tiktok.com{href}"
                match = re.search(r"/video/(\d+)", url)
                if match:
                    remote_id = match.group(1)
        except Exception:
            pass

        if remote_id is None:
            try:
                with redirect_stdout(io.StringIO()):
                    page.goto(
                        "https://www.tiktok.com/profile",
                        wait_until="domcontentloaded",
                        timeout=45_000,
                    )
                    href = page.evaluate(VIDEO_LINK_JS)
                if isinstance(href, str) and "/video/" in href:
                    url = href if href.startswith("http") else f"https://www.tiktok.com{href}"
                    match = re.search(r"/video/(\d+)", url)
                    if match:
                        remote_id = match.group(1)
            except Exception:
                pass

    if not remote_id:
        # tiktok-uploader 1.2.0 only reports success/failure, not the video id.
        remote_id = "local-" + uuid.uuid4().hex

    receipt: dict[str, str] = {"remoteId": remote_id, "publishedAt": _now_iso()}
    if url:
        receipt["url"] = url
    return receipt


def _handle_login(request: dict[str, Any]) -> dict[str, Any]:
    credentials = _credentials(request)
    material = _auth_material(credentials)
    secrets = _secret_values(credentials, material)
    uploader = _make_uploader(material, secrets)
    with redirect_stdout(io.StringIO()):
        try:
            uploader.close()
        except Exception:
            pass
    account_id = (
        credentials.get("accountId")
        or credentials.get("userId")
        or credentials.get("username")
        or _fingerprint(material)
    )
    return {
        "ok": True,
        "session": {"accountId": account_id, "material": material},
    }


def _handle_verify(request: dict[str, Any]) -> dict[str, Any]:
    account_id, material = _session(request, "verification")
    secrets = _secret_values(material)
    uploader = _make_uploader(material, secrets)
    try:
        with redirect_stdout(io.StringIO()):
            page = uploader.page
        account = _read_account(page, account_id)
        return {"ok": True, "account": account}
    except SidecarError:
        raise
    except Exception as exc:
        raise _map_exception(exc, "verification", secrets) from exc
    finally:
        with redirect_stdout(io.StringIO()):
            try:
                uploader.close()
            except Exception:
                pass


def _handle_post(request: dict[str, Any]) -> dict[str, Any]:
    account_id, material = _session(request, "auth")
    text, video_path = _post_input(request)
    secrets = _secret_values(material)
    uploader = _make_uploader(material, secrets)
    try:
        with redirect_stdout(io.StringIO()):
            success = uploader.upload_video(video_path, description=text)
        if success is not True:
            raise SidecarError(
                "rejected", "TikTok rejected the upload or could not publish the video"
            )
        return {"ok": True, "receipt": _receipt(uploader)}
    except SidecarError:
        raise
    except Exception as exc:
        raise _map_exception(exc, "rejected", secrets) from exc
    finally:
        with redirect_stdout(io.StringIO()):
            try:
                uploader.close()
            except Exception:
                pass


def _dispatch(request: dict[str, Any]) -> dict[str, Any]:
    action = request.get("action")
    if action == "login":
        return _handle_login(request)
    if action == "verify":
        return _handle_verify(request)
    if action == "post":
        return _handle_post(request)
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
            response = _dispatch(request)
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
