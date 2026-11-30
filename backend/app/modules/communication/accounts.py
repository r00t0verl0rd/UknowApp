"""Привязка пользователей к мессенджерам."""

from __future__ import annotations

import hashlib
import re
from collections.abc import Iterable
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.models import BotEventReceipt, ConnectionCode, ExternalEndpoint, MessengerAccount, User

from .contracts import MessengerPlatform

CONNECTION_CODE_RE = re.compile(r"^[A-HJ-NP-Z2-9]{8}$")


class MessengerAccountConflict(Exception):
    """Аккаунт мессенджера занят другим пользователем."""


def get_messenger_account(
    db: Session, user_id: int, platform: MessengerPlatform | str,
) -> MessengerAccount | None:
    platform_value = platform.value if isinstance(platform, MessengerPlatform) else platform
    return db.scalar(
        select(MessengerAccount).where(
            MessengerAccount.user_id == user_id,
            MessengerAccount.platform == platform_value,
            MessengerAccount.status == "linked",
        ),
    )


def get_messenger_accounts(
    db: Session,
    user_ids: Iterable[int],
    platform: MessengerPlatform | str,
) -> dict[int, MessengerAccount]:
    """Вернуть привязки адресатов; другие пользователи не требуются."""
    ids = tuple(dict.fromkeys(user_ids))
    if not ids:
        return {}
    platform_value = platform.value if isinstance(platform, MessengerPlatform) else platform
    accounts = db.scalars(
        select(MessengerAccount).where(
            MessengerAccount.user_id.in_(ids),
            MessengerAccount.platform == platform_value,
            MessengerAccount.status == "linked",
        ),
    ).all()
    return {account.user_id: account for account in accounts}


def get_messenger_pair(
    db: Session,
    teacher_id: int,
    student_id: int,
    platform: MessengerPlatform | str,
) -> tuple[MessengerAccount | None, MessengerAccount | None]:
    """Совместимость для кода, которому нужна пара привязок."""
    accounts = get_messenger_accounts(db, (teacher_id, student_id), platform)
    return accounts.get(teacher_id), accounts.get(student_id)


def normalize_external_user_id(platform, external_user_id):
    ident = str(external_user_id).strip()
    if str(platform) in {"telegram", "max"} and ident.isascii() and ident.isdecimal():
        return ident.lstrip("0") or "0"
    return ident


def unlinked_notice_key(platform, external_user_id):
    """Separate control-message receipts from normal provider event IDs."""
    actor = normalize_external_user_id(platform, external_user_id)
    return f"notice:{platform}", hashlib.sha256(actor.encode()).hexdigest()


def identity_condition(platform, external_user_id):
    """Match canonical IDs, including historically stored zero-padded IDs."""
    ident = normalize_external_user_id(platform, external_user_id)
    column = MessengerAccount.external_user_id
    if str(platform) in {"telegram", "max"} and ident.isascii() and ident.isdecimal():
        return func.ltrim(func.trim(column), "0") == ("" if ident == "0" else ident)
    return column == ident


def identity_accounts(db, platform, external_user_id):
    return db.scalars(select(MessengerAccount).where(
        MessengerAccount.platform == str(platform), identity_condition(platform, external_user_id),
    ).limit(2)).all()


def get_messenger_user(
    db: Session,
    platform: MessengerPlatform | str,
    external_user_id: str | int | None,
) -> User | None:
    if external_user_id is None:
        return None
    matches = db.execute(select(User, MessengerAccount.status)
        .join(MessengerAccount, MessengerAccount.user_id == User.id)
        .where(MessengerAccount.platform == str(platform),
               identity_condition(platform, external_user_id)).limit(2)).all()
    # Never choose an arbitrary profile if a legacy database has conflicting IDs.
    if len(matches) != 1 or matches[0][1] != "linked":
        return None
    return matches[0][0]


