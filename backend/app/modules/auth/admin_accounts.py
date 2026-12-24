"""Synchronize administrators defined in .env with a durable identity table."""
import os
from datetime import UTC, datetime

from sqlalchemy import delete, select, update
from sqlalchemy.orm import sessionmaker

from app.core.config import ADMIN_USERNAME, admin_specs
from app.core.database import engine as default_engine
from app.core.security import hash_web_password, normalize_login, verify_web_password
from app.models import Admin, Message, PanelSession, PersonalConversation, PersonalMessage, User


def _check_legacy_owner(new_username, old_username):
    # Explicitly acknowledge a renamed account before transferring its history.
    approved = os.getenv("LEGACY_ADMIN_TRANSFER_USERNAME", "")
    if normalize_login(new_username) not in {normalize_login(old_username), normalize_login(approved) if approved else ""}:
        raise ValueError("Confirm the legacy administrator using LEGACY_ADMIN_TRANSFER_USERNAME")


def sync_admin_accounts(bind=None):
    specs = admin_specs()
    sessions = sessionmaker(bind=bind or default_engine, autoflush=False, expire_on_commit=False)
    with sessions() as db:
        active_keys = []
        active_ids = []
        first_admin = None
        now = datetime.now(UTC)
        # When switching from the legacy unnumbered .env to numbered entries,
        # retain the original admin row and the chats linked to its stable ID.
        if specs and specs[0].key != "legacy":
            legacy = db.scalar(select(Admin).where(Admin.config_key == "legacy"))
            successor = db.scalar(select(Admin).where(Admin.config_key == specs[0].key))
            if legacy is not None and successor is None:
                _check_legacy_owner(specs[0].username, legacy.username)
                legacy.config_key = specs[0].key
                db.flush()
        if specs and specs[0].key != "legacy" and db.scalar(
            select(PersonalConversation.id).where(PersonalConversation.admin_id.is_(None)).limit(1)
        ) is not None:
            _check_legacy_owner(specs[0].username, legacy.username if legacy else ADMIN_USERNAME)
        for spec in specs:
            collision = db.scalar(select(User.id).where(
                User.web_login_key == normalize_login(spec.username),
                User.role.in_(("teacher", "student"))))
            if collision is not None:
                raise ValueError(f"Administrator login {spec.username!r} belongs to a participant")
            admin = db.scalar(select(Admin).where(Admin.config_key == spec.key))
            if admin is None:
                admin = Admin(config_key=spec.key, name=spec.name,
                              username=spec.username, login_key=normalize_login(spec.username),
                              password_hash=hash_web_password(spec.password), is_active=True,
                              created_at=now, updated_at=now)
                db.add(admin)
                db.flush()
            else:
                changed = (
                    admin.name != spec.name or admin.username != spec.username
                    or not admin.is_active or not verify_web_password(spec.password, admin.password_hash)
                )
                admin.name = spec.name
                admin.username = spec.username
                admin.login_key = normalize_login(spec.username)
                admin.is_active = True
                password_changed = not verify_web_password(spec.password, admin.password_hash)
                if password_changed:
                    admin.password_hash = hash_web_password(spec.password)
                    db.execute(delete(PanelSession).where(
                        PanelSession.role == "admin", PanelSession.admin_id == admin.id))
                if changed:
                    admin.updated_at = now
            active_keys.append(spec.key)
            active_ids.append(admin.id)
            if first_admin is None:
                first_admin = admin
        if active_keys:
            db.execute(update(Admin).where(Admin.config_key.not_in(active_keys)).values(is_active=False))
        else:
            db.execute(update(Admin).values(is_active=False))
        db.execute(delete(PanelSession).where(
            PanelSession.role == "admin",
            *([PanelSession.admin_id.not_in(active_ids)] if active_ids else [])))
        # Invalidate pre-migration admin sessions which have no durable identity.
        db.execute(delete(PanelSession).where(
            PanelSession.role == "admin", PanelSession.admin_id.is_(None)))
        db.flush()
        if first_admin is not None:
            # One-time attribution of pre-migration conversations and messages.
            db.execute(update(PersonalConversation).where(PersonalConversation.admin_id.is_(None))
                       .values(admin_id=first_admin.id))
            db.execute(update(PersonalMessage).where(
                PersonalMessage.sender_role == "admin", PersonalMessage.sender_admin_id.is_(None))
                       .values(sender_admin_id=first_admin.id))
            db.execute(update(Message).where(
                Message.sender_role == "admin", Message.sender_admin_id.is_(None))
                       .values(sender_admin_id=first_admin.id))
        db.commit()
