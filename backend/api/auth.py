"""Username + password login (same credentials as the Streamlit app: APP_USER / APP_PASSWORD_HASH, scrypt hashes).

After a login the browser gets an HttpOnly cookie "user|expiry|nonce" signed with HMAC-SHA256, keyed from
APP_PASSWORD_HASH (changing the password signs out every device). It is valid until the next 04:00 IST.
"""
from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import os
import time

import market

COOKIE, DAY_ROLLOVER = "tw_session", dt.time(4, 0)
MAX_FAILS, LOCK_SECONDS = 5, 15 * 60
_N, _R, _P = 2 ** 15, 8, 1
_fails: list[float] = []


def verify_password(password: str, stored: str) -> bool:
    try:
        _, salt, dk = stored.split("$")
        got = hashlib.scrypt(password.encode(), salt=base64.b64decode(salt), n=_N, r=_R, p=_P, maxmem=64 * 1024 * 1024)
        return hmac.compare_digest(got, base64.b64decode(dk))
    except Exception:
        return False


def configured() -> bool:
    return bool(market.env_value("APP_PASSWORD_HASH"))


def check_login(username: str, password: str) -> bool:
    """Always does the full hash work so a wrong username isn't distinguishable by timing."""
    want_user, stored = market.env_value("APP_USER") or "", market.env_value("APP_PASSWORD_HASH") or ""
    pw_ok = verify_password(password, stored)
    user_ok = hmac.compare_digest(username.strip().encode(), want_user.encode())
    return bool(stored) and pw_ok and user_ok


def locked_for() -> int:
    now = time.time()
    _fails[:] = [t for t in _fails if now - t < LOCK_SECONDS]
    return int(LOCK_SECONDS - (now - _fails[0])) if len(_fails) >= MAX_FAILS else 0


def record_fail():
    _fails.append(time.time())


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).decode().rstrip("=")


def _unb64(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _key() -> bytes:
    return hashlib.sha256(b"trader-web|" + (market.env_value("APP_PASSWORD_HASH") or "").encode()).digest()


def session_expiry(now: dt.datetime | None = None) -> dt.datetime:
    now = now or dt.datetime.now()
    exp = dt.datetime.combine(now.date(), DAY_ROLLOVER)
    return exp if exp > now else exp + dt.timedelta(days=1)


def make_token(user: str) -> tuple[str, float]:
    exp = session_expiry().timestamp()
    body = _b64(f"{user}|{int(exp)}|{_b64(os.urandom(9))}".encode())
    return f"{body}.{_b64(hmac.new(_key(), body.encode(), hashlib.sha256).digest())}", exp


def check_token(token: str | None) -> float | None:
    """Expiry timestamp if the token is genuine, unexpired and for the current user; else None."""
    try:
        body, sig = token.split(".")
        if not hmac.compare_digest(_unb64(sig), hmac.new(_key(), body.encode(), hashlib.sha256).digest()):
            return None
        user, exp, _ = _unb64(body).decode().split("|")
        ok_user = hmac.compare_digest(user.encode(), (market.env_value("APP_USER") or "").encode())
        return float(exp) if ok_user and float(exp) > time.time() else None
    except Exception:
        return None
