"""Account-level push preferences, separate from device subscriptions."""
import json
from datetime import UTC, datetime
from typing import Annotated, Literal, get_args

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.models import LessonSlot, User, ViewPreference
from app.modules.auth.permissions import permits
from app.modules.dependencies import Db, PanelUser
from app.modules.view_preferences import PUSH_CATEGORY_PREFIX, owner

router = APIRouter(prefix="/api/push/preferences")
ReminderMinutes = Literal[5, 10, 15, 20, 30, 45, 60, 120, 180, 240, 300, 360, 720, 1440]
MINUTES = get_args(ReminderMinutes)
DEFAULTS = {
    "student": {"chat": True, "booking": True, "reminder": True, "change": True, "balance": True},
    "teacher": {"chat": True, "reminder": False, "booking": True, "change": True},
    "admin": {"chat": True, "booking": False, "change": False},
}


class CategoryInput(BaseModel):
    enabled: bool
    minutes: ReminderMinutes = 60
    audience: Literal["all", "student", "teacher"] = "all"
    participant_ids: Annotated[list[Annotated[int, Field(gt=0)]] | None, Field(max_length=1000)] = None


def category_setting(role, category, raw=None):
    if category not in DEFAULTS.get(role, {}):
        return {"enabled": False}
    default = {"enabled": DEFAULTS[role][category]}
    if category == "reminder":
        default["minutes"] = 60
    if role == "admin" and category != "chat":
        default["participant_ids"] = None
    if raw is not None:
        try:
            value = CategoryInput.model_validate_json(raw)
        except (ValueError, TypeError):
            return default
        default.update({key: getattr(value, key) for key in default})
        if role == "admin" and category != "chat" and value.audience != "all":
            default["audience"] = value.audience
    return default


def settings_for(db, accounts, category):
    accounts = set(accounts)
    keys = [f"{role}:{uid}" for role, uid in accounts]
    rows = dict(db.execute(select(ViewPreference.account_key, ViewPreference.value).where(
        ViewPreference.name == PUSH_CATEGORY_PREFIX + category, ViewPreference.account_key.in_(keys),
    )).all()) if keys else {}
    result = {(role, uid): category_setting(role, category, rows.get(f"{role}:{uid}")) for role, uid in accounts}
    for audience in ("student", "teacher"):
        matching = [setting for setting in result.values() if setting.get("audience") == audience]
        if matching:
            ids = list(db.scalars(select(User.id).where(User.role == audience, User.archived_at.is_(None))))
            for setting in matching:
                setting["participant_ids"] = ids
    return result


def enabled(setting, participant_ids=()):
    selected = setting.get("participant_ids")
    return setting["enabled"] and (selected is None or bool(set(selected).intersection(participant_ids)))


def available_categories(principal):
    role = principal["role"]
    if role == "admin" and not permits(principal, "school.manage"):
        return ("chat",)
    return DEFAULTS.get(role, {})


@router.get("")
def get_preferences(principal: PanelUser, db: Db):
    key, _, _ = owner(principal)
    role = principal["role"]
    categories = available_categories(principal)
    names = [PUSH_CATEGORY_PREFIX + category for category in categories]
    manages_school = role == "admin" and permits(principal, "school.manage")
    rows = dict(db.execute(select(ViewPreference.name, ViewPreference.value).where(
        ViewPreference.account_key == key, ViewPreference.name.in_(names),
    )).all())
    result = {category: category_setting(role, category, rows.get(PUSH_CATEGORY_PREFIX + category))
              for category in categories}
    people = []
    if manages_school:
        people = [{"id": uid, "full_name": name, "role": user_role} for uid, name, user_role in db.execute(
            select(User.id, User.full_name, User.role).where(
                User.archived_at.is_(None), User.role.in_(("student", "teacher")),
            ).order_by(User.full_name, User.id))]
        active_ids = {person["id"] for person in people}
        for setting in result.values():
            if setting.get("participant_ids") is not None:
                setting["participant_ids"] = sorted(active_ids.intersection(setting["participant_ids"]))
    return {"categories": result, "participants": people}


