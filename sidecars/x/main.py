#!/usr/bin/env python3
"""Line-oriented JSON sidecar for the X (Twitter) adapter.

The TypeScript client in ``src/clients/x/index.ts`` starts this process with
``python3 sidecars/x/main.py`` and exchanges exactly one JSON object per line.
stdout is reserved for protocol responses; anything the library prints is
redirected to stderr so it cannot corrupt the stream.

Protocol
--------
Request (stdin):
  {"op":"login","credentials":{"username":"...","email":"...",
                                "password":"...","cookies_file":"..."}}
  {"op":"verify","session":{"accountId":"...","material":{...}}}
  {"op":"post","session":{...},"input":{"text":"hello world"}}

Success (stdout):
  {"ok":true,"session":{"accountId":"...","material":{...},"expiresAt":"..."}}
  {"ok":true,"account":{"accountId":"...","handle":"..."}}
  {"ok":true,"receipt":{"remoteId":"...","url":"...","publishedAt":"..."}}

Failure (stdout):
  {"ok":false,"error":{"kind":"...","message":"..."}}

Error kinds: ``auth``, ``verification``, ``rate-limit``, ``rejected``,
``unsupported`` and ``transport``.

Credentials
-----------
* ``username`` / ``email``: either can be the first login identifier.
* ``password``: required unless an existing ``cookies_file`` is used.
* ``cookies_file``: optional path to a twikit cookie JSON file. When it exists
  twikit loads it instead of performing a password login and refreshes it after
  a successful login.
* ``totp_secret``: optional, only needed for accounts with 2FA. Interactive
  prompts are impossible over this protocol, so without it a 2FA challenge
  fails with an ``auth`` error.

The returned session material contains the twikit cookie jar as JSON. It is a
secret: this sidecar never prints it, and callers must store it securely. The
``expiresAt`` value is a conservative 30-day hint because twikit does not
expose the server-side cookie lifetime.

Install the pinned client with:
  python3 -m pip install -r sidecars/x/requirements.txt

Uses twikit 2.3.3: Client.login / Client.user / Client.create_tweet.
"""

from __future__ import annotations

import asyncio
import builtins
import json
import os
import sys
from contextlib import redirect_stdout
from datetime import datetime, timedelta, timezone
from typing import Any

try:
    import httpx
except ImportError:  # pragma: no cover - httpx is a twikit dependency
    httpx = None  # type: ignore[assignment]

try:
    from twikit import Client
    from twikit import errors as twikit_errors
except ImportError:  # pragma: no cover - exercised only on a misconfigured host
    Client = None  # type: ignore[assignment]
    twikit_errors = None  # type: ignore[assignment]


# twikit does not expose cookie expiry; this is a safe upper-bound hint only.
_SESSION_TTL = timedelta(days=30)
_MAX_MESSAGE_LENGTH = 500


class SidecarError(Exception):
    """A failure that is safe to serialize to the caller."""

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message


def _require_twikit() -> None:
    if Client is None:
        raise SidecarError(
            'transport',
            'twikit is not installed; run '
            'python3 -m pip install -r sidecars/x/requirements.txt',
        )


def _record(value: Any, what: str, kind: str = 'rejected') -> dict[str, Any]:
    if not isinstance(value, dict):
        raise SidecarError(kind, f'{what} must be a JSON object')
    return value


def _string(
    value: Any,
    what: str,
    *,
    kind: str = 'rejected',
    allow_empty: bool = False,
) -> str:
    if not isinstance(value, str) or (not allow_empty and not value.strip()):
        raise SidecarError(kind, f'{what} must be a non-empty string')
    return value


def _optional_string(value: Any, what: str) -> str | None:
    if value is None:
        return None
    return _string(value, what, kind='auth')


def _iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat().replace('+00:00', 'Z')


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _safe_exception_text(exc: BaseException) -> str:
    """Keep API error text useful but bounded and single-line."""
    text = ' '.join(str(exc).split())[:_MAX_MESSAGE_LENGTH]
    return text


def _error(kind: str, message: str) -> dict[str, Any]:
    return {
        'ok': False,
        'error': {
            'kind': kind,
            'message': message[:_MAX_MESSAGE_LENGTH],
        },
    }


