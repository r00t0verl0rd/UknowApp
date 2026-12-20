import json
import os
import re

from sqlalchemy import delete, select, update

from app.core.security import hash_web_password, normalize_login, verify_web_password
from app.models import Administrator, PanelSession, PersonalMessage, User


def accounts(env):
    keys = sorted((k for k in env if re.fullmatch("ADMIN_[0-9]+", k)), key=lambda k: int(k[6:]))
    rows = []
    if "ADMIN_PASSWORD" in env or "ADMIN_USERNAME" in env:
        rows.append(
            (
                "ADMIN_USERNAME/ADMIN_PASSWORD",
                [
                    env.get("ADMIN_USERNAME", "admin"),
                    "Администратор",
                    env.get("ADMIN_PASSWORD", ""),
                ],
            )
        )
    for key in keys:
        try:
            rows.append((key, json.loads(env[key])))
        except ValueError:
            raise RuntimeError(f"Invalid JSON in {key}") from None
    if not rows:
        raise RuntimeError("Configure ADMIN_N in .env")
    result = {}
    sources = {}
    for source, row in rows:
        if (
            not isinstance(row, list)
            or len(row) != 3
            or not all(isinstance(x, str) and x.strip() for x in row)
        ):
            raise RuntimeError(f"{source} — нужны непустые логин, имя и пароль")
        login, name, password = row
        key = normalize_login(login)
        if key in sources:
            raise RuntimeError(f"{source} — логин уже задан в {sources[key]}")
        if not 2 <= len(login) <= 160:
            raise RuntimeError(f"{source} — логин должен содержать от 2 до 160 символов")
        if len(name) > 160:
            raise RuntimeError(f"{source} — имя длиннее 160 символов")
        if len(password.strip()) < 16:
            raise RuntimeError(f"{source} — пароль короче 16 символов")
        if len(set(password)) < 6:
            raise RuntimeError(f"{source} — в пароле нужно хотя бы 6 разных символов")
        if password in {
            "replace-with-a-long-random-password",
            "change-this-to-a-long-unique-password",
            "example-password-1",
            "example-password-2",
        }:
            raise RuntimeError(f"{source} — замените пароль из примера")
        sources[key] = source
        result[key] = (login.strip(), name.strip(), password)
    return result


def sync(db, env=None):
    rows = accounts(os.environ if env is None else env)
    # Serialize allocation even on an empty database.
    if db.get_bind().dialect.name == "postgresql":
        db.connection().exec_driver_sql("LOCK TABLE administrators IN EXCLUSIVE MODE")
    else:
        db.connection().exec_driver_sql("UPDATE administrators SET active=active WHERE 0")
    existing = db.execute(select(Administrator, User).join(User)).all()
    if db.scalar(select(User.id).where(User.role != "admin", User.web_login_key.in_(rows.keys()))):
        raise RuntimeError("Admin login conflicts with a participant")
    number = max((a.admin_number for a, u in existing), default=0)
    old = db.scalars(
        select(User).where(User.role == "admin", ~User.id.in_(select(Administrator.user_id)))
    ).all()
    if len(old) > 1 or (old and existing):
        raise RuntimeError("Ambiguous historical admin")
    legacy = PersonalMessage.sender_role == "admin"
    if (
        not number
        and len(rows) > 1
        and (old or db.scalar(select(PersonalMessage.id).where(legacy).limit(1)))
        and "ADMIN_PASSWORD" not in (os.environ if env is None else env)
    ):
        raise RuntimeError(
            "First start with legacy ADMIN_USERNAME and ADMIN_PASSWORD to identify author"
        )
    for a, u in existing:
        if u.web_login_key not in rows:
            a.active = False
            u.web_password_hash = None
            db.execute(delete(PanelSession).where(PanelSession.user_id == u.id))
    for key, (login, name, password) in rows.items():
        pair = next(((a, u) for a, u in existing if u.web_login_key == key), None)
        if pair:
            a, u = pair
            a.active = True
            u.full_name = name
        else:
            number += 1
            u = old.pop() if old else User(role="admin")
            u.web_username = login
            u.full_name = name
            db.add(u)
            db.flush()
            db.add(Administrator(user_id=u.id, admin_number=number))
            if number == 1:
                db.execute(
                    update(PersonalMessage)
                    .where(legacy, PersonalMessage.sender_id.is_(None))
                    .values(sender_id=u.id)
                )
                db.execute(
                    delete(PanelSession).where(
                        PanelSession.role == "admin", PanelSession.user_id.is_(None)
                    )
                )
        if not u.web_password_hash or not verify_web_password(password, u.web_password_hash):
            u.web_password_hash = hash_web_password(password)
            db.execute(delete(PanelSession).where(PanelSession.user_id == u.id))
    db.flush()


if __name__ == "__main__":
    try:
        accounts(os.environ)
    except RuntimeError as error:
        raise SystemExit(str(error)) from None
    print("Настройки администраторов прошли проверку")
