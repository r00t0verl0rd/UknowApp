import { telegramId, maxId } from "./services/usersApi.js";
import { For, createSignal } from "solid-js";
import {
  IconArchive as Archive,
  IconGraduationCap as GraduationCap,
  IconInfo as Info,
  IconPencil as Pencil,
  IconPlus as Plus,
  IconSearch as Search,
  IconSmile as Smile,
  IconUsers as Users,
  IconX as X,
} from "../../shared/components/Icons.jsx";
import Modal from "../../shared/components/Modal.jsx";
import Button from "../../shared/components/Button.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import IconButton from "../../shared/components/IconButton.jsx";
const messengers = [
  { platform: "telegram", label: "Telegram", accountId: telegramId },
  { platform: "max", label: "MAX", accountId: maxId },
];

export default function UsersPage(options) {
  const [summary, setSummary] = createSignal(null);
  const [summaryLoading, setSummaryLoading] = createSignal(false);
  const [summaryError, setSummaryError] = createSignal(false);
  let summaryRequest = 0;
  const openSummary = async id => {
    const next = options.userInfo === id ? null : id;
    const requestId = ++summaryRequest;
    options.setUserInfo(next);
    setSummary(null);
    setSummaryError(false);
    setSummaryLoading(Boolean(next));
    if (!next) return;
    try {
      const data = await options.request(`/api/admin/users/${next}/summary`);
      if (requestId === summaryRequest) setSummary(data);
    } catch {
      if (requestId === summaryRequest) setSummaryError(true);
    } finally {
      if (requestId === summaryRequest) setSummaryLoading(false);
    }
  };
  const dateTime = value => value ? new Date(typeof value === "number" ? value * 1000 : value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" }) : "Нет данных";
  return (
    <section class="workspace-panel users-panel">
      <div class="toolbar user-toolbar">
        <div class="participant-status-tabs ui-toolbar-control ui-toolbar-segmented" role="group" aria-label="Статус участников">
          <button type="button" class={"ui-toolbar-tab" + (!options.archived ? " is-current" : "")}
            aria-pressed={String(!options.archived)} onClick={() => options.selectArchive(false)}>Активные</button>
          <button type="button" class={"ui-toolbar-tab" + (options.archived ? " is-current" : "")}
            aria-pressed={String(options.archived)} onClick={() => options.selectArchive(true)}>Архив</button>
        </div>
        <div class="search workspace-search ui-toolbar-control">
          <Search />
          <input
            aria-label="Поиск по имени"
            placeholder="Поиск по имени"
            value={options.search}
            onInput={(e) => options.setSearch(e.target.value)}
          />
        </div>
        <span class="user-sort-field" title="Сортировка пользователей">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 6h16M4 12h11M4 18h6" /></svg>
          <select class="user-sort"
          aria-label="Сортировка пользователей"
          value={options.userSort}
          onChange={(e) => options.setUserSort(e.target.value)}
        >
          <option value="name-asc">По имени</option>
          <option value="name-desc">Имя: Я — А</option>
          <option value="teachers">Сначала учителя</option>
          <option value="students">Сначала ученики</option>
        </select>
        </span>
        {!options.archived && <Button
          variant="primary"
          class="user-add-btn ui-toolbar-control"
          title="Добавить участника"
          onClick={() => options.openCreate()}
        >
          <Plus aria-hidden="true" />
          <span class="user-add-label">Добавить</span>
        </Button>}
        <span class="user-total schedule-counter ui-lesson-counter" data-counter="queue" title="Всего пользователей">
          <span>Всего</span><CountBadge as="b" value={options.visibleUsers.length} label="пользователей" />
        </span>
      </div>
      <div class="user-list" role="region" aria-label={options.archived ? "Архив участников" : "Список пользователей"} aria-busy={options.archived && options.archiveLoading}>
        {options.archived && options.archiveError && <div class="stack"><p class="hint">{options.archiveError}</p><Button onClick={options.loadArchive}>Повторить</Button></div>}
        {options.archived && options.archiveLoading && <p class="hint">Загрузка архива…</p>}
        {options.archived && !options.archiveLoading && !options.archiveError && !options.visibleUsers.length && <p class="hint">{options.search ? "Никого не найдено" : "Архив пуст"}</p>}
        <For each={options.visibleUsers}>
          {(user) => (
            <div class={options.archived ? "user-row is-archived" : "user-row"} data-view-anchor={"user:" + user.id}>
              <div class={"avatar " + user.role}>
                {user.role === "teacher" ? (
                  <GraduationCap />
                ) : user.role === "student" ? (
                  <Smile />
                ) : (
                  <Users />
                )}
              </div>
              <b class="user-person-info" title={user.archived_at ? "В архиве с " + new Date(user.archived_at).toLocaleDateString("ru-RU") : user.full_name}>{user.full_name}</b>
              <div class="user-actions">
                {options.archived ? <>
                  <Button size="small" variant="outline" disabled={options.deletingUser} onClick={() => options.restoreArchivedUser(user)}
                    aria-label={`Восстановить ${user.full_name}`}>Восстановить</Button>
                  <Button size="small" variant="danger" disabled={options.deletingUser}
                    onClick={() => options.removeUser(user)} aria-label={`Удалить полностью ${user.full_name}`}>Удалить полностью</Button>
                </> : <>
                <IconButton
                  class="user-action-btn edit-btn"
                  onClick={() => options.openEdit(user)}
                  title="Изменить профиль"
                  aria-label={`Изменить профиль ${user.full_name}`}
                >
                  <Pencil />
                </IconButton>
                <div class="user-info-wrap">
                  <IconButton
                    class={
                      "user-action-btn user-info-btn" + (options.userInfo === user.id ? " is-open" : "")
                    }
                    type="button"
                    title="Информация об участнике"
                    aria-label={"Информация об участнике: " + user.full_name}
                    aria-expanded={options.userInfo === user.id}
                    aria-haspopup="dialog"
                    onClick={() => openSummary(user.id)}
                  >
                    <Info />
                  </IconButton>
                  {options.userInfo === user.id && (
                    <Modal
                      class="user-details"
                      labelledBy="user-details-title"
                      onClose={() => options.setUserInfo(null)}
                    >
                      <div class="modal-head">
                        <h2 id="user-details-title">{user.full_name}</h2>
                        <IconButton onClick={() => options.setUserInfo(null)} aria-label="Закрыть">
                          <X size={14} />
                        </IconButton>
                      </div>
                      <div class="user-details-summary" aria-label="Сводка об участнике">
<div class="user-summary-identity"><span class="user-summary-pill"><span>Роль</span><b>{user.role === "student" ? "Ученик" : user.role === "teacher" ? "Преподаватель" : "Администратор"}</b></span><span class="user-summary-pill"><span>Статус</span><b>{user.archived_at ? "В архиве" : "Активен"}</b></span></div>
<section class="user-summary-group"><h3>Профиль</h3><div class="user-summary-grid"><span class="user-summary-pill"><span>Регистрация</span><b>{user.created_at && !Number.isNaN(Date.parse(user.created_at)) ? new Date(user.created_at).toLocaleDateString("ru-RU") : "Нет данных"}</b></span>
<span class="user-summary-pill"><span>В школе</span><b>{user.created_at ? Math.max(0, Math.floor((Date.now() - Date.parse(user.created_at)) / 86400000)) + " дн." : "Нет данных"}</b></span>
{["teacher", "student"].includes(user.role) && <span class="user-summary-pill"><span>Логин</span><b>{user.web_username || user.full_name}</b></span>}
{user.role === "student" && options.overview?.teachers && <span class="user-summary-pill"><span>Преподаватель</span><b>{options.overview.teachers.find(teacher => teacher.students?.some(student => String(student.id) === String(user.id)))?.full_name || "Не назначен"}</b></span>}
{user.role === "teacher" && options.overview?.teachers && <span class="user-summary-pill"><span>Ученики</span><CountBadge value={options.overview.teachers.find(teacher => String(teacher.id) === String(user.id))?.students?.length ?? 0} label="учеников" /></span>}</div></section>
{summaryLoading() ? <span class="user-summary-message">Загрузка сводки…</span> : summaryError() ? <span class="user-summary-message">Сводка недоступна</span> : summary() && <>
<section class="user-summary-group"><h3>Активность</h3><div class="user-summary-grid"><span class="user-summary-pill"><span>Последний сохранённый вход</span><b>{dateTime(summary().last_session_at)}</b></span>
<span class="user-summary-pill"><span>Часовой пояс</span><b>{summary().timezone === "auto" ? "Авто" : summary().timezone}</b></span>
<span class="user-summary-pill"><span>Ближайший урок</span><b>{dateTime(summary().next_lesson_at)}</b></span>
<span class="user-summary-pill"><span>Последний урок</span><b>{dateTime(summary().last_lesson_at)}</b></span></div></section>
<section class="user-summary-group"><h3>Уведомления</h3><div class="user-summary-grid"><span class="user-summary-pill"><span>Push (все устройства)</span><b style={{color: summary().push_enabled ? "var(--success)" : "var(--muted)"}}>{summary().push_enabled ? "Включены" : "Нет активных подписок"}</b></span></div></section>
</>}
<section class="user-summary-group"><h3>Доступ</h3><div class="user-summary-grid"><span class="user-summary-pill"><span>Код доступа</span><b>{user.has_access_code ? "Создан" : "Нет"}</b></span>
<span class="user-summary-pill"><span>ID</span><b>{user.id}</b></span></div></section>
{user.additional_info && <span class="user-summary-note"><span>Доп. информация</span><b>{user.additional_info}</b></span>}
</div>
                      <section class="user-details-section">
                        <h3 class="user-summary-section-title">Мессенджеры</h3>
                        <For each={messengers}>
                          {({ platform, label, accountId }) => {
                            const connected = () => Boolean(accountId(user));
                            return (
                              <div class="user-messenger-card">
                                <div class="user-messenger-heading">
                                  <b>{label}</b>
                                  <span class={"user-messenger-status" + (connected() ? " is-connected" : "")}>{connected() ? "Подключён" : "Не подключён"}</span>
                                  {connected() && <span class="user-messenger-id">ID: {accountId(user)}</span>}
                                </div>
                                <Button class={connected() ? "messenger-disconnect" : "messenger-connect"} variant={connected() ? "outline" : "primary"} onClick={() => {
                                  options.setUserInfo(null);
                                  if (connected()) options.disconnectTelegram(user, false, platform);
                                  else options.openTelegram(user, platform);
                                }} aria-label={(connected() ? "Отключить " : "Подключить ") + label}>{connected() ? "Отключить" : "Подключить"}</Button>
                                {platform === "telegram" && user.role === "student" && connected() && (
                                  <Button class="messenger-reset" variant="ghost" onClick={() => {
                                    options.setUserInfo(null);
                                    options.disconnectTelegram(user, true);
                                  }}>Сбросить привязку к теме чата Telegram</Button>
                                )}
                              </div>
                            );
                          }}
                        </For>
                      </section>
                    </Modal>
                  )}
                </div>
                <IconButton
                  class="user-action-btn user-archive-btn"
                  onClick={() => options.removeUser(user)}
                  title="Архивировать или удалить"
                  aria-label={`Архивировать или удалить ${user.full_name}`}
                >
                  <Archive />
                </IconButton>
                </>}
              </div>
            </div>
          )}
        </For>
      </div>
    </section>
  );
}