def save_preference(db, principal, name, value, *, commit=True):
    key, user_id, admin_id = owner(principal)
    insert = pg_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
    statement = insert(ViewPreference).values(account_key=key, name=name,
        user_id=user_id, admin_id=admin_id, value=json.dumps(value))
    db.execute(statement.on_conflict_do_update(index_elements=["account_key", "name"],
        set_={"value": statement.excluded.value}))
    if commit:
        db.commit()
    return value


@router.put("/{category}")
def set_preference(category: str, payload: CategoryInput, principal: PanelUser, db: Db):
    categories = ("booking", "change") if category == "lessons" else (category,)
    if any(key not in available_categories(principal) for key in categories) or (
            category == "lessons" and principal["role"] != "admin"):
        raise HTTPException(403, "Категория недоступна")
    role = principal["role"]
    value = {"enabled": payload.enabled}
    if category == "reminder":
        value["minutes"] = payload.minutes
    if role == "admin" and category != "chat":
        ids = sorted(set(payload.participant_ids)) if payload.participant_ids is not None else None
        if ids:
            ids = sorted(db.scalars(select(User.id).where(User.id.in_(ids),
                User.role.in_(("student", "teacher")), User.archived_at.is_(None))))
        value["participant_ids"] = ids if payload.audience == "all" else None
        if payload.audience != "all":
            value["audience"] = payload.audience
    if category == "lessons":
        result = {key: save_preference(db, principal, PUSH_CATEGORY_PREFIX + key, value, commit=False)
                  for key in categories}
        db.commit()
        return result
    return save_preference(db, principal, PUSH_CATEGORY_PREFIX + category, value)


def reminder_is_current(db, account, setting, reminder):
    slot = db.get(LessonSlot, reminder["id"])
    role, uid = account
    return bool(slot and slot.status == "booked" and slot.revision == reminder["revision"]
                and slot.starts_at == reminder["starts_at"] and slot.starts_at > datetime.now(UTC).timestamp()
                and setting.get("minutes") == reminder["minutes"]
                and role in {"teacher", "student"}
                and uid == (slot.teacher_id if role == "teacher" else slot.student_id))


class ReminderInfo(BaseModel):
    id: Annotated[str, Field(min_length=1, max_length=36)]
    revision: Annotated[int, Field(gt=0)]
    starts_at: int
    minutes: ReminderMinutes


class NotificationAccess(BaseModel):
    token: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    category: Literal["reminder", "booking", "change", "balance"]
    participants: Annotated[list[int], Field(max_length=2)] = Field(default_factory=list)
    reminder: ReminderInfo | None = None


@router.post("/access")
def notification_access(payload: NotificationAccess, principal: PanelUser, main: Db):
    """Only show a schedule push to its originally authenticated recipient."""
    from app.core import runtime_database
    from app.models import PushJob, PushSubscription

    _, user_id, admin_id = owner(principal)
    account = (principal["role"], admin_id if principal["role"] == "admin" else user_id)
    with runtime_database.RuntimeSessionLocal() as db:
        job = db.get(PushJob, payload.token)
        if not job or (job.recipient_role, job.recipient_user_id) != account or job.attempts < 1:
            raise HTTPException(403, "Уведомление недоступно")
        subscription = db.get(PushSubscription, job.subscription_id)
        if not subscription or subscription.revision != job.revision or subscription.delivery_state in {"expired", "reset"}:
            raise HTTPException(403, "Уведомление недоступно")
    setting = settings_for(main, [account], payload.category)[account]
    if not enabled(setting, payload.participants):
        raise HTTPException(403, "Уведомление отключено")
    if payload.category == "reminder" and (payload.reminder is None or
            not reminder_is_current(main, account, setting, payload.reminder.model_dump())):
        raise HTTPException(403, "Напоминание устарело")
    key, _, _ = owner(principal)
    raw_timezone = main.scalar(select(ViewPreference.value).where(
        ViewPreference.account_key == key, ViewPreference.name == "value:settings.timezone"))
    timezone = json.loads(raw_timezone) if raw_timezone else "auto"
    return {"ok": True, "timezone": timezone if isinstance(timezone, str) else "auto"}
