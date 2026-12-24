
import base64
import json
import logging
import os
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv
from supabase import Client, create_client
from supabase.lib.client_options import SyncClientOptions

logger = logging.getLogger("talk2track.database")

# Load environment variables from this backend folder
ENV_FILE = Path(__file__).resolve().parent / ".env"
load_dotenv(dotenv_path=ENV_FILE, override=False)

SUPABASE_URL = (os.getenv("SUPABASE_URL") or "").strip().rstrip("/")
SUPABASE_KEY = (os.getenv("SUPABASE_KEY") or "").strip()


def build_supabase_http_client(*, force_ipv4: bool = False) -> httpx.Client:
    """Create an explicit HTTP/1.1 httpx client for Supabase Auth and PostgREST."""
    transport_kwargs: dict[str, Any] = {
        "http2": False,
        "retries": 1,
    }
    if force_ipv4:
        transport_kwargs["local_address"] = "0.0.0.0"

    return httpx.Client(
        http2=False,
        transport=httpx.HTTPTransport(**transport_kwargs),
        timeout=httpx.Timeout(20.0, connect=10.0),
        follow_redirects=True,
    )


def build_supabase_client_options(*, force_ipv4: bool = False) -> SyncClientOptions:
    """Build Supabase SyncClientOptions backed by an explicit HTTP/1.1 client."""
    return SyncClientOptions(httpx_client=build_supabase_http_client(force_ipv4=force_ipv4))


def _classify_service_key(service_key: str) -> str:
    """Classify Supabase key kind without logging secrets or verifying signatures."""
    if service_key.startswith("sb_publishable_"):
        return "publishable"
    if service_key.startswith("sb_secret_"):
        return "sb_secret"
    parts = service_key.split(".")
    if len(parts) == 3:
        try:
            padded = parts[1] + "=" * (-len(parts[1]) % 4)
            claims = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
            role = str(claims.get("role") or "").strip().lower()
            if role:
                return role
        except Exception:
            pass
    return "unknown"


def create_service_supabase_client(*, force_ipv4: bool = False) -> tuple[Client | None, httpx.Client | None]:
    """Create an HTTP/1.1 Supabase service-role client when configured. Caller must close httpx_client."""
    service_key = (os.getenv("SUPABASE_SERVICE_ROLE_KEY") or "").strip()
    url = (os.getenv("SUPABASE_URL") or "").strip().rstrip("/")
    if not service_key or not url:
        return None, None

    key_kind = _classify_service_key(service_key)
    if key_kind in ("publishable", "anon"):
        logger.warning(
            "SUPABASE_SERVICE_ROLE_KEY has non-admin key type (%s); disabling service client.",
            key_kind,
        )
        return None, None

    http_client = build_supabase_http_client(force_ipv4=force_ipv4)
    try:
        client = create_client(
            url,
            service_key,
            options=SyncClientOptions(httpx_client=http_client),
        )
        if key_kind == "sb_secret":
            # New Supabase sb_secret_* keys authenticate via apikey header, not Bearer JWTs.
            client.postgrest.headers.pop("Authorization", None)
            client.postgrest.headers.pop("authorization", None)
            client.postgrest.session.headers.pop("authorization", None)
        return client, http_client
    except Exception:
        http_client.close()
        return None, None


supabase: Client | None = None

if SUPABASE_URL and SUPABASE_KEY:
    try:
        supabase = create_client(
            SUPABASE_URL,
            SUPABASE_KEY,
            options=build_supabase_client_options(),
        )
        print("Supabase client initialized successfully.")
    except Exception as error:
        print(f"Supabase initialization failed: {type(error).__name__}")
else:
    print("Warning: Supabase credentials are missing.")
    print(f"Checked environment file: {ENV_FILE}")
