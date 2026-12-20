import json
from bisect import bisect_left, bisect_right
from datetime import datetime, timedelta
from itertools import accumulate
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy import or_, select

from app.models import (
    Administrator,
    Assignment,
    CalendarRule,
    Lesson,
    LessonEvent,
    LessonPack,
    SchoolPolicy,
)

DAY = 86400
DEFAULT = {
    "moves": -1,
    "deadline": 180,
    "free": 360,
    "cancel": True,
    "notice": 20,
    "push": True,
    "telegram": False,
    "max": False,
}


def check(valid, reason):
    if not valid:
        raise HTTPException(409, reason)


def lock(db):
    if db.get_bind().dialect.name == "postgresql":
        db.connection().exec_driver_sql("LOCK TABLE lessons IN SHARE ROW EXCLUSIVE MODE")
    else:
        db.connection().exec_driver_sql("UPDATE lessons SET version=version WHERE 0")


def policy(db, s):
    return DEFAULT | {
        k: v
        for i in dict.fromkeys([0, s])
        if (r := db.get(SchoolPolicy, i))
        for k, v in json.loads(r.settings).items()
    }


def assigned(db, t, s):
    return db.scalar(
        select(Assignment.id)
        .where(Assignment.teacher_id == t, Assignment.student_id == s, Assignment.active)
        .limit(1)
        .with_for_update()
    )


def occurrences(r, a, b):
    zone = ZoneInfo(r.zone)
    origin = datetime.fromtimestamp(r.start, zone)
    d = origin
    if r.weekly:
        weeks = max(0, ((datetime.fromtimestamp(a, zone).date() - origin.date()).days - 1) // 7)
        d += timedelta(weeks=weeks)
    excluded = json.loads(r.exceptions)
    while (x := int(d.timestamp())) < b:
        end = x + r.minutes * 60
        if (
            end > a
            and x not in excluded
            and datetime.fromtimestamp(x, zone).replace(tzinfo=None) == d.replace(tzinfo=None)
        ):
            yield x, end
        if not r.weekly:
            break
        d += timedelta(weeks=1)


def availability(db, t, s, a, b, ignore=None, series=None):
    work = []
    busy = []
    rules = db.scalars(
        select(CalendarRule).where(
            CalendarRule.active,
            or_(CalendarRule.teacher == t, CalendarRule.student == s),
            CalendarRule.start < b,
            or_(CalendarRule.weekly, CalendarRule.start >= a - DAY),
        )
    )
    for r in rules:
        if r.id == series:
            continue
        (work if r.kind == "work" else busy).extend(occurrences(r, a, b))
    for l in db.scalars(
        select(Lesson).where(
            or_(Lesson.teacher == t, Lesson.student == s),
            Lesson.status == "scheduled",
            Lesson.start >= a - DAY,
            Lesson.start < b,
            Lesson.finish > a,
        )
    ):
        if l.id != ignore:
            busy.append((l.start, l.finish))
    return slot_checker(work, busy)


def slot_checker(work, busy):
    """Index intervals once for all candidate starts in the requested window."""

    def index(intervals):
        ordered = sorted(intervals)
        starts = [start for start, _ in ordered]
        ends = list(accumulate((end for _, end in ordered), max, initial=0))
        return starts, ends

    starts, ends = index(work)
    blocked, releases = index(busy)

    def free(x, y):
        # One work interval must contain the lesson. Adjacent breaks are allowed.
        return ends[bisect_right(starts, x)] >= y and releases[bisect_left(blocked, y)] <= x

    return free


def event(db, key, actor, s, now, reason, l=None, p=None, targets=None, version=None):
    if targets is None:
        targets = [s, l.teacher] if l else [s]
    db.add(
        LessonEvent(
            request=key,
            actor=actor,
            student=s,
            created=now,
            reason=reason,
            lesson=l.id if l else None,
            pack=p.id if p else (l.pack if l else None),
            recipients=json.dumps(targets),
            due=now if targets else None,
            version=version,
        )
    )
    db.flush()


def stamp(x):
    return datetime.fromtimestamp(x, ZoneInfo("UTC")).strftime("%d.%m.%Y %H:%M UTC")


def reserve(db, t, s, x, m, now, key, actor, series=None):
    y = x + m * 60
    if x <= now or not availability(db, t, s, x, y, series=series)(x, y):
        if series is not None:
            return
        raise HTTPException(409, "Время недоступно")
    p = db.scalar(
        select(LessonPack)
        .where(LessonPack.student == s, LessonPack.minutes == m, LessonPack.available > 0)
        .order_by(LessonPack.id)
        .limit(1)
    )
    if not p and series is not None:
        return
    check(p, "Нет доступных уроков этой длительности")
    p.available -= 1
    p.reserved += 1
    l = Lesson(
        teacher=t,
        student=s,
        start=x,
        finish=y,
        pack=p.id,
        series=series,
        occurrence=x if series else None,
        reminder=x - policy(db, s)["notice"] * 60,
        pending=y,
    )
    db.add(l)
    db.flush()
    event(db, key, actor, s, now, "Резерв урока " + stamp(x), l)
    if not p.available and not db.scalar(
        select(LessonPack.id).where(LessonPack.student == s, LessonPack.available > 0).limit(1)
    ):
        admins = db.scalars(select(Administrator.user_id).where(Administrator.active)).all()
        event(db, "empty:" + key, actor, s, now, "Нет доступных уроков", l, targets=[t, s, *admins])


def extend(db, s, now, actor):
    future = []
    for r in db.scalars(select(CalendarRule).where(CalendarRule.active, CalendarRule.student == s)):
        future.extend((x, r.id, r) for x, y in occurrences(r, now, now + 28 * DAY) if x > now)
    if not future:
        return
    existing = set(
        db.execute(
            select(Lesson.series, Lesson.occurrence).where(
                Lesson.series.in_({i for _, i, _ in future}),
                Lesson.occurrence > now,
                Lesson.occurrence < now + 28 * DAY,
            )
        ).all()
    )
    teachers = set(
        db.scalars(
            select(Assignment.teacher_id)
            .where(Assignment.student_id == s, Assignment.active)
            .with_for_update()
        )
    )
    for x, i, r in sorted(future):
        if (i, x) not in existing and r.teacher in teachers:
            reserve(db, r.teacher, s, x, r.minutes, now, f"weekly:{i}:{x}", actor, i)
