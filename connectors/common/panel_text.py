"""Teacher panel presentation shared by Telegram and MAX, based on main's UI."""
import logging
from html import escape

logger = logging.getLogger(__name__)

ACCOUNT_NOT_LINKED = "Аккаунт ещё не подключён. Попросите администратора UknowSchool подключить Вас"
IDENTITY_ALREADY_LINKED = "Этот аккаунт уже привязан к другому пользователю. Обратитесь к администратору UknowSchool."
ACCOUNT_ALREADY_LINKED = "К этому профилю уже подключён другой аккаунт. Обратитесь к администратору UknowSchool."


INVALID_CONNECTION_CODE = "Код подключения не подошёл. Проверьте код."


async def notify_unlinked(spool, actor, send, *, gateway, explicit=False):
    """Account status notices belong to explicit onboarding commands, not chat traffic."""
    if not explicit:
        return
    if spool is not None and not spool.unlinked_notice_due(actor, explicit=explicit):
        return
    permission = await gateway.rpc("account.unlinked_notice", actor=actor, explicit=explicit)
    if permission.get("send_notice") is not True:
        logger.info("Unlinked notice suppressed by Core")
        return
    # A provider timeout may mean the message was actually sent. Do not retry
    # this noncritical notice blindly; an explicit /start can ask again later.
    if spool is not None:
        spool.mark_unlinked_notice(actor)
    logger.info("Unlinked notice reserved by Core")
    await send(ACCOUNT_NOT_LINKED)


async def notify_invalid_code(gateway, actor, event_id, send):
    """Recheck the current account and reserve a single error for this input."""
    permission = await gateway.rpc("account.invalid_code_notice", actor=actor, event_id=event_id)
    if permission.get("send_notice") is True:
        logger.info("Invalid-code notice reserved by Core")
        await send(INVALID_CONNECTION_CODE)
    else:
        logger.info("Invalid-code notice suppressed by Core")


def binding_conflict(result):
    return {
        "identity_already_linked": IDENTITY_ALREADY_LINKED,
        "account_already_linked": ACCOUNT_ALREADY_LINKED,
    }.get((result or {}).get("reason"))


NO_TEACHER = "Пока нет назначенного преподавателя."
WEB_MANAGEMENT = "Управление доступно в веб-панели."


def student_panel_text(items):
    return "Ваш преподаватель: " + items[0]["name"] if items else NO_TEACHER


def input_placeholder(chat):
    return ("Кому: " + chat["name"] if chat else "Сперва выберите ученика")[:64]


def message_count_text(count):
    last_two = count % 100
    last = count % 10
    noun = "сообщений" if 11 <= last_two <= 14 else (
        "сообщение" if last == 1 else "сообщения" if 2 <= last <= 4 else "сообщений")
    return f"{count} {noun}"


def teacher_panel_text(chat, visible, page, total, *, show_placeholder=False):
    if chat:
        lines = ["🔸 " + escape(chat["name"])]
        if chat["total"] > len(chat["messages"]):
            lines.append(f'Показано сообщений: {len(chat["messages"])} из {chat["total"]}.')
        if show_placeholder:
            lines.append(escape(input_placeholder(chat)))
        lines.append("")
        history = [escape(m["name"]) + ": " + escape(m["preview"]) for m in chat["messages"]]
        if not history:
            history = ["История пока пуста."]
    else:
        lines = ["<b>▫️ <u>Ваша группа:</u></b>"]
        if show_placeholder:
            lines.append(escape(input_placeholder(None)))
        lines.append("")
        history = []
        for item in visible:
            history.append("🔸 " + escape(item["name"]) + (f' · Непрочитанных: {item["unread"]}' if item["unread"] else ""))
            previews = item.get("unread_previews") or []
            history.extend("   " + escape(p) for p in previews)
            if item["unread"] > 3 and previews:
                history.append("   …ещё " + message_count_text(item["unread"] - 3))
            if item.get("show_last_message", not previews) and item.get("last_message"):
                history.append("   " + escape(item["last_message"]))
            history.append("")
        if not visible:
            history.append("Пока нет назначенных учеников.")
        if total > 1:
            history.append(f"Страница {page+1} из {total}.")

    result = "\n".join(lines + history).rstrip()
    # Limit the HTML payload conservatively for both providers. Never cut a tag,
    # an escaped entity or a Unicode surrogate in the middle.
    if len(result.encode("utf-16-le")) <= 7800:
        return result
    header = "\n".join(lines)
    kept = []
    remaining = 7800 - len((header + "\n…\n").encode("utf-16-le"))
    for line in (reversed(history) if chat else history):
        size = len((line + "\n").encode("utf-16-le"))
        if size > remaining:
            break
        kept.append(line)
        remaining -= size
    if chat:
        return "\n".join(lines + ["…"] + list(reversed(kept))).rstrip()
    return "\n".join(lines + kept + ["…"]).rstrip()
