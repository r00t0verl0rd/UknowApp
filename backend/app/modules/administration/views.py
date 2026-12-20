"""Read-only, administrator-only HTML views of existing diagnostic APIs."""

from datetime import datetime
from html import escape

from fastapi import APIRouter
from fastapi.responses import HTMLResponse

from app.modules.administration.routes import list_users
from app.modules.dependencies import Admin, Db
from app.modules.system.routes import push_diagnostics

router = APIRouter(prefix="/api/admin", include_in_schema=False)

LABELS = {
    "admin": "Администратор", "teacher": "Преподаватель", "student": "Ученик",
    "registered": "Зарегистрирована", "expired": "Истекла",
    "accepted": "Принято push-сервисом", "received": "Получено устройством",
    "displayed": "Вызван показ", "generic": "Общее уведомление",
    "active_chat": "Открытый чат", "access_denied": "Нет доступа",
    "invalid_payload": "Некорректные данные", "display_failed": "Ошибка показа",
    "accepted_without_receipt": "Принято без подтверждения",
    "pending": "Ожидает", "retry": "Повтор", "failed": "Ошибка",
    "sending": "Отправляется", "cancelled": "Отменено",
}


def label(value):
    return LABELS.get(value, value)


def cell(value):
    return escape("—" if value is None or value == "" else str(value))


def date(value):
    if not value:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return value
    return value.strftime("%d.%m.%Y %H:%M:%S %z").strip()


def table(headers, rows):
    head = "".join(f"<th scope='col'>{cell(v)}</th>" for v in headers)
    body = "".join("<tr>" + "".join(f"<td>{cell(v)}</td>" for v in row) + "</tr>" for row in rows)
    if not body:
        body = f"<tr><td colspan='{len(headers)}'>Нет записей</td></tr>"
    return f"<table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>"


def page(title, content):
    return HTMLResponse(
        "<!doctype html><html lang='ru'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        f"<title>{cell(title)} — UknowSchool</title></head><body>"
        "<header><h1>UknowSchool — администрирование</h1><nav>"
        "<a href='/api/admin/users/view'>Пользователи</a> | "
        "<a href='/api/admin/push/diagnostics/view'>Push-диагностика</a> | "
        "<a href='/'>В приложение</a></nav></header>"
        f"<main><h2>{cell(title)}</h2>{content}</main></body></html>",
        headers={"Cache-Control": "no-store"},
    )


@router.get("/users/view", response_class=HTMLResponse)
def users_view(admin: Admin, db: Db):
    users = list_users(admin, db)
    rows = [
        (u["id"], u["full_name"], label(u["role"]), u["web_username"],
         ", ".join(a["platform"] for a in u["messenger_accounts"]),
         "Да" if u["has_access_code"] else "Нет", date(u["created_at"]))
        for u in users
    ]
    teachers = sum(u["role"] == "teacher" for u in users)
    return page("Пользователи", f"<p>Всего: {len(users)} · Преподаватели: {teachers} · "
                f"Ученики: {sum(u['role'] == 'student' for u in users)}</p>"
                + table(["ID", "Имя", "Роль", "Логин", "Мессенджеры", "Есть код доступа", "Создан"], rows)
                + "<p><a href='/api/admin/users'>Исходный JSON</a></p>")


@router.get("/push/diagnostics/view", response_class=HTMLResponse)
def push_view(admin: Admin, db: Db):
    data = push_diagnostics(admin, db)
    users = list_users(admin, db)
    names = {u["id"]: u["full_name"] for u in users}
    devices = data["devices"]
    rows = [
        (d["id"], "Администратор (общая учётная запись)" if d["role"] == "admin"
         else names.get(d["user_id"], "Неизвестный пользователь"),
         d["user_id"], label(d["role"]), d["provider"],
         "Да" if d["eligible"] else "Нет",
         label(d["state"]), d["http_status"], date(d["synced_at"]),
         date(d["last_attempt_at"]), date(d["last_success_at"]),
         date(d["last_received_at"]), label(d["last_receipt_status"]),
         date(d["last_receipt_at"]))
        for d in devices
    ]
    eligible = {d["user_id"] for d in devices if d["eligible"]}
    registered = {d["user_id"] for d in devices}
    missing = [(u["id"], u["full_name"], label(u["role"]),
                "Неактивна" if u["id"] in registered else "Нет подписки")
               for u in users if u["id"] not in eligible]
    summary = table(["Показатель", "Количество"], [
        ("Всего подписок", data["registered"]), ("Активные", data["eligible"]),
        ("Неактивные", data["registered"] - data["eligible"]),
        ("Подписки администратора", data["admin_devices"]),
        ("Активные подписки администратора", data["admin_eligible"]),
    ])
    queue = data["queue"]
    return page("Push-диагностика",
                "<p>Push: " + ("включён" if data["enabled"] else "выключен") + "</p>"
                + summary + "<h3>Очередь доставки</h3>"
                + table(["Состояние", "Количество"], [(label(k), v) for k, v in queue["states"].items()])
                + "<h3>Подтверждения устройств</h3>"
                + table(["Состояние", "Количество"], [(label(k), v) for k, v in queue["receipts"].items()])
                + "<p>Принятие push-сервисом не означает показ уведомления. "
                "Даты отображаются в часовом поясе исходных данных.</p>"
                + "<h3>Подписки</h3>"
                + table(["ID подписки", "Владелец", "ID пользователя", "Роль", "Push-сервис",
                         "Активна", "Состояние", "HTTP", "Синхронизация", "Попытка",
                         "Принято сервисом", "Получено устройством", "Подтверждение", "Дата подтверждения"], rows)
                + "<h3>Пользователи без активной подписки</h3>"
                + table(["ID", "Имя", "Роль", "Статус"], missing)
                + "<p><a href='/api/admin/push/diagnostics'>Исходный JSON</a></p>")
