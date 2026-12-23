
import os
from pathlib import Path

from dotenv import load_dotenv
from supabase import create_client, Client

# Load environment variables from this backend folder
ENV_FILE = Path(__file__).resolve().parent / ".env"
load_dotenv(dotenv_path=ENV_FILE, override=False)

SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_KEY = os.getenv("SUPABASE_KEY")

supabase: Client | None = None

if SUPABASE_URL and SUPABASE_KEY:
    try:
        supabase = create_client(SUPABASE_URL, SUPABASE_KEY)
        print("Supabase client initialized successfully.")
    except Exception as error:
        print(f"Supabase initialization failed: {error}")
else:
    print("Warning: Supabase credentials are missing.")
    print(f"Checked environment file: {ENV_FILE}")
