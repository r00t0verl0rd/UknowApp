"""Read-only, administrator-only HTML views of existing diagnostic APIs."""

from datetime import UTC, datetime, timedelta, timezone
from html import escape

from fastapi import APIRouter, Query
from fastapi.responses import HTMLResponse

from app.modules.administration.routes import list_users
from app.modules.dependencies import Admin, Db
from app.modules.system.routes import push_diagnostics

router = APIRouter(prefix="/api/admin", include_in_schema=False)

LABELS = {
    "admin": "Администратор", "teacher": "Преподаватель", "student": "Ученик",
    "registered": "Зарегистрирована", "expired": "Подписка недействительна",
    "accepted": "Принято провайдером", "received": "Получено устройством",
    "displayed": "Показ подтверждён браузером", "generic": "Общее уведомление",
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
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(timezone(timedelta(hours=3))).strftime("%d.%m.%Y %H:%M:%S")


def table(headers, rows):
    head = "".join(f"<th scope='col'>{cell(v)}</th>" for v in headers)
    body = "".join("<tr>" + "".join(f"<td>{cell(v)}</td>" for v in row) + "</tr>" for row in rows)
    if not body:
        body = f"<tr><td colspan='{len(headers)}'>Нет записей</td></tr>"
    return f"<table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>"


CSS = """
*{box-sizing:border-box}body{margin:0;background:#f6f4fa;color:#29243a;font:15px/1.5 system-ui,sans-serif}
header{background:#392364;color:white;padding:22px max(20px,calc((100% - 1120px)/2))}
header h1{font-size:21px;margin:0 0 12px}nav{display:flex;gap:18px;flex-wrap:wrap}nav a{color:white}
main{max-width:1160px;margin:auto;padding:24px 20px}h2{font-size:27px;margin:0 0 16px}h3{margin:26px 0 12px}
a{color:#6541a5}form,.panel,.person{background:white;border:1px solid #e4dcef;border-radius:12px;padding:16px;margin:12px 0}
form{display:flex;gap:12px;flex-wrap:wrap;align-items:end}label{display:grid;gap:5px;font-weight:600;flex:1;min-width:130px}
input,select,button{font:inherit;padding:9px 12px;border:1px solid #d5c9e6;border-radius:7px;background:white;color:inherit}
button{background:#6541a5;color:white;cursor:pointer} .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px}
.stat{background:white;border:1px solid #e4dcef;border-radius:12px;padding:15px}.stat strong{display:block;font-size:26px;color:#56358f}
.muted{color:#655e73;font-size:13px}.device{border-top:1px solid #e9e3f0;padding:12px 0}.device:last-child{padding-bottom:0}
.line{display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:space-between}
.pill{display:inline-block;padding:3px 9px;border-radius:20px;font-size:13px;background:#eeeaf5;color:#51446c}
.good{background:#e2f4e9;color:#21643c}.warn{background:#fff0d6;color:#80520a}.bad{background:#fce5e7;color:#9a2635}
summary{cursor:pointer;color:#6541a5;margin-top:8px}dl{display:grid;grid-template-columns:minmax(110px,1fr) 2fr;gap:5px 12px;margin:12px 0}dt{color:#655e73}dd{margin:0;overflow-wrap:anywhere}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;background:white}th,td{text-align:left;padding:11px 12px;border-bottom:1px solid #e9e3f0;vertical-align:top}th{background:#eee8f7}tbody tr:nth-child(even){background:#faf8fd}
@media(max-width:600px){main{padding:16px 12px}header{padding:16px 12px}h2{font-size:23px}form label{flex-basis:100%}th,td{padding:8px} }
"""


@router.get("/views.css", include_in_schema=False)
def views_css():
    from fastapi.responses import Response
    return Response(CSS, media_type="text/css", headers={"Cache-Control": "no-cache"})


def page(title, content):
    return HTMLResponse(
        "<!doctype html><html lang='ru'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        "<link rel='stylesheet' href='/api/admin/views.css'>"
        f"<title>{cell(title)} — UknowSchool</title></head><body>"
        "<header><h1>UknowSchool · Администрирование</h1><nav>"
        "<a href='/api/admin/users/view'>Пользователи</a>"
        "<a href='/api/admin/push/diagnostics/view'>Push-диагностика</a>"
        "<a href='/'>В приложение</a></nav></header>"
        f"<main><h2>{cell(title)}</h2>{content}</main></body></html>",
        headers={"Cache-Control": "no-store"},
    )


def stats(items):
    return "<div class='stats'>" + "".join(
        f"<div class='stat'>{cell(k)}<strong>{cell(v)}</strong></div>" for k, v in items
    ) + "</div>"


def options(items, selected):
    return "".join(f"<option value='{cell(k)}'{' selected' if k == selected else ''}>{cell(v)}</option>"
                   for k, v in items)


def filters(q, role, status=None):
    roles = [("", "Все роли"), ("admin", "Администраторы"), ("teacher", "Преподаватели"), ("student", "Ученики")]
    if status is None:
        roles = [r for r in roles if r[0] != "admin"]
    extra = "" if status is None else (
        "<label>Подписка<select name='status'>" + options(
            [("", "Все"), ("active", "Активные"), ("inactive", "Неактивные"), ("missing", "Без подписки")], status)
        + "</select></label>")
    return (f"<form method='get'><label>Поиск<input name='q' value='{cell(q) if q else ''}' "
            "placeholder='Имя или ID'></label><label>Роль<select name='role'>"
            + options(roles, role) + "</select></label>" + extra
            + "<button>Найти</button><a href='?'>Сбросить</a></form>")


def matches(q, *values):
    return not q or any(q.casefold() in str(v).casefold() for v in values if v is not None)


def pill(text, tone=""):
    return f"<span class='pill {tone}'>{cell(text)}</span>"


def details(items):
    return "<details><summary>Технические подробности</summary><dl>" + "".join(
        f"<dt>{cell(k)}</dt><dd>{cell(v)}</dd>" for k, v in items
    ) + "</dl></details>"


@router.get("/users/view", response_class=HTMLResponse)
def users_view(admin: Admin, db: Db, q: str = Query("", max_length=160), role: str = ""):
    users = list_users(admin, db)
    rows = [(u["id"], u["full_name"], label(u["role"]), u["web_username"],
             ", ".join(a["platform"] for a in u["messenger_accounts"]),
             "Да" if u["has_access_code"] else "Нет", date(u["created_at"]))
            for u in users if (not role or u["role"] == role)
            and matches(q, u["id"], u["full_name"], u["web_username"])]
    return page("Пользователи", stats([
        ("Всего", len(users)), ("Преподаватели", sum(u["role"] == "teacher" for u in users)),
        ("Ученики", sum(u["role"] == "student" for u in users))])
        + filters(q, role) + f"<p class='muted'>Найдено: {len(rows)} · Время московское</p>"
        + "<div class='scroll'>" + table(["ID", "Имя", "Роль", "Логин", "Мессенджеры",
                                         "Есть код доступа", "Создан"], rows) + "</div>"
        + "<p><a href='/api/admin/users'>Исходный JSON</a></p>")


def device_card(d):
    provider = {"web.push.apple.com": "Apple", "fcm.googleapis.com": "Google FCM"}.get(d["provider"], d["provider"])
    active = pill("Активная подписка", "good") if d["eligible"] else pill("Неактивная подписка", "bad")
    if d["state"] == "expired":
        delivery = pill("Подписка недействительна", "bad")
    elif d["state"] == "accepted" and not d["last_received_at"]:
        delivery = pill("Нет подтверждения от устройства", "warn")
    else:
        delivery = pill(label(d["state"]))
    receipt = d["last_receipt_status"]
    return (f"<div class='device'><div class='line'><strong>{cell(provider)} · №{cell(d['id'])}</strong>{active}</div>"
            f"<p>{delivery} {pill(label(receipt), 'good' if receipt == 'displayed' else '') if receipt else ''}</p>"
            f"<p class='muted'>Последняя попытка: {cell(date(d['last_attempt_at']))} · "
            f"Последнее получение: {cell(date(d['last_received_at']))}</p>"
            + details([("Провайдер", d["provider"]), ("HTTP", d["http_status"]),
                       ("Сессия активна", "Да" if d["session_active"] is True else "Нет" if d["session_active"] is False else "Не привязана"),
                       ("Создана", date(d["created_at"])), ("Синхронизация", date(d["synced_at"])),
                       ("Принято провайдером", date(d["last_success_at"])),
                       ("Последнее подтверждение", label(receipt)), ("Дата подтверждения", date(d["last_receipt_at"]))])
            + "</div>")


@router.get("/push/diagnostics/view", response_class=HTMLResponse)
def push_view(admin: Admin, db: Db, q: str = Query("", max_length=160), role: str = "", status: str = ""):
    data = push_diagnostics(admin, db)
    users = list_users(admin, db)
    groups = {(u["role"], u["id"]): (u["full_name"], []) for u in users}
    groups[("admin", None)] = ("Администратор (общая учётная запись)", [])
    for d in data["devices"]:
        key = (d["role"], d["user_id"])
        groups.setdefault(key, ("Неизвестный пользователь", []))[1].append(d)
    sections = []
    for group_role in ("admin", "teacher", "student"):
        cards = []
        for (r, uid), (name, devices) in sorted(groups.items(), key=lambda item: item[1][0].casefold()):
            if r != group_role or (role and r != role):
                continue
            if not matches(q, name, uid, *(d["id"] for d in devices)):
                continue
            visible = [d for d in devices if not status or
                       (status == "active" and d["eligible"]) or (status == "inactive" and not d["eligible"])]
            if status == "missing" and devices:
                continue
            if status in ("active", "inactive") and not visible:
                continue
            count = sum(d["eligible"] for d in devices)
            cards.append(f"<article class='person'><div class='line'><strong>{cell(name)}</strong>"
                         f"{pill(f'{count} из {len(devices)} активны', 'good' if count else 'bad')}</div>"
                         f"<div class='muted'>{cell(label(r))} · ID {cell(uid)}</div>"
                         + ("".join(device_card(d) for d in visible) if visible else "<p>Нет подписки</p>")
                         + "</article>")
        if cards:
            sections.append(f"<h3>{cell(label(group_role))} · {len(cards)}</h3>" + "".join(cards))
    queue = data["queue"]
    return page("Push-диагностика", stats([
        ("Всего подписок", data["registered"]), ("Активные", data["eligible"]),
        ("Неактивные", data["registered"] - data["eligible"]),
        ("Без подтверждения", queue["states"].get("accepted_without_receipt", 0))])
        + "<p class='muted'>Push: " + ("включён" if data["enabled"] else "выключен")
        + " · Время московское · Обновите страницу для актуальных данных.</p>"
        + "<div class='panel'><details><summary>Статистика очереди и подтверждений</summary><div class='scroll'>"
        + table(["Состояние", "Количество"], [(label(k), v) for k, v in queue["states"].items()])
        + table(["Подтверждение", "Количество"], [(label(k), v) for k, v in queue["receipts"].items()])
        + "</div></details><p class='muted'>Подтверждение показа относится к последнему полученному отчёту устройства, "
        "не обязательно к последней попытке. Оно не означает, что человек прочитал уведомление.</p></div>"
        + filters(q, role, status) + ("".join(sections) or "<p>Ничего не найдено</p>")
        + "<p><a href='/api/admin/push/diagnostics'>Исходный JSON</a></p>")