def _client_from_session(session: dict[str, Any]) -> Any:
    """Rebuild a twikit client from the opaque session material."""
    _require_twikit()
    material = _record(
        session.get('material'), 'session.material', kind='verification'
    )
    raw_cookies = _string(
        material.get('cookies'), 'session.material.cookies', kind='verification'
    )
    try:
        cookies = json.loads(raw_cookies)
    except json.JSONDecodeError as exc:
        raise SidecarError(
            'verification', 'session.material.cookies is not valid JSON'
        ) from exc
    if not isinstance(cookies, dict) or not all(
        isinstance(key, str) and isinstance(value, str)
        for key, value in cookies.items()
    ):
        raise SidecarError(
            'verification', 'session.material.cookies must map strings to strings'
        )
    if not cookies:
        raise SidecarError('auth', 'X session has no cookies')

    client = Client('en-US')
    client.set_cookies(cookies)
    return client


def _session_payload(client: Any, user: Any) -> dict[str, Any]:
    """Serialize a logged-in twikit client without exposing its cookies."""
    cookies = client.get_cookies()
    if not isinstance(cookies, dict) or not cookies:
        raise SidecarError('auth', 'X login did not produce session cookies')
    cookie_values = {str(key): str(value) for key, value in cookies.items()}
    return {
        'accountId': str(user.id),
        'material': {
            'cookies': json.dumps(cookie_values, separators=(',', ':')),
            'screenName': str(user.screen_name),
        },
        'expiresAt': _iso(_utc_now() + _SESSION_TTL),
    }


async def _login(credentials: dict[str, Any]) -> dict[str, Any]:
    _require_twikit()

    username = _optional_string(credentials.get('username'), 'credentials.username')
    email = _optional_string(credentials.get('email'), 'credentials.email')
    password = _optional_string(credentials.get('password'), 'credentials.password')
    cookies_file = _optional_string(
        credentials.get('cookies_file'), 'credentials.cookies_file'
    )
    totp_secret = _optional_string(
        credentials.get('totp_secret'), 'credentials.totp_secret'
    )

    if username is not None and username.startswith('@'):
        username = username[1:]

    if cookies_file is not None:
        cookies_file = os.path.expanduser(cookies_file)
        if not os.path.isfile(cookies_file):
            raise SidecarError('auth', 'credentials.cookies_file does not exist')
    else:
        if username is None and email is None:
            raise SidecarError(
                'auth', 'credentials.username or credentials.email is required'
            )
        if password is None:
            raise SidecarError('auth', 'credentials.password is required')

    client = Client('en-US')
    if cookies_file is not None and password is None:
        # A cookie-file login is a session restore, not a credential login.
        try:
            with open(cookies_file, 'r', encoding='utf-8') as handle:
                cookies = json.load(handle)
        except (OSError, json.JSONDecodeError) as exc:
            raise SidecarError('auth', 'cookies file is not a valid JSON object') from exc
        if not isinstance(cookies, dict) or not all(
            isinstance(key, str) and isinstance(value, str)
            for key, value in cookies.items()
        ):
            raise SidecarError('auth', 'cookies file must map cookie names to strings')
        client.set_cookies(cookies)
    else:
        await client.login(
            auth_info_1=username or email or '',
            auth_info_2=email if username is not None else None,
            password=password or '',
            totp_secret=totp_secret,
            cookies_file=cookies_file,
        )
    # Resolves the authenticated account, including after a cookie-file login.
    user = await client.user()
    return {'ok': True, 'session': _session_payload(client, user)}


async def _verify(session: dict[str, Any]) -> dict[str, Any]:
    client = _client_from_session(session)
    user = await client.user()

    expected = session.get('accountId')
    if isinstance(expected, str) and expected and expected != str(user.id):
        raise SidecarError(
            'verification', 'X session belongs to a different account'
        )

    return {
        'ok': True,
        'account': {
            'accountId': str(user.id),
            'handle': str(user.screen_name),
        },
    }


def _session_screen_name(session: dict[str, Any]) -> str | None:
    material = session.get('material')
    if not isinstance(material, dict):
        return None
    value = material.get('screenName')
    if isinstance(value, str) and value:
        return value
    return None


def _published_at(tweet: Any) -> str:
    try:
        created_at = tweet.created_at_datetime
        if isinstance(created_at, datetime):
            return _iso(created_at)
    except Exception:
        pass
    return _iso(_utc_now())


