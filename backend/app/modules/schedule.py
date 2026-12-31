"""Role-scoped lesson scheduling in the main database."""

from datetime import UTC, datetime, timedelta
from time import time
from typing import Annotated, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query
from pydantic import AwareDatetime, BaseModel, Field, field_validator
from sqlalchemy import (
    BigInteger,
    String,
    and_,
    case,
    cast,
    func,
    literal,
    null,
    or_,
    select,
    true,
    union_all,
)
from sqlalchemy.dialects.postgresql import insert as postgres_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import IntegrityError

from app.core.database import SessionLocal, begin_serialized_write
from app.event_hub import publish_schedule_settings_update, publish_schedule_update
from app.models import Assignment, LessonCorrection, LessonGrant, LessonSlot, ScheduleSettings, User
from app.modules.auth.permissions import permits
from app.modules.dependencies import Db, PanelUser, SchoolStructure
from app.modules.notifications.schedule import balance_push, lesson_push

router = APIRouter(prefix="/api/schedule")
DURATION = 50 * 60
DEFAULT_CHANGE_NOTICE_HOURS = 5


BOOKING_GRACE_SECONDS = 300
MOVE_PERIOD = 30 * 86400
MOVE_LIMITS = (0, 1, 2, 3, 4, 5, 10, 15, 20, 30, 60, 90)


def schedule_policy(db):
    return policy_values(db.get(ScheduleSettings, 1))


def policy_values(row):
    return {"lesson_push_enabled": row.lesson_push_enabled if row else True,
            "lesson_recipients": row.lesson_recipients if row else "both",
            "lesson_recipient_ids": row.lesson_recipient_ids if row else None,
            "change_notice_hours": row.change_notice_hours if row else DEFAULT_CHANGE_NOTICE_HOURS,
            "teacher_change_notice_hours": row.teacher_change_notice_hours if row else DEFAULT_CHANGE_NOTICE_HOURS,
            "student_change_notice_hours": row.student_change_notice_hours if row else DEFAULT_CHANGE_NOTICE_HOURS,
            "teacher_move_limit": row.teacher_move_limit if row else 5,
            "student_move_limit": row.student_move_limit if row else 5}


