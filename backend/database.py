
import os
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv
from supabase import Client, create_client
from supabase.lib.client_options import SyncClientOptions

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
