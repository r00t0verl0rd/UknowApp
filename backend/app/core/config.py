import os
import re
from dataclasses import dataclass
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
ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "change-me-now")
ADMIN_NAME = os.getenv("ADMIN_NAME", "Администратор")

@dataclass(frozen=True)
class AdminSpec:
    key: str
    name: str
    username: str
    password: str


def admin_specs() -> list[AdminSpec]:
    """Indexed ADMIN_NAME_N / USERNAME_N / PASSWORD_N override legacy credentials."""
    indices = sorted({int(m.group(1)) for name in os.environ
                      if (m := re.fullmatch(r"ADMIN_(?:NAME|USERNAME|PASSWORD)_([1-9][0-9]*)", name))})
    specs = []
    if indices:
        for index in indices:
            parts = [os.getenv(f"ADMIN_{field}_{index}", "").strip()
                     for field in ("NAME", "USERNAME", "PASSWORD")]
            if not all(parts):
                raise ValueError(f"Incomplete ADMIN_*_{index} configuration")
            specs.append(AdminSpec(str(index), *parts))
    elif ADMIN_PASSWORD not in {"change-me-now", "replace-with-a-long-random-password"}:
        specs.append(AdminSpec("legacy", ADMIN_NAME.strip() or "Администратор",
                               ADMIN_USERNAME.strip(), ADMIN_PASSWORD))
    usernames = set()
    for spec in specs:
        login_key = spec.username.casefold()
        if not login_key or login_key in usernames:
            raise ValueError("Administrator usernames must be nonempty and unique")
        if (spec.key != "legacy" and len(spec.password) < 16) or spec.password in {"change-me-now", "replace-with-a-long-random-password"}:
            raise ValueError(f"Administrator {spec.key} needs a unique password of at least 16 characters")
        usernames.add(login_key)
    return specs
SEED_DEMO_DATA = os.getenv("SEED_DEMO_DATA", "false").lower() in {"1", "true", "yes"}

_database_url = os.getenv("DATABASE_URL", "").strip()
if _database_url:
    DATABASE_URL = _database_url
else:
    (ROOT_DIR / "data").mkdir(parents=True, exist_ok=True)
    DATABASE_URL = "sqlite:///" + str(ROOT_DIR / "data" / "uknowapp.db")

import warnings

if not any(re.fullmatch(r"ADMIN_NAME_[1-9][0-9]*", name) for name in os.environ) and ADMIN_PASSWORD in {"change-me-now", "replace-with-a-long-random-password"}:
    warnings.warn(
        "Using a placeholder admin password. Set a unique ADMIN_PASSWORD in .env before exposing UknowApp.",
        stacklevel=1,
    )
elif len(ADMIN_PASSWORD) < 16:
    warnings.warn(
        "ADMIN_PASSWORD is shorter than 16 characters. Use a long, unique random password.",
        stacklevel=1,
    )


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