def move_quota(user, policy, now, *, consume=False):
    registered = user.created_at
    if registered.tzinfo is None:
        registered = registered.replace(tzinfo=UTC)
    anchor = registered.timestamp()
    period = max(0, int((now - anchor) // MOVE_PERIOD))
    used = user.moves_used if user.move_period == period else 0
    limit = policy[user.role + "_move_limit"]
    if consume:
        if limit and used >= limit:
            raise HTTPException(409, {"code": "move_limit", "message": "Лимит отмен и переносов исчерпан"})
        user.move_period = period
        user.moves_used = used = used + 1
    return {"limit": limit, "remaining": max(0, limit - used) if limit else None,
            "resets_at": anchor + (period + 1) * MOVE_PERIOD}


def change_notice_message(hours):
    if hours in (48, 72):
        duration = f"{hours // 24} дня"
    elif hours == 1 or hours == 21:
        duration = f"{hours} час"
    elif hours in (2, 3, 4, 22, 23, 24):
        duration = f"{hours} часа"
    else:
        duration = f"{hours} часов"
    return f"Изменить запись можно не позднее чем за {duration} до начала."


class ScheduleSettingsInput(BaseModel):
    lesson_push_enabled: bool = True
    lesson_recipients: Literal["student", "teacher", "both"] = "both"
    lesson_recipient_ids: Annotated[list[Annotated[int, Field(strict=True, gt=0)]] | None, Field(max_length=1000)] = None
    change_notice_hours: Annotated[int, Field(strict=True, ge=0, le=72)] = 5
    teacher_change_notice_hours: Annotated[int, Field(strict=True, ge=0, le=72)] = 5
    student_change_notice_hours: Annotated[int, Field(strict=True, ge=0, le=72)] = 5

    teacher_move_limit: Annotated[int, Field(strict=True)] = 5
    student_move_limit: Annotated[int, Field(strict=True)] = 5

    @field_validator("teacher_move_limit", "student_move_limit")
    @staticmethod
    def allowed_moves(value):
        if value not in MOVE_LIMITS:
            raise ValueError("Недопустимый лимит изменений записи")
        return value

    @field_validator("change_notice_hours", "teacher_change_notice_hours", "student_change_notice_hours")
    @staticmethod
    def allowed_notice(value):
        if value > 24 and value not in (48, 72):
            raise ValueError("Выберите допустимый интервал")
        return value


@router.get("/settings")
def get_schedule_settings(principal: SchoolStructure, db: Db):
    return schedule_policy(db)


@router.put("/settings")
def update_schedule_settings(payload: ScheduleSettingsInput, principal: SchoolStructure, db: Db):
    begin_serialized_write(db)
    insert = postgres_insert if db.bind.dialect.name == "postgresql" else sqlite_insert
    values = payload.model_dump(exclude_unset=True)
    if values.get("lesson_recipient_ids") is not None:
        values["lesson_recipient_ids"] = sorted(db.scalars(select(User.id).where(
            User.id.in_(set(values["lesson_recipient_ids"])), User.role.in_(("student", "teacher")),
            User.archived_at.is_(None)).order_by(User.id).with_for_update()))
    if "change_notice_hours" in values:
        for field in ("teacher_change_notice_hours", "student_change_notice_hours"):
            values.setdefault(field, values["change_notice_hours"])
    db.execute(insert(ScheduleSettings).values(id=1, **({"change_notice_hours": DEFAULT_CHANGE_NOTICE_HOURS} | values))
               .on_conflict_do_update(index_elements=[ScheduleSettings.id],
                                      set_=values))
    db.commit()
    publish_schedule_settings_update()
    return schedule_policy(db)


class GrantInput(BaseModel):
    id: UUID
    expected_purchased: Annotated[int, Field(strict=True, ge=0)] | None = None
    quantity: Annotated[int, Field(strict=True, ge=1, le=1000)]


class CorrectionInput(BaseModel):
    id: UUID
    quantity: Annotated[int, Field(strict=True, ge=-1000, le=-1)]
    expected_purchased: Annotated[int, Field(strict=True, ge=0)]


class SlotInput(BaseModel):
    id: UUID
    starts_at: AwareDatetime
    teacher_id: int | None = None


class SlotChange(BaseModel):
    revision: Annotated[int, Field(ge=1)]
    action: Literal["move", "close", "book", "cancel", "cancel_and_close", "cancel_past"]
    starts_at: AwareDatetime | None = None
    target_id: UUID | None = None
    target_revision: Annotated[int, Field(ge=1)] | None = None
    student_id: int | None = None


ADMIN_SLOT_ACTIONS = frozenset({"move", "close", "book", "cancel_and_close", "cancel_past"})


def require_role(principal, role):
    if principal["role"] != role:
        raise HTTPException(403, "Недостаточно прав")
    return principal["user_id"]


def lock_participants(db, *ids):
    # All writers take participant locks in the same order. SQLite reserves the
    # writer before the first read, PostgreSQL locks the relevant user rows.
    for participant_id in sorted(set(ids)):
        if db.scalar(select(User.id).where(User.id == participant_id, User.archived_at.is_(None)).with_for_update()) is None:
            raise HTTPException(404, "Участник не найден")


def commit(db, *, teacher_id=None, student_id=None, refresh_balance=False):
    assignment = active_assignments()
    if teacher_id is not None:
        teachers = (teacher_id,)
        if refresh_balance:
            # The student’s available balance is shared across assigned teachers.
            teachers = sorted({teacher_id, *db.scalars(assignment.with_only_columns(Assignment.teacher_id)
                                                       .where(Assignment.student_id == student_id))})
        students = set(db.scalars(assignment.with_only_columns(Assignment.student_id)
                                 .where(Assignment.teacher_id == teacher_id)))
        if student_id is not None:
            students.add(student_id)
    else:
        teachers = db.scalars(assignment.with_only_columns(Assignment.teacher_id)
                              .where(Assignment.student_id == student_id)).all()
        students = (student_id,)
    try:
        db.commit()
    except IntegrityError as error:
        db.rollback()
        raise HTTPException(409, "Данные изменились. Обновите расписание.") from error
    publish_schedule_update(teachers, students)


def expire_open_slots():
    """Close unused slots without touching booked lessons or balances."""
    with SessionLocal() as db:
        begin_serialized_write(db)
        now = int(time())
        expired = and_(LessonSlot.status == "open", LessonSlot.starts_at <= now)
        teachers = db.scalars(select(LessonSlot.teacher_id).where(expired).distinct()).all()
        for teacher_id in sorted(teachers):
            db.scalar(select(User.id).where(User.id == teacher_id).with_for_update())
        slots = db.scalars(select(LessonSlot).where(expired).with_for_update()).all()
        affected = {slot.teacher_id for slot in slots}
        for slot in slots:
            slot.status = "closed"
            slot.revision += 1
        students = db.scalars(active_assignments().with_only_columns(Assignment.student_id)
                              .where(Assignment.teacher_id.in_(affected))).all() if affected else []
        db.commit()
        if affected:
            publish_schedule_update(affected, students)


def active_assignments():
    return select(Assignment).where(Assignment.active.is_(True))


def student_totals_query(student_ids, now, teacher_id=None):
    ledger = union_all(*(select(entry.student_id, entry.quantity).where(entry.student_id.in_(student_ids))
                         for entry in (LessonGrant, LessonCorrection))).subquery()
    granted = (
        select(ledger.c.student_id, func.sum(ledger.c.quantity).label("total"))
        .group_by(ledger.c.student_id)
        .subquery()
    )
    relevant = LessonSlot.teacher_id == teacher_id if teacher_id is not None else LessonSlot.student_id.is_not(None)
    booked = (
        select(
            LessonSlot.student_id,
            func.count().label("total"),
            func.sum(case((and_(relevant, LessonSlot.ends_at <= now), 1), else_=0)).label("past"),
            func.sum(case((and_(relevant, LessonSlot.ends_at > now), 1), else_=0)).label("active"),
        )
        .where(LessonSlot.student_id.in_(student_ids))
        .group_by(LessonSlot.student_id)
        .subquery()
    )
    return (
        select(
            User.id, func.coalesce(granted.c.total, 0).label("purchased"),
            func.coalesce(booked.c.total, 0).label("used"),
            func.coalesce(booked.c.past, 0).label("past"),
            func.coalesce(booked.c.active, 0).label("active"),
        )
        .outerjoin(granted, granted.c.student_id == User.id)
        .outerjoin(booked, booked.c.student_id == User.id)
        .where(User.id.in_(student_ids))
    )


def student_totals(db, student_ids, now, teacher_id=None):
    if not student_ids:
        return {}
    rows = db.execute(student_totals_query(student_ids, now, teacher_id))
    return {row.id: {"purchased": row.purchased, "available": row.purchased - row.used,
                     "past": row.past, "active": row.active} for row in rows}


@router.get("/student-past")
def teacher_student_past(principal: PanelUser, db: Db):
    teacher_id = require_role(principal, "teacher")
    server_now = time()
    now = int(server_now)
    attached = db.scalars(active_assignments().with_only_columns(Assignment.student_id)
                          .where(Assignment.teacher_id == teacher_id).distinct()).all()
    totals = student_totals(db, attached, now)
    next_change = db.scalar(select(func.min(LessonSlot.ends_at)).where(
        LessonSlot.student_id.in_(attached), LessonSlot.status == "booked",
        LessonSlot.ends_at > now,
    )) if attached else None
    return {"past": {student_id: row["past"] for student_id, row in totals.items()},
            "active": {student_id: row["active"] for student_id, row in totals.items()},
            "queue": {student_id: row["available"] for student_id, row in totals.items()},
            "server_now": server_now, "next_counter_change_at": next_change}


@router.get("")
def schedule(principal: PanelUser, db: Db, participant_id: int | None = None,
             start: Annotated[AwareDatetime | None, Query()] = None,
             end: Annotated[AwareDatetime | None, Query()] = None, include_slots: bool = True):
    role = principal["role"]
    if role != "admin" and participant_id is not None:
        raise HTTPException(403, "Доступно только своё расписание")
    target_id = participant_id if role == "admin" else principal["user_id"]
    if target_id is None:
        raise HTTPException(422, "Выберите участника")
    server_now = time()
    now = int(server_now)
    start = start or datetime.now(UTC) - timedelta(days=14)
    end = end or start + timedelta(days=42)
    if not timedelta(0) < end - start <= timedelta(days=100):
        raise HTTPException(422, "Можно запросить расписание максимум на 100 дней")
    # One statement, including permissions scope, totals, labels and the visible slots.
    # Stack independent row sets instead of multiplying lessons by assignments.
    target = select(User.id, User.role).where(User.id == target_id, User.role.in_(("student", "teacher")))
    if role != "admin":
        target = target.where(User.archived_at.is_(None))
    target = target.cte("participant")
    teacher = select(target.c.role).scalar_subquery() == "teacher"
    attached = active_assignments().with_only_columns(Assignment.student_id).where(
        teacher, Assignment.teacher_id == target_id).distinct().cte("attached")
    teachers = active_assignments().with_only_columns(Assignment.teacher_id).where(
        ~teacher, Assignment.student_id == target_id).distinct().cte("teachers")
    students = select(attached.c.student_id).union_all(select(target.c.id).where(~teacher))
    balances = student_totals_query(students, now).subquery()
    upcoming = select(func.min(LessonSlot.ends_at)).where(
        LessonSlot.status == "booked", LessonSlot.starts_at > now - DURATION, LessonSlot.ends_at > now,
        or_(and_(teacher, LessonSlot.teacher_id == target_id), and_(~teacher, LessonSlot.student_id == target_id)),
    ).scalar_subquery()
    free = and_(LessonSlot.status == "open", LessonSlot.starts_at > now)
    open_scope = or_(and_(teacher, LessonSlot.teacher_id == target_id),
                     and_(~teacher, LessonSlot.teacher_id.in_(select(teachers.c.teacher_id))))
    # Numeric columns have a single meaning across all branches.
    parts = [
        select(literal("summary").label("kind"), literal(target_id).label("person"),
               cast(null(), String(36)).label("slot_id"),
               upcoming.label("next_change"), cast(null(), BigInteger).label("purchased"),
               cast(null(), BigInteger).label("used"), cast(null(), BigInteger).label("active"),
               cast(null(), BigInteger).label("past")),
        select(literal("open"), LessonSlot.teacher_id, LessonSlot.id, None, None, None, None, None)
        .where(open_scope, free),
        select(literal("balance"), balances.c.id, None, None, balances.c.purchased,
               balances.c.used, balances.c.active, balances.c.past),
        select(literal("booking"), LessonSlot.student_id, None, None, None, None,
               func.count().filter(LessonSlot.ends_at > now), func.count().filter(LessonSlot.ends_at <= now))
        .where(teacher, LessonSlot.teacher_id == target_id, LessonSlot.status == "booked")
        .group_by(LessonSlot.student_id),
    ]
    if role == "admin":
        parts.append(select(literal("teacher"), teachers.c.teacher_id, None, None, None, None, None, None))
    if include_slots:
        parts.append(select(literal("slot"), LessonSlot.student_id, LessonSlot.id, None, None, None, None, None)
                     .where(LessonSlot.starts_at >= int(start.timestamp()), LessonSlot.starts_at < int(end.timestamp()),
                            LessonSlot.status == "booked",
                            or_(and_(teacher, LessonSlot.teacher_id == target_id),
                                and_(~teacher, LessonSlot.student_id == target_id))))
    data = union_all(*parts).subquery()
    statement = (select(data, User.full_name, User.archived_at, User.role, User.created_at, User.moves_used,
                        User.move_period, LessonSlot, ScheduleSettings)
                 .select_from(target.join(data, true()))
                 .outerjoin(User, User.id == data.c.person)
                 .outerjoin(LessonSlot, LessonSlot.id == data.c.slot_id)
                 .outerjoin(ScheduleSettings, and_(data.c.kind == "summary", ScheduleSettings.id == 1))
                 .order_by(LessonSlot.starts_at, LessonSlot.id, User.full_name, User.id))
    result = db.execute(statement).all()
    if not result:
        raise HTTPException(404, "Участник не найден")
    participant = next(row for row in result if row.kind == "summary")
    policy = policy_values(participant.ScheduleSettings)
    next_change = participant.next_change
    assigned_teachers = []
    assigned_students = []
    slots = []
    open_slots = []
    start_at, end_at = int(start.timestamp()), int(end.timestamp())
    counter_details = {}
    counters = {}
    if participant.role == "teacher":
        counters = {"active": 0, "past": 0, "queue": 0, "open": 0}
        counter_details = {"open": [], "active": [], "past": [], "queue": []}
    for row in result:
        if row.kind in {"slot", "open"}:
            slot = row.LessonSlot
            is_open = row.kind == "open"
            item = {
                "id": slot.id, "teacher_id": slot.teacher_id,
                "starts_at": datetime.fromtimestamp(slot.starts_at, UTC),
                "ends_at": datetime.fromtimestamp(slot.ends_at, UTC),
                "status": "past" if slot.student_id and slot.ends_at <= now else slot.status,
                "student_name": row.full_name if not is_open and participant.role == "teacher" else None,
                "student_id": slot.student_id if participant.role == "teacher" else None,
                "revision": slot.revision,
                "free_change_until": slot.booking_grace_until if role != "admin" and slot.booking_grace_actor == target_id else None,
                "can_change": slot.starts_at > now,
            }
            if is_open:
                item["teacher_name"] = row.full_name
                open_slots.append(item)
                next_change = min(next_change or slot.starts_at, slot.starts_at)
                if start_at <= slot.starts_at < end_at and include_slots:
                    slots.append(item)
            else:
                slots.append(item)
        elif row.kind == "teacher" and row.role == "teacher" and row.archived_at is None:
            assigned_teachers.append({"id": row.person, "full_name": row.full_name})
        elif row.kind == "booking":
            for key, count in (("active", row.active), ("past", row.past)):
                if count:
                    counters[key] += count
                    counter_details[key].append({"name": row.full_name, "count": count})
        elif row.kind == "balance":
            available = row.purchased - row.used
            if participant.role == "student":
                counters = {"purchased": row.purchased, "available": available, "active": row.active, "past": row.past}
            else:
                counters["queue"] += available
                if row.archived_at is None:
                    assigned_students.append({"id": row.person, "full_name": row.full_name})
                    if available:
                        counter_details["queue"].append({"id": row.person, "name": row.full_name, "count": available})
    if participant.role == "teacher":
        counter_details["open"] = [int(slot["starts_at"].timestamp()) for slot in open_slots]
        counters["open"] = len(open_slots)
    notice_hours = policy[f"{role}_change_notice_hours"] if role in {"teacher", "student"} else 0
    quota = move_quota(participant, policy, server_now) if role != "admin" else None
    if quota and quota["limit"] and quota["remaining"] < quota["limit"]:
        next_change = min(next_change or quota["resets_at"], quota["resets_at"])
    return {"move_quota": quota, "counters": counters, "counter_details": counter_details, "assigned_teachers": assigned_teachers, "assigned_students": assigned_students, "server_now": server_now,
            "change_notice_hours": notice_hours,
            "change_notice_message": change_notice_message(notice_hours) if notice_hours else None,
            "next_counter_change_at": next_change, "slots": slots, "open_slots": open_slots}


@router.post("/students/{student_id}/grants")
def grant_lessons(student_id: int, payload: GrantInput, principal: SchoolStructure, db: Db):
    begin_serialized_write(db)
    lock_participants(db, student_id)
    if db.get(User, student_id).role != "student":
        raise HTTPException(404, "Ученик не найден")
    grant_id = str(payload.id)
    previous = db.get(LessonGrant, grant_id)
    if previous:
        if (previous.student_id, previous.quantity, previous.admin_id) != (
            student_id, payload.quantity, principal["admin_id"],
        ):
            raise HTTPException(409, "Начисление с таким идентификатором уже существует")
        return {"ok": True}
    if payload.expected_purchased is not None:
        purchased = student_totals(db, [student_id], int(time()))[student_id]["purchased"]
        if purchased != payload.expected_purchased:
            raise HTTPException(409, "Начисления изменились. Закройте окно и проверьте баланс ученика.")
    db.add(LessonGrant(id=grant_id, student_id=student_id, quantity=payload.quantity, admin_id=principal["admin_id"]))
    commit(db, student_id=student_id)
    balance_push(db, student_id, payload.quantity)
    return {"ok": True}


@router.post("/students/{student_id}/corrections")
def correct_lessons(student_id: int, payload: CorrectionInput, principal: SchoolStructure, db: Db):
    begin_serialized_write(db)
    lock_participants(db, student_id)
    if db.get(User, student_id).role != "student":
        raise HTTPException(404, "Ученик не найден")
    entry_id = str(payload.id)
    previous = db.get(LessonCorrection, entry_id)
    if previous:
        if (previous.student_id, previous.admin_id, previous.quantity) != (
            student_id, principal["admin_id"], payload.quantity,
        ):
            raise HTTPException(409, "Коррекция с таким идентификатором уже существует")
        return {"ok": True}
    totals = student_totals(db, [student_id], int(time()))[student_id]
    if totals["purchased"] != payload.expected_purchased:
        raise HTTPException(409, "Баланс изменился. Закройте окно и проверьте остаток.")
    if totals["available"] + payload.quantity < 0:
        raise HTTPException(409, "Можно списать только занятия без записи.")
    db.add(LessonCorrection(id=entry_id, student_id=student_id, admin_id=principal["admin_id"],
                            quantity=payload.quantity))
    commit(db, student_id=student_id)
    balance_push(db, student_id, payload.quantity)
    return {"ok": True}


def new_start(value):
    if value is None or value.microsecond or value.second or value.minute % 5:
        raise HTTPException(422, "Начало занятия должно быть на пятиминутной отметке")
    start = int(value.timestamp())
    if start <= time():
        raise HTTPException(422, "Нельзя открыть слот в прошедшем времени")
    return start


def ensure_no_overlap(db, column, participant_id, start, excluded=None, *, role):
    query = select(LessonSlot.id).where(
        column == participant_id,
        or_(LessonSlot.status == "booked", and_(LessonSlot.status == "open", LessonSlot.starts_at > time())),
        LessonSlot.starts_at < start + DURATION, LessonSlot.ends_at > start,
    )
    if excluded is not None:
        query = query.where(LessonSlot.id != excluded)
    if db.scalar(query.limit(1)):
        messages = {
            "teacher": ("Это время пересекается с другим слотом", "У ученика уже есть занятие в это время"),
            "student": ("Это время пересекается с другим слотом учителя", "Это время пересекается с другим вашим занятием"),
            "admin": ("Это время пересекается с другим слотом учителя", "Это время пересекается с другим занятием ученика"),
        }
        raise HTTPException(409, {"code": "schedule_overlap", "message": messages[role][int(column is LessonSlot.student_id)]})


@router.post("/slots")
def create_slot(payload: SlotInput, principal: PanelUser, db: Db):
    if principal["role"] == "admin":
        if not permits(principal, "school.manage"):
            raise HTTPException(403, "Недостаточно прав")
        if payload.teacher_id is None:
            raise HTTPException(422, "Выберите учителя")
        teacher_id = payload.teacher_id
    else:
        teacher_id = require_role(principal, "teacher")
    begin_serialized_write(db)
    lock_participants(db, teacher_id)
    if db.get(User, teacher_id).role != "teacher":
        raise HTTPException(404, "Учитель не найден")
    slot_id = str(payload.id)
    existing = db.get(LessonSlot, slot_id)
    if existing:
        if existing.teacher_id != teacher_id or existing.starts_at != int(payload.starts_at.timestamp()):
            raise HTTPException(409, "Слот с таким идентификатором уже существует")
        return {"ok": True}
    start = new_start(payload.starts_at)
    ensure_no_overlap(db, LessonSlot.teacher_id, teacher_id, start, role=principal["role"])
    db.add(LessonSlot(id=slot_id, teacher_id=teacher_id, starts_at=start, ends_at=start + DURATION))
    commit(db, teacher_id=teacher_id)
    return {"ok": True}


def move_lesson(db, slot, payload, role):
    start = new_start(payload.starts_at)
    if start == slot.starts_at:
        raise HTTPException(409, "Выберите другое время")
    if slot.status == "booked":
        ensure_no_overlap(db, LessonSlot.student_id, slot.student_id, start, slot.id, role=role)
        target = db.scalar(select(LessonSlot).where(
            LessonSlot.teacher_id == slot.teacher_id, LessonSlot.starts_at == start,
            LessonSlot.status == "open",
        ).with_for_update())
        if ((payload.target_id is not None and (target is None or target.id != str(payload.target_id)))
                or (payload.target_revision is not None and (target is None or target.revision != payload.target_revision))):
            raise HTTPException(409, "Выберите свободный слот своего учителя")
        if target is not None:
            target.student_id = slot.student_id
            target.status = "booked"
            target.revision += 1
            target.booking_grace_until = slot.booking_grace_until
            target.booking_grace_actor = slot.booking_grace_actor
            slot.booking_grace_until = slot.booking_grace_actor = None
            slot.student_id = None
            slot.status = "open" if role == "student" else "closed"
            return
    elif slot.status != "open":
        raise HTTPException(409, "Слот уже закрыт или запись отменена")
    ensure_no_overlap(db, LessonSlot.teacher_id, slot.teacher_id, start, slot.id, role=role)
    slot.starts_at, slot.ends_at = start, start + DURATION


@router.patch("/slots/{slot_id}")
def change_slot(slot_id: UUID, payload: SlotChange, principal: PanelUser, db: Db):
    refund = payload.action == "cancel_past"
    if refund and principal["role"] != "admin":
        raise HTTPException(403, "Только администратор может отменить прошедшее занятие")
    staff_cancel = refund or payload.action == "cancel_and_close"
    moving = payload.action == "move"
    student_move = moving and principal["role"] == "student"
    if student_move and (payload.target_id is None or payload.target_revision is None):
        raise HTTPException(403, "Выберите свободный слот своего преподавателя")
    staff_booking = payload.action == "book" and principal["role"] in {"admin", "teacher"}
    teacher_action = staff_cancel or payload.action == "close" or (moving and not student_move) or staff_booking
    admin_override = principal["role"] == "admin" and payload.action in ADMIN_SLOT_ACTIONS
    if admin_override:
        if not permits(principal, "school.manage"):
            raise HTTPException(403, "Недостаточно прав")
        actor = None
    else:
        actor = require_role(principal, "teacher" if teacher_action else "student")
    if staff_booking and payload.student_id is None:
        raise HTTPException(422, "Выберите ученика")
    begin_serialized_write(db)
    booking = db.execute(select(LessonSlot.teacher_id, LessonSlot.student_id)
                         .where(LessonSlot.id == str(slot_id))).one_or_none()
    if booking is None or (teacher_action and actor is not None and booking.teacher_id != actor):
        raise HTTPException(404, "Слот не найден")
    if student_move and booking.student_id != actor:
        raise HTTPException(404, "Запись не найдена")
    teacher_id = booking.teacher_id
    if staff_booking:
        student_id = payload.student_id
    else:
        student_id = booking.student_id if staff_cancel or moving else None if teacher_action else actor
    lock_participants(db, *(participant for participant in (teacher_id, actor, student_id)
                            if participant is not None))
    if staff_booking and db.get(User, student_id).role != "student":
        raise HTTPException(404, "Ученик не найден")
    slot = db.get(LessonSlot, str(slot_id))
    if slot is None:
        raise HTTPException(404, "Слот не найден")
    if staff_booking or not teacher_action or (moving and student_id is not None):
        # A former student can still cancel their own future booking.
        if payload.action == "cancel":
            allowed = slot.student_id == actor
        else:
            allowed = db.scalar(active_assignments().with_only_columns(Assignment.id).where(
                Assignment.teacher_id == teacher_id, Assignment.student_id == student_id,
            ).limit(1).with_for_update()) is not None
        if not allowed:
            raise HTTPException(404, "Слот не найден")
    now = time()
    if refund and (slot.status != "booked" or slot.student_id is None or slot.ends_at > now):
        raise HTTPException(409, "Можно отменить только завершённое занятие с учеником")
    if (slot.revision != payload.revision or (slot.starts_at <= now and not refund and not (
                slot.status == "open" and teacher_action and not admin_override and not staff_cancel))
            or ((staff_cancel or moving) and slot.student_id != student_id)):
        raise HTTPException(409, "Слот изменился или занятие уже началось")
    quota = None
    if not admin_override and slot.status == "booked" and payload.action in {"cancel", "cancel_and_close", "move"}:
        policy = schedule_policy(db)
        notice = policy[f"{principal['role']}_change_notice_hours"]
        if notice and slot.starts_at - now < notice * 3600:
            raise HTTPException(409, {"code": "change_notice", "message": change_notice_message(notice)})
        free_change = slot.booking_grace_actor == actor and now < (slot.booking_grace_until or 0)
        quota = move_quota(db.get(User, actor), policy, now, consume=not free_change)
    if staff_cancel or payload.action == "cancel":
        # Removing the booking restores one available lesson in student_totals.
        # A separate grant would count the refund twice.
        if slot.status != "booked":
            raise HTTPException(409, "Запись уже отменена")
        slot.student_id = None
        slot.booking_grace_until = slot.booking_grace_actor = None
        slot.status = "closed" if staff_cancel else "open"
    elif moving:
        if student_move and slot.status != "booked":
            raise HTTPException(409, "Запись уже отменена")
        move_lesson(db, slot, payload, principal["role"])
    elif slot.status != "open":
        raise HTTPException(409, "Слот уже занят или закрыт")
    elif payload.action == "close":
        slot.status = "closed"
    else:
        if student_totals(db, [student_id], int(time()))[student_id]["available"] <= 0:
            raise HTTPException(409, "Нет доступных занятий для записи")
        ensure_no_overlap(db, LessonSlot.student_id, student_id, slot.starts_at, role=principal["role"])
        slot.student_id = student_id
        slot.status = "booked"
        slot.booking_grace_actor = actor
        slot.booking_grace_until = int(now) + BOOKING_GRACE_SECONDS if actor is not None else None
    slot.revision += 1
    notification_start = int(payload.starts_at.timestamp()) if moving else slot.starts_at
    commit(db, teacher_id=teacher_id, student_id=student_id, refresh_balance=refund)
    if student_id is not None and (staff_cancel or payload.action in {"book", "move", "cancel"}):
        lesson_push(db, "booking" if payload.action == "book" else "change", "cancel_and_close" if refund else payload.action,
                    teacher_id, student_id, notification_start,
                    (principal["role"], principal["admin_id"] if admin_override else actor))
    return {"ok": True, "move_quota": quota} if quota else {"ok": True}
