import json
import time
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.models import (
    Administrator,
    Assignment,
    CalendarRule,
    Lesson,
    LessonEvent,
    LessonPack,
    SchoolPolicy,
    User,
)
from app.modules.dependencies import Db, PanelUser

from .calendar import (
    DAY,
    assigned,
    availability,
    check,
    event,
    extend,
    lock,
    occurrences,
    policy,
    reserve,
    stamp,
)

router = APIRouter(prefix="/api/scheduling")


class Settings(BaseModel):
    moves: int | None = Field(None, ge=-1)
    deadline: int | None = Field(None, ge=0, le=43200)
    free: int | None = Field(None, ge=0, le=43200)
    cancel: bool | None = None
    notice: int | None = Field(None, ge=0, le=10080)
    push: bool | None = None
    telegram: bool | None = None
    max: bool | None = None


class Command(BaseModel):
    token: UUID
    action: str
    teacher: int = 0
    student: int = 0
    id: int = 0
    start: int = Field(0, ge=0, le=4102444800)
    minutes: int = Field(50, ge=1, le=1440)
    count: int = Field(1, ge=-10000, le=10000)
    moves: int | None = Field(None, ge=-1, le=100000)
    weekly: bool = False
    zone: str = "UTC"
    reason: str = Field("", max_length=300)
    confirm: bool = False
    settings: Settings = Field(default_factory=Settings)


def access(user, t, s):
    if user["role"] != "admin" and user["user_id"] != {"teacher": t, "student": s}.get(
        user["role"]
    ):
        raise HTTPException(403, "Нет доступа")


@router.get("/people")
def people(db: Db, user: PanelUser, q: str = ""):
    stmt = select(Assignment.teacher_id, Assignment.student_id).where(Assignment.active)
    admin = user["role"] == "admin"
    if not admin:
        stmt = stmt.where(getattr(Assignment, user["role"] + "_id") == user["user_id"])
    pairs = db.execute(stmt).all()
    users = select(User.id, User.full_name, User.role).where(User.role.in_(["teacher", "student"]))
    if not admin:
        users = users.where(User.id.in_({user["user_id"], *(i for pair in pairs for i in pair)}))
    admins = []
    if admin:
        admins = [
            {"id": i, "name": n, "number": a, "active": active}
            for i, n, a, active in db.execute(
                select(User.id, User.full_name, Administrator.admin_number, Administrator.active)
                .join(Administrator)
                .order_by(Administrator.admin_number)
            )
            if not q
            or q.upper() == f"#A{a}"
            or (not q.startswith("#") and q.casefold() in n.casefold())
        ]
    return {
        "pairs": [list(p) for p in pairs],
        "users": [{"id": i, "name": n, "role": r} for i, n, r in db.execute(users)],
        "admins": admins,
    }


