"""Google Cloud credentials for hosted runs (Secret Manager + the database bucket).

Locally: GOOGLE_APPLICATION_CREDENTIALS points at a key file. On Streamlit Community Cloud, put the key's JSON in the
GCP_SA_KEY_JSON secret instead (Streamlit exposes top-level secrets as environment variables).
"""
from __future__ import annotations

import json
import os


def credentials():
    raw = os.environ.get("GCP_SA_KEY_JSON")
    if raw:
        from google.oauth2 import service_account
        return service_account.Credentials.from_service_account_info(json.loads(raw))
    return None          # fall back to GOOGLE_APPLICATION_CREDENTIALS / default credentials
