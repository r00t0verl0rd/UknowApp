"""Настройки вида кабинета текущего пользователя."""
import json
from typing import Annotated, Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.models import ViewPreference
from app.modules.dependencies import Db, PanelUser

router = APIRouter(prefix="/api/view-preferences", tags=["view preferences"])
PUSH_CATEGORY_PREFIX = "push.category."


class PreferencePatch(BaseModel):
    values: Annotated[dict[str, Any], Field(max_length=100)]


def owner(principal):
    if principal["role"] == "admin":
        return f"admin:{principal['admin_id']}", None, principal["admin_id"]
    return f"{principal['role']}:{principal['user_id']}", principal["user_id"], None


@router.get("")
def get_preferences(principal: PanelUser, db: Db):
    key, _, _ = owner(principal)
    rows = db.execute(select(ViewPreference.name, ViewPreference.value)
                      .where(ViewPreference.account_key == key, ~ViewPreference.name.startswith(PUSH_CATEGORY_PREFIX))).all()
    return {"values": {name: json.loads(value) for name, value in rows}}


@router.patch("")
def patch_preferences(payload: PreferencePatch, principal: PanelUser, db: Db):
    key, user_id, admin_id = owner(principal)
    rows = []
    for name, value in payload.values.items():
        if name.startswith(PUSH_CATEGORY_PREFIX):
            raise HTTPException(422, "Используйте настройки уведомлений")
        try:
            encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        except (ValueError, TypeError) as error:
            raise HTTPException(422, "Некорректный параметр интерфейса") from error
        if not name or len(name) > 180 or len(encoded.encode("utf-8")) > 65536:
            raise HTTPException(422, "Слишком большой параметр интерфейса")
        rows.append({"account_key": key, "name": name, "user_id": user_id, "admin_id": admin_id, "value": encoded})
    if rows:
        insert = pg_insert if db.get_bind().dialect.name == "postgresql" else sqlite_insert
        statement = insert(ViewPreference).values(rows)
        db.execute(statement.on_conflict_do_update(
            index_elements=["account_key", "name"], set_={"value": statement.excluded.value},
        ))
        db.commit()
    return {"ok": True}
