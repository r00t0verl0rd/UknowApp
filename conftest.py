"""Configure an isolated admin credential before application modules are imported in tests."""
import os
import secrets

os.environ.setdefault("ADMIN_PASSWORD", secrets.token_urlsafe(32))
