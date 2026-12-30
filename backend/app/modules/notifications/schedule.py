"""Lesson notifications use the existing leased Web Push delivery queue."""
import logging
from datetime import UTC, datetime
from urllib.parse import urlencode

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import aliased

from app.core import database
from app.models import LessonSlot, ScheduleSettings, User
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
    action = ("Начислен" if count % 10 == 1 and count % 100 != 11 else "Начислено") if quantity > 0 else ("Списан" if count % 10 == 1 and count % 100 != 11 else "Списано")
    schedule_push(db, [student_id], TITLE,
        f"{action} {count} {plural(count, 'урок', 'урока', 'уроков')}", "/schedule", category="balance")


def lesson_push(db, category, action, teacher_id, student_id, start, actor):
    if not vapid.VAPID_PRIVATE_KEY:
        return
    by_admin = actor[0] == "admin"
    audience = "both"
    selected = None
    try:
        if by_admin:
            policy = db.get(ScheduleSettings, 1)
            if policy:
                audience, selected = policy.lesson_recipients, policy.lesson_recipient_ids
                if not policy.lesson_push_enabled:
                    audience = "none"
        names = dict(db.execute(select(User.id, User.full_name).where(
            User.id.in_((teacher_id, student_id)),
        )).all())
    except (SQLAlchemyError, ValueError):
        logger.warning("Schedule push data unavailable; lesson change committed")
        return
    student, teacher = short_name(names.get(student_id)), short_name(names.get(teacher_id))
    if category == "booking":
        event = "Новая запись"
        label = "Запись"
        student_text = (f"Администратор записал вас на урок. Преподаватель: {teacher}" if by_admin
                        else f"Вас записали на урок. Преподаватель: {teacher}")
        teacher_text = (f"Администратор записал к вам ученика: {student}" if by_admin
                        else f"Ученик записался на урок: {student}")
    else:
        event = "Урок перенесён" if action == "move" else "Урок отменён"
        label = "Перенос" if action == "move" else "Отмена"
        verb = "перенёс" if action == "move" else "отменил"
        student_text = (f"Администратор {verb} урок." if by_admin
                        else ("Время начала урока изменилось" if action == "move" else "Преподаватель отменил урок."))
        teacher_text = (f"Администратор {verb} урок. Ученик: {student}" if by_admin
                        else f"По инициативе ученика: {student}")
    if actor[0] == "teacher":
        admin_text = f"{label} преподавателем: {teacher} → {student}"
    elif by_admin:
        admin_text = f"{label} администратором: {student} → {teacher}"
    elif category == "booking":
        admin_text = f"Самозапись: {student} → {teacher}"
    else:
        admin_text = f"{label} учеником: {student} → {teacher}"
    bodies = {"student": student_text, "teacher": teacher_text, "admin": admin_text}
    recipients = [uid for role, uid in (("teacher", teacher_id), ("student", student_id))
                  if audience in ("both", role) and (selected is None or uid in selected) and (role, uid) != actor]
    schedule_push(db, recipients, event, "", calendar_url(start), include_admin=True,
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
                if minutes >= 120:
                    hours = minutes // 60
                    interval = f"{hours} {plural(hours, 'час', 'часа', 'часов')}"
                else:
                    interval = f"{minutes} {plural(minutes, 'минуту', 'минуты', 'минут')}"
                body = f"Урок через {interval}"
                if role == "teacher":
                    body += f": {short_name(name)}"
                schedule_push(db, [uid], TITLE, body, calendar_url(slot.starts_at),
                    category="reminder", participants=(slot.student_id, slot.teacher_id), lesson_start=slot.starts_at,
                    reminder={"id": slot.id, "revision": slot.revision, "starts_at": slot.starts_at, "minutes": minutes})
