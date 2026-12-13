"""Free-tier LLMs for the AI review: Groq first (OpenAI-compatible API), Google Gemini as the fallback.

Keys come from the environment / .env / Secret Manager (market.env_value), never from code: GROQ_API_KEY (several keys
may be given comma-separated: the next one is tried when one hits its rate limit) and GEMINI_API_KEY. Keys are never
logged or returned. Models are picked at runtime from what the account can use (providers retire models often);
GROQ_MODEL / GEMINI_MODEL override the choice. JSON output is requested from both."""
from __future__ import annotations

import json
import logging
import os
import re
import time

import requests

import market

log = logging.getLogger("llm")
GROQ = os.environ.get("GROQ_BASE", "https://api.groq.com/openai/v1").rstrip("/")
GEMINI = os.environ.get("GEMINI_BASE", "https://generativelanguage.googleapis.com/v1beta").rstrip("/")
GROQ_PREFER = ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "moonshotai/kimi-k2-instruct", "meta-llama/llama-4-maverick-17b-128e-instruct",
               "qwen/qwen3-32b", "openai/gpt-oss-20b", "llama-3.1-8b-instant"]
_models: dict[str, tuple[float, str | None]] = {}


class LLMError(RuntimeError):
    pass


def _keys(*names: str) -> list[str]:
    out = []
    for n in names:
        out += [k.strip() for k in (market.env_value(n) or "").split(",") if k.strip()]
    return list(dict.fromkeys(out))


def providers() -> list[str]:
    return [p for p, ks in (("groq", _keys("GROQ_API_KEY", "GROQ_API_KEYS")), ("gemini", _keys("GEMINI_API_KEY", "GOOGLE_API_KEY"))) if ks]


def available() -> bool:
    return bool(providers())


def _pick_groq(key: str) -> str:
    want = market.env_value("GROQ_MODEL")
    if want:
        return want
    hit = _models.get("groq")
    if hit and time.time() - hit[0] < 6 * 3600 and hit[1]:
        return hit[1]
    try:
        r = requests.get(f"{GROQ}/models", headers={"Authorization": f"Bearer {key}"}, timeout=20)
        ids = [m["id"] for m in r.json().get("data", []) if m.get("active", True)] if r.ok else []
    except Exception:
        ids = []
    chat = [i for i in ids if not re.search(r"whisper|guard|tts|embed|vision|compound|prompt", i, re.I)]
    pick = next((m for m in GROQ_PREFER if m in chat), None) or next((i for i in chat if re.search(r"120b|70b", i)), None) or (chat[0] if chat else GROQ_PREFER[1])
    _models["groq"] = (time.time(), pick)
    return pick


def _pick_gemini(key: str) -> str:
    want = market.env_value("GEMINI_MODEL")
    if want:
        return want
    hit = _models.get("gemini")
    if hit and time.time() - hit[0] < 6 * 3600 and hit[1]:
        return hit[1]
    try:
        r = requests.get(f"{GEMINI}/models", headers={"x-goog-api-key": key}, timeout=20)
        ms = [m for m in r.json().get("models", []) if "generateContent" in (m.get("supportedGenerationMethods") or [])] if r.ok else []
    except Exception:
        ms = []
    names = [m["name"].split("/")[-1] for m in ms]
    flash = [n for n in names if "flash" in n and not re.search(r"lite|image|tts|audio|live|exp|preview|thinking", n)]
    ver = lambda n: tuple(float(x) for x in re.findall(r"\d+(?:\.\d+)?", n)[:1] or [0])
    pick = max(flash, key=ver) if flash else (names[0] if names else "gemini-2.5-flash")
    _models["gemini"] = (time.time(), pick)
    return pick


def _json(text: str) -> dict:
    try:
        return json.loads(text)
    except ValueError:
        m = re.search(r"\{.*\}", text, re.S)
        if m:
            return json.loads(m.group(0))
        raise


def complete_json(system: str, user: str, max_tokens: int = 4000) -> tuple[dict, str, str]:
    """-> (parsed JSON, provider, model). Tries every Groq key, then every Gemini key."""
    errors = []
    for key in _keys("GROQ_API_KEY", "GROQ_API_KEYS"):
        model = _pick_groq(key)
        try:
            r = requests.post(f"{GROQ}/chat/completions", timeout=120, headers={"Authorization": f"Bearer {key}"}, json=dict(
                model=model, temperature=0.2, max_tokens=max_tokens, response_format={"type": "json_object"},
                messages=[{"role": "system", "content": system}, {"role": "user", "content": user}]))
            if r.status_code == 429 or r.status_code >= 500:
                errors.append(f"groq {r.status_code}"); continue
            if not r.ok:
                errors.append(f"groq {r.status_code}: {r.text[:120]}"); continue
            return _json(r.json()["choices"][0]["message"]["content"]), "Groq", model
        except (requests.RequestException, ValueError, KeyError) as e:
            errors.append(f"groq {type(e).__name__}")
    for key in _keys("GEMINI_API_KEY", "GOOGLE_API_KEY"):
        model = _pick_gemini(key)
        try:
            r = requests.post(f"{GEMINI}/models/{model}:generateContent", timeout=120, headers={"x-goog-api-key": key}, json=dict(
                systemInstruction={"parts": [{"text": system}]}, contents=[{"role": "user", "parts": [{"text": user}]}],
                generationConfig={"responseMimeType": "application/json", "temperature": 0.2, "maxOutputTokens": max_tokens}))
            if r.status_code == 429 or r.status_code >= 500:
                errors.append(f"gemini {r.status_code}"); continue
            if not r.ok:
                errors.append(f"gemini {r.status_code}: {r.text[:120]}"); continue
            parts = r.json()["candidates"][0]["content"]["parts"]
            return _json("".join(p.get("text", "") for p in parts)), "Gemini", model
        except (requests.RequestException, ValueError, KeyError, IndexError) as e:
            errors.append(f"gemini {type(e).__name__}")
    if not errors:
        raise LLMError("No AI key set: add GROQ_API_KEY (or GEMINI_API_KEY) in the app's environment.")
    raise LLMError("AI unavailable right now (" + "; ".join(errors[:4]) + "). Free tiers have per-minute limits: try again shortly.")
