"""Назначение учеников преподавателям."""

from datetime import UTC, datetime

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.database import begin_serialized_write
from app.event_hub import publish_chat_update, publish_schedule_update
from app.models import Assignment, Conversation, LessonSlot, User
from app.modules.conversations.service import conversation_dict


def guard_future_bookings(db, student_id, *, keeping_teacher=None):
    query = select(LessonSlot.id).where(
        LessonSlot.student_id == student_id,
        LessonSlot.starts_at > datetime.now(UTC).timestamp(),
    )
    if keeping_teacher is not None:
        query = query.where(LessonSlot.teacher_id != keeping_teacher)
    if db.scalar(query.limit(1)):
        raise HTTPException(409, "Сначала отмените будущие записи ученика к прежнему учителю.")


def assign_student(payload, db: Session) -> dict:
    begin_serialized_write(db)
    participants = {user.id: user for user in db.scalars(select(User).where(
        User.id.in_([payload["teacher_id"], payload["student_id"]]),
        User.archived_at.is_(None),
    ).order_by(User.id).with_for_update())}
    teacher = participants.get(payload["teacher_id"])
    student = participants.get(payload["student_id"])
    if not teacher or teacher.role != "teacher":
        raise HTTPException(status_code=400, detail="Выберите учителя")
    if not student or student.role != "student":
        raise HTTPException(status_code=400, detail="Выберите ученика")

    guard_future_bookings(db, student.id, keeping_teacher=teacher.id)
    previous = db.scalars(
        select(Assignment).where(
            Assignment.student_id == student.id,
            Assignment.active.is_(True),
        ),
    ).all()

    # Повторное назначение не создаёт пустой диалог.
    current = next(
        (
            item.conversation
            for item in previous
            if item.teacher_id == teacher.id
            and item.conversation
            and item.conversation.status == "active"
        ),
        None,
    )
    if current:
        return conversation_dict(db, current)

    closed_conversation_ids = []
    for assignment in previous:
        conversation = assignment.conversation
        if conversation:
            conversation.status = "closed"
            conversation.assignment_id = None
            closed_conversation_ids.append((conversation.id, conversation.teacher_id))
        db.delete(assignment)

    # Сохраняем изменения до поиска прежней переписки.
    db.flush()
    conversation = db.scalar(
        select(Conversation)
        .where(
            Conversation.teacher_id == teacher.id,
            Conversation.student_id == student.id,
            Conversation.status == "closed",
            Conversation.assignment_id.is_(None),
        )
        .order_by(Conversation.created_at.desc(), Conversation.id.desc())
        .limit(1),
    )

    assignment = Assignment(teacher_id=teacher.id, student_id=student.id, active=True)
    db.add(assignment)
    db.flush()

    if conversation:
        conversation.assignment_id = assignment.id
        conversation.status = "active"
    else:
        conversation = Conversation(
            assignment_id=assignment.id,
            teacher_id=teacher.id,
            student_id=student.id,
            status="active",
        )
        db.add(conversation)

    db.commit()
    db.refresh(conversation)

    for closed_id, old_teacher_id in closed_conversation_ids:
        if closed_id != conversation.id:
            publish_chat_update(closed_id, audience={"teacher_id": old_teacher_id, "student_id": student.id}, db=db)
    publish_chat_update(conversation.id, audience={"teacher_id": teacher.id, "student_id": student.id}, db=db)
    publish_schedule_update({teacher.id, *(old_teacher for _, old_teacher in closed_conversation_ids)}, (student.id,))
    return conversation_dict(db, conversation)


def unassign_student(student_id: int, db: Session) -> dict:
    begin_serialized_write(db)
    student = db.get(User, student_id, with_for_update=True)
    if not student or student.archived_at or student.role != "student":
        raise HTTPException(status_code=404, detail="Ученик не найден")

    assignments = db.scalars(
        select(Assignment).where(
            Assignment.student_id == student.id,
            Assignment.active.is_(True),
        ),
    ).all()
    if not assignments:
        raise HTTPException(status_code=404, detail="Ученик не закреплён за учителем")

    guard_future_bookings(db, student.id)
    now = datetime.now(UTC)
    conversation_ids = []
    for assignment in assignments:
        assignment.active = False
        assignment.closed_at = now
        if assignment.conversation:
            conversation = assignment.conversation
            conversation.status = "closed"
            conversation.assignment_id = None
            conversation_ids.append((conversation.id, conversation.teacher_id))

    db.commit()
    for conversation_id, teacher_id in conversation_ids:
        publish_chat_update(conversation_id, audience={"teacher_id": teacher_id, "student_id": student.id}, db=db)
    publish_schedule_update({assignment.teacher_id for assignment in assignments}, (student.id,))
    return {"ok": True, "student_id": student.id}
