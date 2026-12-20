"""Indexed Main DB outbox. Runtime enqueue is at least once after crash."""

import asyncio
import json
import logging
import time

from sqlalchemy import exists, select

from app.core.database import SessionLocal
from app.event_hub import publish_chat_update
from app.models import CalendarRule, Lesson, LessonEvent, LessonPack
from app.modules.notifications.service import schedule_push

from .calendar import event, extend, lock, policy, stamp
from .delivery import current, enqueue

logger = logging.getLogger(__name__)


def tick(now, renew=False):
    if renew:
        with SessionLocal() as db:
            students = db.scalars(
                select(CalendarRule.student)
                .where(
                    CalendarRule.active,
                    CalendarRule.student.in_(
                        select(LessonPack.student).where(LessonPack.available > 0)
                    ),
                )
                .distinct()
            ).all()
        for student in students:
            with SessionLocal.begin() as db:
                lock(db)
                extend(db, student, now, 0)
    # Poll the three indexed queues in one round trip. Recheck under the lock
    # before claiming lessons and fetch events after any new ones were created.
    with SessionLocal() as db:
        reminders, pending, events = db.execute(
            select(
                exists().where(Lesson.reminder <= now),
                exists().where(Lesson.pending <= now),
                exists().where(LessonEvent.due <= now),
            )
        ).one()
    if not (reminders or pending or events):
        return
    for field, due in (("reminder", reminders), ("pending", pending)):
        if not due:
            continue
        stmt = select(Lesson).where(getattr(Lesson, field) <= now).limit(40)
        with SessionLocal.begin() as db:
            lock(db)
            for l in db.scalars(stmt):
                setattr(l, field, None)
                before = field == "reminder"
                if l.status != "scheduled" or (before and now >= l.start):
                    continue
                event(
                    db,
                    f"{field}:{l.id}:{l.version}",
                    0,
                    l.student,
                    now,
                    ("Скоро урок " if before else "Подтвердите занятие ") + stamp(l.start),
                    l,
                    targets=[l.teacher, l.student] if before else [l.teacher],
                    version=l.version,
                )
    with SessionLocal() as db:
        ids = db.scalars(
            select(LessonEvent.id).where(LessonEvent.due <= now).order_by(LessonEvent.due).limit(50)
        ).all()
    for i in ids:
        with SessionLocal.begin() as db:
            lock(db)
            e = db.get(LessonEvent, i)
            if e.due is None or e.due > now:
                continue
            e.due = None
            l = db.get(Lesson, e.lesson) if e.lesson else None
            if not current(db, e, now):
                continue
            publish_chat_update(
                i,
                "schedule",
                action="schedule",
                audience={"teacher_id": l.teacher if l else None, "student_id": e.student},
            )
            config = policy(db, e.student)
            enqueue(db, e, config)
            if config["push"]:
                try:
                    schedule_push(
                        db,
                        json.loads(e.recipients),
                        "Расписание",
                        e.reason,
                        strict=True,
                        schedule_event=i,
                    )
                except Exception:
                    logger.exception("Retry schedule event %s", i)
                    e.due = now + 60


async def run():
    next_refresh = 0
    while True:
        now = int(time.time())
        try:
            await asyncio.to_thread(tick, now, now >= next_refresh)
            if now >= next_refresh:
                next_refresh = now + 3600
        except Exception:
            logger.exception("Schedule worker will retry")
        await asyncio.sleep(10)
