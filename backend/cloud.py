"""Google Cloud credentials for hosted runs (Secret Manager + the database bucket).

Locally: GOOGLE_APPLICATION_CREDENTIALS points at a key file (or gcloud's default credentials). On a host such as
Render, put the service-account key's JSON in the GCP_SA_KEY_JSON environment variable.
"""
from __future__ import annotations

import base64
import json
import os
import re

_creds = None


def _key_info(raw: str) -> dict:
    """The key JSON, tolerating how it is often pasted: with the `GCP_SA_KEY_JSON =` label or the ''' / \" quotes copied
    from a Streamlit secrets file, or base64-encoded. Never includes the value in an error message."""
    s = raw.strip()
    label = re.match(r"[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?=['\"{])", s)     # NAME = followed by a quote or {
    if label:                                          # the whole `NAME = '''{...}'''` line was pasted
        s = s[label.end():]
    for q in ('"""', "'''", '"', "'"):
        if len(s) >= 2 * len(q) and s.startswith(q) and s.endswith(q):
            s = s[len(q):-len(q)].strip()
            break
    if not s.startswith("{"):
        try:
            s = base64.b64decode(s, validate=True).decode()
        except Exception:
            pass
    try:
        info = json.loads(s)
    except ValueError:
        raise RuntimeError("GCP_SA_KEY_JSON is not valid JSON. Paste the whole service-account key file, starting with "
                           "{ and ending with }.") from None
    if not isinstance(info, dict) or "private_key" not in info or "client_email" not in info:
        raise RuntimeError("GCP_SA_KEY_JSON doesn't look like a service-account key (no private_key / client_email).")
    return info


def credentials():
    global _creds
    raw = os.environ.get("GCP_SA_KEY_JSON")
    if not raw:
        return None          # fall back to GOOGLE_APPLICATION_CREDENTIALS / default credentials
    if _creds is None:
        from google.oauth2 import service_account
        _creds = service_account.Credentials.from_service_account_info(_key_info(raw))
    return _creds