async def _post(session: dict[str, Any], input_: dict[str, Any]) -> dict[str, Any]:
    client = _client_from_session(session)
    payload = _record(input_, 'input')
    text = _string(payload.get('text'), 'input.text')

    tweet = await client.create_tweet(text=text)
    remote_id = getattr(tweet, 'id', None)
    if tweet is None or not isinstance(remote_id, str) or not remote_id:
        raise SidecarError('rejected', 'X did not return a tweet id')

    screen_name = _session_screen_name(session) or 'i/web'
    return {
        'ok': True,
        'receipt': {
            'remoteId': remote_id,
            'url': f'https://x.com/{screen_name}/status/{remote_id}',
            'publishedAt': _published_at(tweet),
        },
    }


async def _handle(request: dict[str, Any]) -> dict[str, Any]:
    op = request.get('op')
    if op == 'login':
        credentials = _record(request.get('credentials'), 'credentials')
        return await _login(credentials)
    if op == 'verify':
        session = _record(
            request.get('session'), 'session', kind='verification'
        )
        return await _verify(session)
    if op == 'post':
        session = _record(
            request.get('session'), 'session', kind='verification'
        )
        return await _post(session, request.get('input'))
    if isinstance(op, str):
        raise SidecarError('unsupported', f'unsupported op: {op[:32]}')
    raise SidecarError('unsupported', 'request.op must be a string')


def _error_payload(exc: BaseException) -> dict[str, Any]:
    """Map twikit failures to the small protocol error vocabulary."""
    if isinstance(exc, SidecarError):
        return _error(exc.kind, exc.message)

    if twikit_errors is not None:
        if isinstance(exc, twikit_errors.TooManyRequests):
            return _error('rate-limit', 'X rate limit exceeded; retry later')
        if isinstance(exc, twikit_errors.AccountLocked):
            return _error(
                'auth', 'X account is locked; unlock it in a browser and retry'
            )
        if isinstance(exc, twikit_errors.AccountSuspended):
            return _error('auth', 'X account is suspended')
        if isinstance(exc, twikit_errors.Unauthorized):
            return _error(
                'auth', 'X authentication failed; the session may be expired'
            )
        if isinstance(exc, twikit_errors.Forbidden):
            return _error('auth', 'X denied access; check the account permissions')
        if isinstance(
            exc, (twikit_errors.UserNotFound, twikit_errors.UserUnavailable)
        ):
            return _error('verification', 'X account could not be verified')
        if isinstance(
            exc, (twikit_errors.DuplicateTweet, twikit_errors.InvalidMedia)
        ):
            return _error(
                'rejected',
                _safe_exception_text(exc) or 'X rejected the post',
            )
        if isinstance(exc, twikit_errors.CouldNotTweet):
            return _error(
                'rejected',
                _safe_exception_text(exc) or 'X could not publish the post',
            )
        if isinstance(exc, twikit_errors.BadRequest):
            return _error('rejected', 'X rejected the request')
        if isinstance(
            exc, (twikit_errors.RequestTimeout, twikit_errors.ServerError)
        ):
            return _error('transport', 'X did not respond; retry later')
        if isinstance(exc, twikit_errors.TwitterException):
            return _error(
                'rejected',
                _safe_exception_text(exc) or 'X rejected the request',
            )

    if httpx is not None and isinstance(exc, httpx.HTTPError):
        return _error('transport', 'Could not reach X; check the network and retry')

    # Never include a traceback or request data: it may contain credentials.
    return _error('transport', 'X sidecar failed unexpectedly')


def _deny_input(prompt: str = '') -> str:
    """twikit prompts via input() for 2FA/acid challenges; reject cleanly."""
    raise SidecarError(
        'auth',
        'interactive prompts are not supported; provide totp_secret or cookies_file',
    )


def main() -> int:
    # Protocol output is captured before redirect_stdout so library prints,
    # including twikit's 2FA prompts, can never corrupt a JSON response line.
    if hasattr(sys.stdin, 'reconfigure'):
        sys.stdin.reconfigure(encoding='utf-8')
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')

    protocol_out = sys.stdout
    builtins.input = _deny_input

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise SidecarError('rejected', 'request must be a JSON object')
            with redirect_stdout(sys.stderr):
                response = asyncio.run(_handle(request))
        except json.JSONDecodeError:
            response = _error('rejected', 'request is not valid JSON')
        except Exception as exc:  # noqa: BLE001 - every failure becomes a response
            response = _error_payload(exc)

        protocol_out.write(
            json.dumps(response, separators=(',', ':'), ensure_ascii=False) + '\n'
        )
        protocol_out.flush()

    return 0


if __name__ == '__main__':
    raise SystemExit(main())