@router.get("")
def calendar(
    db: Db,
    user: PanelUser,
    begin: int,
    end: int,
    teacher: int = 0,
    student: int = 0,
    minutes: int = 50,
    ignore: int = 0,
):
    check(
        0 < begin < end <= 4102444800 and end - begin <= 31 * DAY and 1 <= minutes <= 1440,
        "Некорректный диапазон",
    )
    t, s = teacher, student
    access(user, t, s)
    if user["role"] != "admin" and t and s:
        check(assigned(db, t, s), "Нет назначения")
    now = int(time.time())
    stmt = select(Lesson).where(
        Lesson.start < end, Lesson.start >= begin - DAY, Lesson.finish > begin
    )
    if t:
        stmt = stmt.where(Lesson.teacher == t)
    if s:
        stmt = stmt.where(Lesson.student == s)
    if user["role"] == "teacher":
        stmt = stmt.where(
            Lesson.student.in_(
                select(Assignment.student_id).where(Assignment.teacher_id == t, Assignment.active)
            )
        )
    config = policy(db, s)
    lessons = [
        {
            "id": l.id,
            "start": l.start,
            "finish": l.finish,
            "teacher": l.teacher,
            "student": l.student,
            "status": l.status,
            "pack": l.pack,
            "series": l.series,
        }
        for l in db.scalars(stmt.order_by(Lesson.start))
    ]
    packs = (
        db.scalars(select(LessonPack).where(LessonPack.student == s).order_by(LessonPack.id)).all()
        if s
        else []
    )
    history = []
    if user["role"] == "admin":
        history = [
            {
                "reason": e.reason,
                "actor": e.actor,
                "time": e.created,
                "lesson": e.lesson,
                "pack": e.pack,
            }
            for e in db.scalars(
                select(LessonEvent)
                .where(LessonEvent.student == s)
                .order_by(LessonEvent.id.desc())
                .limit(100)
            )
        ]
    slots = []
    if t and s and assigned(db, t, s):
        if ignore:
            moving = db.get(Lesson, ignore)
            check(
                moving
                and moving.teacher == t
                and moving.student == s
                and moving.status == "scheduled",
                "Недоступное занятие",
            )
            check(moving.finish - moving.start == minutes * 60, "Длительность переноса фиксирована")
        free = availability(db, t, s, begin, end, ignore)
        slots = [
            x
            for x in range((max(begin, now + 1) + 299) // 300 * 300, end, 300)
            if x + minutes * 60 <= end and free(x, x + minutes * 60)
        ]
    rules = []
    if t and user["role"] != "student":
        for r in db.scalars(
            select(CalendarRule).where(
                CalendarRule.teacher == t,
                (CalendarRule.active | (CalendarRule.kind == "paused")),
                CalendarRule.start < end,
                (CalendarRule.weekly | (CalendarRule.start >= begin - DAY)),
            )
        ):
            for x, y in occurrences(r, begin, end):
                rules.append(
                    {"id": r.id, "start": x, "finish": y, "kind": r.kind, "weekly": r.weekly}
                )
    return {
        "lessons": lessons,
        "packs": packs,
        "history": history,
        "slots": slots,
        "settings": config,
        "rules": rules,
    }


@router.post("")
def change(c: Command, db: Db, user: PanelUser):
    with db.begin():
        lock(db)
        key = f"{user['user_id']}:{c.token}"
        if not db.scalar(select(LessonEvent.id).where(LessonEvent.request == key)):
            execute(db, user, c, key, int(time.time()))
    return {"ok": True}


def execute(db, user, c, key, now):
    actor = user["user_id"]
    role = user["role"]
    admin = role == "admin"
    t, s, x, m, a = c.teacher, c.student, c.start, c.minutes, c.action
    if a in ("grant", "adjust", "moves", "policy"):
        check(admin, "Только администратор")
        if s or a != "policy":
            check(
                db.scalar(select(User.id).where(User.id == s, User.role == "student")),
                "Выберите ученика",
            )
        if a == "policy":
            cfg = c.settings.model_dump(exclude_none=True)
            db.merge(SchoolPolicy(id=s, settings=json.dumps(cfg)))
            db.flush()
            stmt = select(Lesson).where(Lesson.reminder.is_not(None), Lesson.start > now)
            if s:
                stmt = stmt.where(Lesson.student == s)
            notices = {
                row.id: json.loads(row.settings).get("notice")
                for row in db.scalars(select(SchoolPolicy))
            }
            default = notices.get(0) if notices.get(0) is not None else 20
            for l in db.scalars(stmt):
                minutes = notices.get(l.student)
                l.reminder = l.start - (minutes if minutes is not None else default) * 60
            event(db, key, actor, s, now, "Правила " + json.dumps(cfg), targets=[])
            return
        if a == "grant":
            check(c.count > 0, "Количество должно быть положительным")
            p = LessonPack(
                student=s,
                available=c.count,
                minutes=m,
                moves=c.moves if c.moves is not None else policy(db, s)["moves"],
            )
            db.add(p)
            db.flush()
            reason = f"Начислено {c.count} × {m} мин, переносов {p.moves}"
        else:
            p = db.get(LessonPack, c.id)
            check(p and p.student == s and c.reason.strip(), "Нужны пакет и причина")
            if a == "moves":
                check(c.moves is not None, "Укажите лимит")
                reason = f"Переносы {p.moves} → {c.moves}"
                p.moves = c.moves
            else:
                check(p.available + c.count >= 0, "Недостаточно уроков")
                reason = f"Корректировка {c.count:+}"
                p.available += c.count
        event(db, key, actor, s, now, reason + " " + c.reason, p=p)
        extend(db, s, now, actor)
        return
    if a in (
        "work", "break", "series", "stop", "pause", "resume", "exclude", "book", "edit_window"
    ):
        access(user, t, s)
        if a in ("series", "book"):
            check(s and t and assigned(db, t, s), "Нет назначения")
        if a == "book":
            reserve(db, t, s, x, m, now, key, actor)
            return
        check(
            role != "student"
            and db.scalar(select(User.id).where(User.id == t, User.role == "teacher")),
            "Выберите преподавателя",
        )
        if a in ("stop", "pause", "resume", "exclude", "edit_window"):
            r = db.get(CalendarRule, c.id)
            check(r and r.teacher == t, "Нет правила")
            if a == "edit_window":
                check(
                    r.active and not r.weekly and r.kind in ("work", "break")
                    and r.start > now and x > now,
                    "Можно изменить только будущее разовое рабочее окно или перерыв",
                )
                old_window = f"{stamp(r.start)} · {r.minutes} мин"
                r.start, r.minutes = x, m
            elif a in ("pause", "resume"):
                check(
                    r.kind == ("series" if a == "pause" else "paused")
                    and assigned(db, t, r.student),
                    "Серия недоступна",
                )
                r.active = a == "resume"
                r.kind = "series" if r.active else "paused"
            elif a == "stop":
                r.active = False
                if r.kind == "paused":
                    r.kind = "series"
            else:
                check(
                    not db.scalar(
                        select(Lesson.id).where(
                            Lesson.series == r.id,
                            Lesson.occurrence == x,
                            Lesson.status == "scheduled",
                        )
                    ),
                    "Сначала перенесите или отмените занятие",
                )
                r.exceptions = json.dumps(sorted({*json.loads(r.exceptions), x}))
        else:
            try:
                ZoneInfo(c.zone)
            except (ZoneInfoNotFoundError, ValueError):
                raise HTTPException(422, "Неизвестный часовой пояс") from None
            check(x and (a != "series" or x > now), "Проверьте начало")
            r = CalendarRule(
                teacher=t,
                student=s if a == "series" else None,
                start=x,
                minutes=m,
                zone=c.zone,
                kind=a,
                weekly=c.weekly or a == "series",
            )
            db.add(r)
        db.flush()
        if a == "series":
            check(availability(db, t, s, x, x + m * 60, series=r.id)(x, x + m * 60), "Время занято")
        if a in ("break", "edit_window") or (a in ("stop", "pause", "resume", "exclude") and r.kind == "work"):
            # Check only working hours and breaks. Existing bookings already exclude each other.
            windows = db.scalars(
                select(CalendarRule).where(
                    CalendarRule.teacher == t,
                    CalendarRule.active,
                    CalendarRule.kind.in_(["work", "break"]),
                )
            ).all()
            conflicts = []
            for lesson in db.scalars(
                select(Lesson).where(
                    Lesson.teacher == t, Lesson.status == "scheduled", Lesson.finish > now
                )
            ):
                covered = False
                blocked = False
                for window in windows:
                    for low, high in occurrences(window, lesson.start, lesson.finish):
                        if window.kind == "break":
                            blocked = True
                        elif low <= lesson.start and high >= lesson.finish:
                            covered = True
                if blocked or not covered:
                    conflicts.append(stamp(lesson.start))
            check(
                not conflicts, "Сначала перенесите или отмените с возвратом " + ", ".join(conflicts)
            )
        reason = f"{a} #{r.id} {stamp(r.start)}"
        if a == "edit_window":
            reason = f"Изменение окна #{r.id}: {old_window} → {stamp(r.start)} · {r.minutes} мин"
        event(db, key, actor, r.student or 0, now, reason, targets=[])
        if a in ("series", "resume"):
            extend(db, r.student, now, actor)
        return
    l = db.get(Lesson, c.id)
    check(l, "Нет занятия")
    t, s = l.teacher, l.student
    access(user, t, s)
    if role == "teacher":
        check(assigned(db, t, s), "Нет назначения")
    check(l.status == "scheduled", "Урок уже закрыт")
    p = db.get(LessonPack, l.pack)
    cfg = policy(db, s)
    if a == "move":
        if x == l.start:
            event(db, key, actor, s, now, "Время не изменено", l, targets=[])
            return
        check(
            min(l.start, x) > now and assigned(db, t, s),
            "Нужно будущее время и действующее назначение",
        )
        y = x + l.finish - l.start
        check(availability(db, t, s, x, y, l.id)(x, y), "Время занято")
        if role == "student":
            check(
                l.start - now >= cfg["deadline"] * 60 and p.moves != 0,
                "Истёк срок или лимит переносов",
            )
            if p.moves > 0:
                p.moves -= 1
                if not p.moves:
                    event(db, "limit:" + key, actor, s, now, "Переносы закончились", l, targets=[s])
        reason = f"Перенос {stamp(l.start)} → {stamp(x)}, остаток {p.moves}"
        l.start, l.finish, l.reminder, l.pending = x, y, x - cfg["notice"] * 60, y
    else:
        check(a in ("complete", "absent", "cancel"), "Неизвестная операция")
        charge = a != "cancel"
        if charge:
            check(role != "student" and now >= l.finish, "Подтверждение после окончания")
        elif role == "student":
            check(cfg["cancel"] and now < l.start, "Самостоятельная отмена недоступна")
            charge = l.start - now < cfg["free"] * 60
            check(not charge or c.confirm, "Поздняя отмена спишет урок")
        elif admin and l.start - now < cfg["free"] * 60:
            check(c.reason.strip(), "Укажите причину возврата")
        p.reserved -= 1
        if charge:
            p.used += 1
        else:
            p.available += 1
        l.status = (
            "completed"
            if a == "complete"
            else ("cancelled_with_charge" if charge else "cancelled_without_charge")
        )
        l.pending = l.reminder = None
        reason = (
            {"complete": "Проведено", "absent": "Неявка ученика", "cancel": "Отмена"}[a]
            + " "
            + stamp(l.start)
            + (" списание" if charge else " возврат")
        )
    if l.series and (a == "move" or a == "cancel"):
        rule = db.get(CalendarRule, l.series)
        rule.exceptions = json.dumps(sorted({*json.loads(rule.exceptions), l.occurrence}))
    l.version += 1
    event(db, key, actor, s, now, reason + " " + c.reason, l)
