"""Lesson notifications use the existing leased Web Push delivery queue."""
import logging
from datetime import UTC, datetime
from urllib.parse import urlencode

from sqlalchemy import select
from sqlalchemy.orm import aliased
from sqlalchemy.exc import SQLAlchemyError

from app.core import database
from app.models import LessonSlot, User
from app.modules.notifications import vapid
from app.modules.notifications.preferences import MINUTES, settings_for
from app.modules.notifications.service import schedule_push

TITLE = "UknowSchool"
logger = logging.getLogger(__name__)


def plural(number, one, few, many):
    return many if 11 <= number % 100 <= 14 else one if number % 10 == 1 else few if 2 <= number % 10 <= 4 else many


def short_name(name):
    name = " ".join((name or "Участник").split())
    return name if len(name) <= 24 else name[:23].rstrip() + "…"


def calendar_url(start, participant=None):
    query = {"lessonAt": datetime.fromtimestamp(start, UTC).isoformat()}
    if participant is not None:
        query["participant"] = participant
    return "/schedule?" + urlencode(query)


def balance_push(db, student_id, quantity):
    count = abs(quantity)
    action = "Начислено" if quantity > 0 else "Списано"
    schedule_push(db, [student_id], TITLE,
        f"{action} {count} {plural(count, 'урок', 'урока', 'уроков')}", "/schedule", category="balance")


def lesson_push(db, category, action, teacher_id, student_id, start, actor):
    if not vapid.VAPID_PRIVATE_KEY:
        return
    try:
        names = dict(db.execute(select(User.id, User.full_name).where(
            User.id.in_((teacher_id, student_id)),
        )).all())
    except SQLAlchemyError:
        logger.warning("Schedule push names unavailable; lesson change committed")
        return
    student, teacher = short_name(names.get(student_id)), short_name(names.get(teacher_id))
    if category == "booking":
        bodies = {"teacher": f"Записался ученик: {student}", "admin": f"Новая запись: {student} → {teacher}"}
        recipients = [teacher_id]
    else:
        text = "Урок перенесён" if action == "move" else "Урок отменён"
        bodies = {"student": text, "teacher": f"{text}: {student}", "admin": f"{text}: {student} → {teacher}"}
        recipients = [teacher_id, student_id]
    schedule_push(db, recipients, TITLE, "", calendar_url(start), include_admin=True,
        category=category, participants=(student_id, teacher_id), role_bodies=bodies,
        admin_url=calendar_url(start, student_id), exclude_actor=actor, lesson_start=start)


def enqueue_due_reminders(now=None):
    if not vapid.VAPID_PRIVATE_KEY:
        return
    now = now or datetime.now(UTC)
    timestamp = int(now.timestamp())
    student = aliased(User)
    teacher = aliased(User)
    with database.SessionLocal() as db:
        rows = db.execute(select(LessonSlot, student.full_name).join(
            student, student.id == LessonSlot.student_id,
        ).join(teacher, teacher.id == LessonSlot.teacher_id).where(
            LessonSlot.status == "booked", LessonSlot.starts_at > timestamp,
            LessonSlot.starts_at <= timestamp + max(MINUTES) * 60,
            student.archived_at.is_(None), teacher.archived_at.is_(None),
        )).all()
        accounts = {(role, uid) for slot, _ in rows for role, uid in (
            ("student", slot.student_id), ("teacher", slot.teacher_id))}
        settings = settings_for(db, accounts, "reminder")
        for slot, name in rows:
            for role, uid in (("student", slot.student_id), ("teacher", slot.teacher_id)):
                setting = settings[(role, uid)]
                minutes = setting["minutes"]
                # Allow a short grace period for worker restarts, not hours of stale reminders.
                due = slot.starts_at - minutes * 60
                if not setting["enabled"] or not 0 <= timestamp - due < 90:
                    continue
                interval = f"{minutes} {plural(minutes, 'минуту', 'минуты', 'минут')}"
                body = f"Урок через {interval}"
                if role == "teacher":
                    body += f": {short_name(name)}"
                schedule_push(db, [uid], TITLE, body, calendar_url(slot.starts_at),
                    category="reminder", participants=(slot.student_id, slot.teacher_id), lesson_start=slot.starts_at,
                    reminder={"id": slot.id, "revision": slot.revision, "starts_at": slot.starts_at, "minutes": minutes})