def sync_messenger_account(
    db: Session,
    user_id: int,
    platform: MessengerPlatform | str,
    external_user_id: str | int | None,
    external_chat_id: str | int | None = None,
    username: str | None = None,
    *,
    binding_source: str = "manual",
) -> MessengerAccount | None:
    """Создать, обновить или удалить привязку аккаунта."""
    platform_value = platform.value if isinstance(platform, MessengerPlatform) else platform
    account = db.scalar(
        select(MessengerAccount).where(
            MessengerAccount.user_id == user_id,
            MessengerAccount.platform == platform_value,
        ).with_for_update().execution_options(populate_existing=True),
    )
    if external_user_id is None:
        if account:
            db.delete(account)
        db.execute(delete(ExternalEndpoint).where(ExternalEndpoint.platform == platform_value, ExternalEndpoint.user_id == user_id))
        return None

    normalized_user_id = normalize_external_user_id(platform_value, external_user_id)
    if not normalized_user_id:
        raise ValueError("External user ID cannot be empty")
    matches = identity_accounts(db, platform_value, normalized_user_id)
    if any(item.user_id != user_id for item in matches) or len(matches) > 1:
        raise MessengerAccountConflict(f"{platform_value} identity is already linked")
    existing = matches[0] if matches else None

    identity_changed = account is not None and (
        normalize_external_user_id(platform_value, account.external_user_id) != normalized_user_id
    )
    if identity_changed:
        db.execute(delete(ExternalEndpoint).where(ExternalEndpoint.platform == platform_value,
                                                 ExternalEndpoint.user_id == user_id))
    account = account or existing
    if account is None:
        account = MessengerAccount(
            user_id=user_id,
            platform=platform_value,
            external_user_id=normalized_user_id,
            binding_source=binding_source,
            linked_at=datetime.now(UTC),
        )
        db.add(account)
    else:
        account.user_id = user_id
        account.platform = platform_value
        if account.external_user_id != normalized_user_id:
            account.external_chat_id = None
        if identity_changed:
            account.username = None
            account.last_seen_at = None
            account.linked_at = datetime.now(UTC)
            account.binding_source = binding_source
        elif binding_source == "bot":
            account.binding_source = "bot"
        # Saving an unchanged ID in the admin panel must not remove bot provenance.
        account.external_user_id = normalized_user_id
        if account.linked_at is None:
            account.linked_at = datetime.now(UTC)

    if external_chat_id is not None:
        account.external_chat_id = str(external_chat_id)
    elif account.external_chat_id is None:
        account.external_chat_id = normalized_user_id
    if username is not None:
        account.username = username
    account.status = "linked"
    if platform_value in {"telegram", "max"}:
        scope, key = unlinked_notice_key(platform_value, normalized_user_id)
        db.execute(delete(BotEventReceipt).where(BotEventReceipt.platform == scope,
                                               BotEventReceipt.event_id == key))
    return account


def claim_messenger_connection_code(
    db: Session,
    raw_code: str,
    platform: MessengerPlatform,
    external_user_id: str,
    external_chat_id: str,
    username: str | None = None,
) -> tuple[User | None, str]:
    """Привязать аккаунт по постоянному коду доступа."""
    normalized = re.sub(r"[\s-]", "", raw_code).upper()
    if not CONNECTION_CODE_RE.fullmatch(normalized):
        return None, "invalid_format"

    code_hash = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
    connection_code = db.scalar(
        select(ConnectionCode).where(ConnectionCode.code_hash == code_hash),
    )
    if not connection_code:
        return None, "invalid"

    # Serialize claims for a profile on PostgreSQL; SQLite serializes writes.
    user = db.get(User, connection_code.user_id, with_for_update=True)
    if not user or user.role not in {"teacher", "student"} or not user.web_password_hash:
        return None, "invalid"

    expires_at = connection_code.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    now = datetime.now(UTC)
    if expires_at <= now:
        return None, "expired"
    if expires_at <= now + timedelta(days=365):
        return None, "invalid"
    if connection_code.used_at is not None:
        return None, "invalid"

    external_id = normalize_external_user_id(platform, external_user_id)
    matches = identity_accounts(db, platform, external_id)
    if len(matches) > 1 or any(account.user_id != user.id for account in matches):
        return None, "identity_already_linked"
    existing_account = db.scalar(
        select(MessengerAccount).where(
            MessengerAccount.user_id == user.id,
            MessengerAccount.platform == str(platform),
        ).with_for_update().execution_options(populate_existing=True),
    )
    if (
        existing_account
        and normalize_external_user_id(platform, existing_account.external_user_id) != external_id
        and existing_account.binding_source != "manual"
    ):
        return None, "account_already_linked"

    try:
        sync_messenger_account(
            db, user.id, platform, external_user_id, external_chat_id, username,
            binding_source="bot",
        )
        db.commit()
        db.refresh(user)
    except (IntegrityError, MessengerAccountConflict):
        db.rollback()
        return None, "identity_already_linked"
    return user, "ok"


def delete_user_messenger_accounts(db: Session, user_id: int) -> None:
    db.execute(delete(ExternalEndpoint).where(ExternalEndpoint.user_id == user_id))
    db.execute(delete(MessengerAccount).where(MessengerAccount.user_id == user_id))
