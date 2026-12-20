import os
from pathlib import Path

from dotenv import load_dotenv

ROOT_DIR = Path(__file__).resolve().parents[3]
load_dotenv(ROOT_DIR / ".env")

VAPID_SUBJECT = os.getenv("VAPID_SUBJECT", "mailto:admin@example.com").strip()
# По умолчанию push показывает только участников; предпросмотр отключён.
PUSH_MESSAGE_PREVIEW_ENABLED = os.getenv("PUSH_MESSAGE_PREVIEW_ENABLED", "false").strip().lower() in {
    "1", "true", "yes", "on",
}

ADMIN_USERNAME = os.getenv("ADMIN_USERNAME", "admin")
ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "")
SEED_DEMO_DATA = os.getenv("SEED_DEMO_DATA", "false").lower() in {"1", "true", "yes"}

_database_url = os.getenv("DATABASE_URL", "").strip()
if _database_url:
    DATABASE_URL = _database_url
else:
    (ROOT_DIR / "data").mkdir(parents=True, exist_ok=True)
    DATABASE_URL = "sqlite:///" + str(ROOT_DIR / "data" / "uknowapp.db")

TRUSTED_PROXY_IPS = {
    item.strip() for item in os.getenv("TRUSTED_PROXY_IPS", "127.0.0.1,::1,172.31.255.2").split(",") if item.strip()
}

ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv(
        "ALLOWED_ORIGINS",
        "http://localhost:22222,http://127.0.0.1:22222",
    ).split(",")
    if origin.strip()
]

if "*" in ALLOWED_ORIGINS:
    raise ValueError("ALLOWED_ORIGINS must list explicit trusted origins; wildcard origins are unsafe with cookie sessions.")
