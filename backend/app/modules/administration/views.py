"""Administrator-only HTML diagnostics and confirmed push resets."""

from datetime import UTC, datetime, timedelta, timezone
from html import escape
from urllib.parse import urlencode

from fastapi import APIRouter, Form, HTTPException, Query
from fastapi.responses import HTMLResponse, Response
from sqlalchemy import and_, func, select
from sqlalchemy.exc import SQLAlchemyError

from app.core import runtime_database
from app.models import Administrator, PushJob, PushSubscription, User
from app.modules.administration.routes import list_users
from app.modules.dependencies import Admin, Db
from app.modules.notifications.reset import (
    bound_devices,
    full_reset_push,
    reset_statistics,
    reset_subscriptions,
)
from app.modules.system.routes import push_diagnostics

router = APIRouter(prefix="/api/admin", include_in_schema=False)

LABELS = {
    "admin": "Администратор", "teacher": "Преподаватель", "student": "Ученик",
    "registered": "Зарегистрирована", "expired": "Подписка недействительна",
    "reset": "Сброшена администратором",
    "accepted": "Принято провайдером", "received": "Получено устройством",
    "displayed": "Отображение push подтверждено устройством пользователя", "generic": "Общее уведомление",
    "active_chat": "Открытый чат", "access_denied": "Нет доступа",
    "invalid_payload": "Некорректные данные", "display_failed": "Ошибка показа",
    "accepted_without_receipt": "Принято без подтверждения",
    "queued": "В очереди", "pending": "Ожидает", "retry": "Повтор", "failed": "Ошибка",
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


def table(headers, rows, sort_context=None):
    head = headings(headers, sort_context)
    body = "".join("<tr>" + "".join(f"<td>{cell(v)}</td>" for v in row) + "</tr>" for row in rows)
    if not body:
        body = f"<tr><td colspan='{len(headers)}'>Нет записей</td></tr>"
    return f"<table><thead><tr>{head}</tr></thead><tbody>{body}</tbody></table>"


CSS = """
*{box-sizing:border-box}body{margin:0;background:#fff;color:#29243a;font:13px/1.35 system-ui,sans-serif}
header{background:#392364;color:white;padding:9px 16px;display:flex;align-items:center;gap:24px;flex-wrap:wrap}
header h1{font-size:15px;margin:0}nav{display:flex;gap:14px;flex-wrap:wrap}nav a{color:white}
main{max-width:1600px;margin:auto;padding:12px 16px}h2{font-size:20px;margin:0 0 8px}p{margin:6px 0}
a{color:#6541a5}form{display:flex;gap:8px;flex-wrap:wrap;align-items:end;margin:8px 0}label{display:grid;gap:2px}
input,select,button{font:inherit;padding:5px 8px;border:1px solid #d5c9e6;border-radius:4px;background:white;color:inherit}
button{background:#6541a5;color:white;cursor:pointer}.muted{color:#655e73;font-size:12px}
.reset-link{color:#a12738;font-weight:500;white-space:nowrap} .reset-global{border:1px solid #a12738;border-radius:4px;padding:4px 8px;text-decoration:none}.reset-actions{display:flex;gap:8px;flex-wrap:wrap;margin:5px 0} .danger{background:#a12738} .pill{font-weight:500}.good{color:#21643c}.warn{color:#80520a}.bad{color:#a12738}
summary{cursor:pointer;color:#6541a5}dl{display:grid;grid-template-columns:auto 1fr;gap:3px 8px;margin:6px 0}dt{color:#655e73}dd{margin:0;overflow-wrap:anywhere}
.scroll{overflow-x:auto;border:1px solid #e4dcef}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid #e4dcef;vertical-align:top}th{background:#eee8f7;white-space:nowrap}tbody tr:nth-child(even){background:#faf8fd}tbody tr:hover{background:#f0eafa}
td.date{white-space:nowrap}td:last-child details[open]{min-width:250px} .queue{margin:8px 0}
@media(max-width:600px){main{padding:8px}header{padding:8px}th,td{padding:4px 6px}}
"""


@router.get("/views.css", include_in_schema=False)
def views_css():
    return Response(CSS, media_type="text/css", headers={"Cache-Control": "no-cache"})


FILTER_JS = """
const form = document.querySelector('form[data-live-filter]');
if (form) {
  let timer;
  let controller;
  const refresh = async () => {
    clearTimeout(timer);
    controller?.abort();
    controller = new AbortController();
    const current = controller;
    const url = new URL(form.action);
    url.search = new URLSearchParams(new FormData(form)).toString();
    try {
      const response = await fetch(url, {signal: current.signal, credentials: 'same-origin', cache: 'no-store'});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const doc = new DOMParser().parseFromString(await response.text(), 'text/html');
      const next = doc.querySelector('main');
      if (!next || !next.querySelector('form[data-live-filter]')) throw new Error('Invalid response');
      if (current.signal.aborted) return;
      const main = document.querySelector('main');
      const old = main.querySelector('form[data-live-filter]');
      next.querySelector('form[data-live-filter]').replaceWith(old);
      main.replaceChildren(...next.childNodes);
      history.replaceState(null, '', url);
    } catch (error) {
      if (error.name !== 'AbortError') location.assign(url);
    }
  };
  form.addEventListener('input', event => {
    if (event.target.name !== 'q') return;
    controller?.abort();
    clearTimeout(timer);
    timer = setTimeout(refresh, 300);
  });
  form.addEventListener('change', event => {
    if (event.target.tagName === 'SELECT' || event.target.type === 'date') refresh();
  });
  form.addEventListener('submit', event => { event.preventDefault(); refresh(); });
}
"""


@router.get("/views.js", include_in_schema=False)
def views_js():
    return Response(FILTER_JS, media_type="application/javascript", headers={"Cache-Control": "no-cache"})


def page(title, content):
    return HTMLResponse(
        "<!doctype html><html lang='ru'><head><meta charset='utf-8'>"
        "<meta name='viewport' content='width=device-width, initial-scale=1'>"
        "<link rel='stylesheet' href='/api/admin/views.css'>"
        "<script defer src='/api/admin/views.js'></script>"
        f"<title>{cell(title)} — UknowSchool</title></head><body>"
        "<header><h1>UknowSchool · Администрирование</h1><nav>"
        "<a href='/api/admin/users/view'>Пользователи</a>"
        "<a href='/api/admin/push/diagnostics/view'>Push-диагностика</a>"
        "<a href='/api/admin/push/history/view'>История уведомлений</a>"
        "<a href='/'>В приложение</a></nav></header>"
        f"<main><h2>{cell(title)}</h2>{content}</main></body></html>",
        headers={"Cache-Control": "no-store"},
    )


def stats(items):
    return "<p class='muted'>" + " · ".join(
        f"{cell(k)}: <strong>{cell(v)}</strong>" for k, v in items
    ) + "</p>"


def options(items, selected):
    return "".join(f"<option value='{escape(k, quote=True)}'{' selected' if k == selected else ''}>{cell(v)}</option>"
                   for k, v in items)


def filters(q, role, status=None, sort="", direction="asc"):
    roles = [("", "Все роли"), ("admin", "Администраторы"), ("teacher", "Преподаватели"), ("student", "Ученики")]
    extra = "" if status is None else (
        "<label>Подписка<select name='status'>" + options(
            [("", "Все"), ("active", "Активные"), ("inactive", "Неактивные"), ("missing", "Без подписки")], status)
        + "</select></label>")
    return (f"<form data-live-filter method='get' action='/api/admin/{'users/view' if status is None else 'push/diagnostics/view'}'>"
            f"<input type='hidden' name='sort' value='{escape(sort)}'>"
            f"<input type='hidden' name='direction' value='{escape(direction)}'>"
            f"<label>Поиск<input name='q' value='{cell(q) if q else ''}' "
            "placeholder='Имя или ID'></label><label>Роль<select name='role'>"
            + options(roles, role) + "</select></label>" + extra
            + "<a href='?q='>Сбросить</a><noscript><button type='submit'>Применить</button></noscript></form>")


def normalize_filters(q, role, status=""):
    # Older HTML forms submitted an em dash instead of an empty option.
    return ("" if q == "—" else q, role if role in ("admin", "teacher", "student") else "",
            status if status in ("active", "inactive", "missing") else "")


def admin_rows(db):
    return [{"id": u.id, "full_name": f"{u.full_name} #A{n}", "role": "admin",
             "web_username":u.web_username, "messenger_accounts": [],
             "has_access_code":bool(u.web_password_hash),"created_at":u.created_at,"admin_number":n}
            for u,n in db.execute(select(User,Administrator.admin_number).join(Administrator))]


def matches(q, *values):
    if q.strip().upper().startswith("#A"):
        return any(str(value).upper().endswith(" "+q.strip().upper()) for value in values)

    query = " ".join(q.casefold().replace("ё", "е").split())
    return not query or any(query in " ".join(str(v).casefold().replace("ё", "е").split())
                            for v in values if v is not None)


def headings(headers, context):
    if context is None:
        return "".join(f"<th scope='col'>{cell(h)}</th>" for h in headers)
    keys, params = context
    result = []
    for h, key in zip(headers, keys, strict=True):
        if not key:
            result.append(f"<th scope='col'>{cell(h)}</th>")
            continue
        selected = params["sort"] == key
        descending = params["direction"] == "desc"
        next_direction = "asc" if selected and descending else "desc" if selected else "asc"
        url = "?" + urlencode({**params, "sort": key, "direction": next_direction})
        arrow = " ↓" if selected and descending else " ↑" if selected else " ↕"
        aria = "descending" if descending else "ascending"
        attr = f" aria-sort='{aria}'" if selected else ""
        result.append(f"<th scope='col'{attr}><a href='{escape(url)}'>{cell(h + arrow)}</a></th>")
    return "".join(result)


def sort_rows(rows, key, direction, keys):
    if key not in keys:
        return rows
    present = [r for r in rows if keys[key](r) is not None]
    missing = [r for r in rows if keys[key](r) is None]
    return sorted(present, key=keys[key], reverse=direction == "desc") + missing


def time_key(value):
    if not value:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return None
    return (value if value.tzinfo else value.replace(tzinfo=UTC)).timestamp()


def pill(text, tone=""):
    return f"<span class='pill {tone}'>{cell(text)}</span>"


def details(items):
    return "<details><summary>Подробнее</summary><dl>" + "".join(
        f"<dt>{cell(k)}</dt><dd>{cell(v)}</dd>" for k, v in items
    ) + "</dl></details>"


@router.get("/users/view", response_class=HTMLResponse)
def users_view(admin: Admin, db: Db, q: str = Query("", max_length=160), role: str = "", sort: str = "", direction: str = "asc"):
    q, role, _ = normalize_filters(q, role)
    users = list_users(admin, db)+admin_rows(db)
    selected = [u for u in users if (not role or u["role"] == role)
                and matches(q, u["id"], u["full_name"], u["web_username"])]
    keys = {"id": lambda u: u["id"], "name": lambda u: u["full_name"].casefold(),
            "role": lambda u: label(u["role"]), "login": lambda u: (u["web_username"] or "").casefold(),
            "messengers": lambda u: ", ".join(a["platform"] for a in u["messenger_accounts"]),
            "access": lambda u: u["has_access_code"], "created": lambda u: time_key(u["created_at"])}
    selected = sort_rows(selected, sort, direction, keys)
    rows = [(("#A"+str(u["admin_number"])) if u["role"]=="admin" else u["id"], u["full_name"], label(u["role"]), u["web_username"],
             ", ".join(a["platform"] for a in u["messenger_accounts"]),
             "Да" if u["has_access_code"] else "Нет", date(u["created_at"]))
            for u in selected]
    return page("Пользователи", stats([
        ("Всего", len(users)), ("Преподаватели", sum(u["role"] == "teacher" for u in users)),
        ("Ученики", sum(u["role"] == "student" for u in users))])
        + filters(q, role, sort=sort, direction=direction) + f"<p class='muted'>Найдено: {len(rows)} · Время московское</p>"
        + "<div class='scroll'>" + table(["ID", "Имя", "Роль", "Логин", "Мессенджеры",
                                         "Есть код доступа", "Создан"], rows, (list(keys), {"q": q, "role": role, "sort": sort, "direction": direction})) + "</div>"
        + "<p><a href='/api/admin/users'>Исходный JSON</a></p>")


def reset_params(scope, role=None, user_id=None, subscription_id=None):
    return {"scope": scope, **({"role": role} if role else {}),
            **({"user_id": user_id} if user_id is not None else {}),
            **({"subscription_id": subscription_id} if subscription_id is not None else {})}


def reset_link(scope, title, role=None, user_id=None, subscription_id=None):
    url = "/api/admin/push/reset/confirm?" + urlencode(reset_params(scope, role, user_id, subscription_id))
    classes = "reset-link reset-global" if scope == "all" else "reset-link"
    return f"<a class='{classes}' href='{escape(url)}'>{cell(title)}</a>"


def reset_target(db, scope, role, user_id, subscription_id):
    if scope == "all" and role is None and user_id is None and subscription_id is None:
        return "Все пользователи, включая администратора", None
    if scope == "account" and subscription_id is None:
        if role == "admin" and user_id is None:
            return "Администратор — все устройства", None
        if role in ("teacher", "student","admin") and user_id is not None:
            user = db.get(User, user_id)
            if user and user.role == role:
                return f"{user.full_name} — все устройства", None
            raise HTTPException(404, "Пользователь не найден")
    if scope == "device" and subscription_id is not None and role is None and user_id is None:
        with runtime_database.RuntimeSessionLocal() as runtime:
            sub = runtime.get(PushSubscription, subscription_id)
            if sub and sub.id in bound_devices(runtime):
                user = db.get(User, sub.user_id) if sub.user_id is not None else None
                name = user.full_name if user else "Администратор" if sub.role == "admin" else "Неизвестный пользователь"
                return f"{name} — {sub.device_label or 'Устройство не определено'} (подписка № {sub.id})", sub.revision
        raise HTTPException(404, "Устройство ещё не синхронизировано для отдельного сброса. Используйте сброс пользователя.")
    raise HTTPException(400, "Некорректная область сброса")


@router.get("/push/reset/confirm", response_class=HTMLResponse)
def push_reset_confirm(admin: Admin, db: Db, scope: str, role: str | None = None,
                       user_id: int | None = None, subscription_id: int | None = None):
    target, revision = reset_target(db, scope, role, user_id, subscription_id)
    action = "/api/admin/push/reset?" + urlencode(reset_params(scope, role, user_id, subscription_id))
    return page("Подтверждение сброса push",
        f"<p><strong>{cell(target)}</strong></p>"
        "<p>Уведомления отключатся. Неотправленные задания будут отменены, история сохранится. "
        "Пользователю потребуется вручную включить колокольчик на каждом устройстве.</p>"
        f"<form method='post' action='{escape(action)}'>"
        "<input type='hidden' name='confirm' value='yes'>"
        + (f"<input type='hidden' name='device_revision' value='{escape(revision)}'>" if revision else "")
        + "<button type='submit' class='danger'>Подтвердить сброс</button>"
        "<a href='/api/admin/push/diagnostics/view'>Отмена</a></form>")


@router.post("/push/reset")
def push_reset(admin: Admin, db: Db, scope: str, confirm: str = Form(...),
               device_revision: str | None = Form(None), role: str | None = None, user_id: int | None = None, subscription_id: int | None = None):
    if confirm != "yes":
        raise HTTPException(400, "Требуется подтверждение сброса")
    _, revision = reset_target(db, scope, role, user_id, subscription_id)
    if scope == "device" and (not device_revision or revision != device_revision):
        raise HTTPException(409, "Подписка изменилась. Откройте подтверждение сброса заново.")
    try:
        result = reset_subscriptions(scope, role, user_id, subscription_id, device_revision)
    except SQLAlchemyError as exc:
        raise HTTPException(503, "Хранилище push недоступно. Сброс не выполнен.") from exc
    if result is None:
        raise HTTPException(409, "Подписка изменилась. Откройте подтверждение сброса заново.")
    return page("Сброс push выполнен",
        f"<p>Удалено подписок: <strong>{result[0]}</strong>. Отменено заданий: <strong>{result[1]}</strong>.</p>"
        "<p>Повторное включение — вручную в приложении.</p>"
        "<p><a href='/api/admin/push/diagnostics/view'>Вернуться к диагностике</a></p>")


def full_reset_link():
    return "<a class='reset-link reset-global' href='/api/admin/push/full-reset/confirm'>Полный сброс push и истории</a>"


@router.get("/push/full-reset/confirm", response_class=HTMLResponse)
def push_full_reset_confirm(admin: Admin):
    return page("Полный сброс push",
        "<p><strong>Будут безвозвратно удалены все push-подписки, очередь и история уведомлений.</strong></p>"
        "<p>Статистика и нумерация подписок начнутся заново (первая подписка №1). Все пользователи, включая администратора, "
        "должны будут вручную включить уведомления на каждом устройстве. "
        "Пуши, уже переданные внешнему провайдеру, отозвать нельзя. "
        "Переписка, пользователи и другие данные школы сохранены.</p>"
        "<form method='post' action='/api/admin/push/full-reset'>"
        "<label>Введите СБРОС<input name='confirm' required autocomplete='off' pattern='СБРОС'></label>"
        "<button type='submit' class='danger'>Удалить всё и начать заново</button>"
        "<a href='/api/admin/push/diagnostics/view'>Отмена</a></form>")


@router.post("/push/full-reset", response_class=HTMLResponse)
def push_full_reset(admin: Admin, confirm: str = Form(...)):
    if confirm != "СБРОС":
        raise HTTPException(400, "Введите СБРОС для подтверждения")
    try:
        subscriptions, jobs = full_reset_push()
    except SQLAlchemyError as exc:
        raise HTTPException(503, "Хранилище push недоступно. Сброс не выполнен.") from exc
    return page("Полный сброс push выполнен",
        f"<p>Удалено подписок: <strong>{subscriptions}</strong>. "
        f"Удалено заданий и записей истории: <strong>{jobs}</strong>.</p>"
        "<p>Статистика обнулена, нумерация подписок сброшена. Повторное включение — вручную в приложении.</p>"
        "<p><a href='/api/admin/push/diagnostics/view'>Вернуться к диагностике</a></p>")


@router.get("/push/statistics/reset/confirm", response_class=HTMLResponse)
def push_statistics_reset_confirm(admin: Admin):
    return page("Сброс статистики push",
        "<p>Счётчики завершённых отправок и подтверждений начнутся заново. "
        "История уведомлений, подписки и ожидающие задания сохранятся.</p>"
        "<form method='post' action='/api/admin/push/statistics/reset'>"
        "<input type='hidden' name='confirm' value='yes'>"
        "<button type='submit' class='danger'>Сбросить статистику</button>"
        "<a href='/api/admin/push/diagnostics/view'>Отмена</a></form>")


@router.post("/push/statistics/reset", response_class=HTMLResponse)
def push_statistics_reset(admin: Admin, confirm: str = Form(...)):
    if confirm != "yes":
        raise HTTPException(400, "Требуется подтверждение сброса")
    try:
        since = reset_statistics()
    except SQLAlchemyError as exc:
        raise HTTPException(503, "Хранилище push недоступно. Сброс не выполнен.") from exc
    return page("Статистика сброшена",
        f"<p>Новый период: {cell(date(since))} (МСК).</p>"
        "<p><a href='/api/admin/push/diagnostics/view'>Вернуться к диагностике</a></p>")


def device_row(name, role, uid, d):
    if d is None:
        values = [cell(name), cell(label(role)), cell(uid), "—", "—",
                  pill("Нет подписки", "bad"), "—", "—", reset_link("account", "Сбросить push", role, uid)]
    else:
        active = pill("Активна", "good") if d["eligible"] else pill("Неактивна", "bad")
        receipt = d["last_receipt_status"]
        if d["state"] == "reset":
            delivery = pill("Сброшена администратором", "bad")
        elif d["state"] == "expired":
            delivery = pill("Недействительна", "bad")
        elif d["state"] == "accepted" and not d["last_received_at"]:
            delivery = pill("Нет подтверждения", "warn")
        else:
            delivery = pill(label(d["state"]))
        if receipt:
            delivery += "<br><span class='muted'>Последний отчёт: </span>" + pill(label(receipt), "good" if receipt == "displayed" else "")
        technical = details([
            ("Устройство", d["device"] or "Не определено"), ("Провайдер", d["provider"]), ("HTTP", d["http_status"]),
            ("Сессия активна", "Да" if d["session_active"] is True else "Нет" if d["session_active"] is False else "Не привязана"),
            ("Создана", date(d["created_at"])), ("Синхронизация", date(d["synced_at"])),
            ("Принято провайдером", date(d["last_success_at"])),
            ("Получено устройством", date(d["last_received_at"])),
            ("Дата подтверждения", date(d["last_receipt_at"]))])
        values = [cell(name), cell(label(role)), cell(uid), cell(d["id"]), cell(d["device"] or "Не определено"),
                  active, delivery, cell(date(d["last_attempt_at"])), technical +
                  "<div class='reset-actions'>" +
                  (reset_link("device", "Сброс устройства", subscription_id=d["id"]) if d["device_reset_supported"] else "") +
                  reset_link("account", "Сброс пользователя", role, uid) + "</div>"]
    return "<tr>" + "".join(f"<td>{v}</td>" for v in values) + "</tr>"


@router.get("/push/diagnostics/view", response_class=HTMLResponse)
def push_view(admin: Admin, db: Db, q: str = Query("", max_length=160), role: str = "", status: str = "active", sort: str = "", direction: str = "asc"):
    q, role, status = normalize_filters(q, role, status)
    data = push_diagnostics(admin, db)
    users = list_users(admin, db)+admin_rows(db)
    groups = {(u["role"], u["id"]): (u["full_name"], []) for u in users}
    for d in data["devices"]:
        groups.setdefault((d["role"], d["user_id"]), ("Неизвестный пользователь", []))[1].append(d)
    rows = []
    order = {"admin": 0, "teacher": 1, "student": 2}
    for (r, uid), (name, devices) in sorted(groups.items(), key=lambda item: (order.get(item[0][0], 3), item[1][0].casefold())):
        if role and r != role:
            continue
        if not devices:
            if status in ("", "missing") and matches(q, name, uid):
                rows.append((name, r, uid, None))
            continue
        for d in devices:
            if not matches(q, name, uid, d["id"], d["device"]):
                continue
            if status == "missing" or (status == "active" and not d["eligible"]) or (status == "inactive" and d["eligible"]):
                continue
            rows.append((name, r, uid, d))
    headers = ["Пользователь", "Роль", "ID", "Подписка №", "Устройство", "Активность", "Доставка", "Последняя попытка (МСК)", "Детали"]
    keys = {"name": lambda r: r[0].casefold(), "role": lambda r: label(r[1]), "id": lambda r: r[2],
            "subscription": lambda r: r[3]["id"] if r[3] else None,
            "device": lambda r: r[3]["device"] if r[3] else None,
            "active": lambda r: r[3]["eligible"] if r[3] else None,
            "delivery": lambda r: label(r[3]["state"]) if r[3] else None,
            "attempt": lambda r: time_key(r[3]["last_attempt_at"]) if r[3] else None}
    rows = sort_rows(rows, sort, direction, keys)
    context = ([*keys, None], {"q": q, "role": role, "status": status, "sort": sort, "direction": direction})
    grid = "<table><thead><tr>" + headings(headers, context) + "</tr></thead><tbody>"
    grid += "".join(device_row(*r) for r in rows) or "<tr><td colspan='9'>Ничего не найдено</td></tr>"
    grid += "</tbody></table>"
    queue = data["queue"]
    return page("Push-диагностика", stats([
        ("Push", "включён" if data["enabled"] else "выключен"),
        ("Всего", data["registered"]), ("Активные", data["eligible"]),
        ("Неактивные", data["registered"] - data["eligible"]),
        ("Без подтверждения (отправки)", queue["states"].get("accepted_without_receipt", 0))])
        + "<div class='reset-actions'>" + reset_link("all", "Сбросить push у всех") + full_reset_link() + "</div>"
        + filters(q, role, status, sort, direction) + "<div class='scroll'>" + grid + "</div>"
        + "<details class='queue'><summary>Статистика очереди и подтверждений</summary>"
        + "<div class='reset-actions'><a class='reset-link' href='/api/admin/push/statistics/reset/confirm'>Сбросить статистику</a></div>"
        + (f"<p class='muted'>Статистика с {cell(date(queue['statistics_since']))} (МСК); ожидающие задания учитываются всегда.</p>" if queue.get("statistics_since") else "")
        + "<div class='scroll'>"
        + table(["Состояние", "Количество"], [(label(k), v) for k, v in queue["states"].items()])
        + table(["Подтверждение", "Количество"], [(label(k), v) for k, v in queue["receipts"].items()])
        + "</div></details><p class='muted'>Последний отчёт устройства может относиться к более ранней отправке. "
        "Подтверждение показа не означает прочтение.</p>"
        + "<p><a href='/api/admin/push/diagnostics'>Исходный JSON</a></p>")


def history_status(state, received, receipt):
    if receipt:
        return receipt
    if received:
        return "received"
    if state == "accepted":
        return "accepted_without_receipt"
    return state


@router.get("/push/history/view", response_class=HTMLResponse)
def push_history_view(admin: Admin, db: Db, q: str = Query("", max_length=160),
                      period: int = Query(10, ge=1, le=10), status: str = "",
                      sort: str = "created", direction: str = "desc"):
    names = {u["id"]: u["full_name"] for u in list_users(admin, db)+admin_rows(db)}
    cutoff = datetime.now(UTC) - timedelta(days=period)
    with runtime_database.RuntimeSessionLocal() as runtime:
        records = runtime.execute(
            select(PushJob.created_at, PushJob.subscription_id, PushJob.state,
                   PushJob.attempts, PushJob.received_at, PushJob.receipt_status,
                   PushJob.http_status, PushJob.receipt_at,
                   func.coalesce(PushJob.recipient_role, PushSubscription.role).label("role"),
                   func.coalesce(PushJob.recipient_user_id, PushSubscription.user_id).label("user_id"))
            .outerjoin(PushSubscription, and_(
                PushSubscription.id == PushJob.subscription_id,
                PushSubscription.revision == PushJob.revision))
            .where(PushJob.created_at >= cutoff)
            .order_by(PushJob.created_at.desc())
        ).all()
    rows = []
    statuses = {"queued": "В очереди", "accepted_without_receipt": "Нет подтверждения",
                **LABELS}
    for r in records:
        name = ("Администратор" if r.role == "admin" and r.user_id is None else
                names.get(r.user_id, "Получатель неизвестен"))
        state = history_status(r.state, r.received_at, r.receipt_status)
        if status and status != state:
            continue
        if not matches(q, name, r.user_id, r.subscription_id):
            continue
        rows.append((r, name, state))
    keys = {"created": lambda x: time_key(x[0].created_at),
            "name": lambda x: x[1].casefold(),
            "subscription": lambda x: x[0].subscription_id,
            "status": lambda x: statuses.get(x[2], x[2]),
            "attempts": lambda x: x[0].attempts}
    rows = sort_rows(rows, sort, direction, keys)
    params = {"q": q, "period": period, "status": status, "sort": sort, "direction": direction}
    choices = sorted({history_status(r.state, r.received_at, r.receipt_status) for r in records} | ({status} if status else set()))
    form = ("<form data-live-filter method='get' action='/api/admin/push/history/view'>"
            f"<input type='hidden' name='sort' value='{escape(sort)}'>"
            f"<input type='hidden' name='direction' value='{escape(direction)}'>"
            f"<label>Получатель<input name='q' value='{escape(q)}' placeholder='Имя или ID'></label>"
            "<label>Период<select name='period'>" + options(
                [(str(n), f"{n} дн.") for n in (1, 3, 7, 10)], str(period))
            + "</select></label><label>Статус<select name='status'>"
            + options([("", "Все")] + [(k, statuses.get(k, k)) for k in choices], status)
            + "</select></label><a href='/api/admin/push/history/view'>Сбросить</a>"
            "<noscript><button type='submit'>Применить</button></noscript></form>")
    headers = ["Создано (МСК)", "Получатель", "Подписка №", "Статус", "Попытки", "HTTP", "Подтверждение (МСК)"]
    grid = "<table><thead><tr>" + headings(headers, ([*keys, None, None], params)) + "</tr></thead><tbody>"
    for r, name, state in rows:
        tone = "good" if state in ("received", "displayed") else "bad" if state in ("failed", "cancelled", "display_failed") else "warn" if state == "accepted_without_receipt" else ""
        recipient = cell(name)
        if r.role in ("admin", "teacher", "student"):
            recipient += "<div>" + reset_link("account", "Сбросить push", r.role, r.user_id) + "</div>"
        values = [cell(date(r.created_at)), recipient, cell(r.subscription_id),
                  pill(statuses.get(state, state), tone), cell(r.attempts),
                  cell(r.http_status), cell(date(r.receipt_at))]
        grid += "<tr>" + "".join(f"<td>{v}</td>" for v in values) + "</tr>"
    if not rows:
        grid += "<tr><td colspan='7'>Ничего не найдено</td></tr>"
    grid += "</tbody></table>"
    return page("История уведомлений", "<div class='reset-actions'>" +
                reset_link("all", "Сбросить push у всех") + full_reset_link() + "</div>" + form + f"<p class='muted'>Найдено: {len(rows)} · Время московское</p>"
                + "<div class='scroll'>" + grid + "</div>"
                + "<p class='muted'>Одна строка — одно задание доставки на устройство. "
                "Дата создания задания не равна времени сетевой отправки. "
                "Получатель сохраняется при удалении подписки (для старых записей без сохранённого получателя он может быть неизвестен). "
                "Подтверждение показа не означает прочтение.</p>")
