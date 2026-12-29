import { telegramId, maxId } from "./services/usersApi.js";
import { For } from "solid-js";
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
import ToolbarSelect from "../../shared/components/ToolbarSelect.jsx";
const messengers = [
  { platform: "telegram", label: "Telegram", accountId: telegramId },
  { platform: "max", label: "MAX", accountId: maxId },
];

export default function UsersPage(options) {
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
        <ToolbarSelect
          class="user-sort-field"
          selectClassName="user-sort"
          aria-label="Сортировка пользователей"
          value={options.userSort}
          onChange={(e) => options.setUserSort(e.target.value)}
        >
          <option value="name-asc">По имени</option>
          <option value="name-desc">Имя: Я — А</option>
          <option value="teachers">Сначала учителя</option>
          <option value="students">Сначала ученики</option>
        </ToolbarSelect>
        {!options.archived && <Button
          variant="primary"
          class="user-add-btn ui-toolbar-control"
          title="Добавить участника"
          onClick={() => options.openCreate()}
        >
          <Plus aria-hidden="true" />
          <span class="user-add-label">Добавить</span>
        </Button>}
        <span class="user-total ui-toolbar-control ui-toolbar-total">
          Всего <CountBadge as="b" value={options.visibleUsers.length} label="пользователей" />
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
                    onClick={() => options.setUserInfo((current) => (current === user.id ? null : user.id))}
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
                      <p class="user-details-role">{user.role === "student" ? "Ученик" : user.role === "teacher" ? "Преподаватель" : "Администратор"}</p>
                      {["teacher", "student"].includes(user.role) && (
                        <section class="user-details-section">
                          <h3>Вход в UknowSchool</h3>
                          <div class="user-info-login"><span>Логин</span><b>{user.web_username || user.full_name}</b></div>
                          <p class="hint">Для входа используется единый код доступа.</p>
                        </section>
                      )}
                      <section class="user-details-section">
                        <h3>Мессенджеры</h3>
                        <p class="hint">Управление подключениями к ботам школы.</p>
                        <For each={messengers}>
                          {({ platform, label, accountId }) => {
                            const connected = () => Boolean(accountId(user));
                            return (
                              <div class="user-messenger-card">
                                <div class="user-messenger-heading">
                                  <b>{label}</b>
                                  <span class={"user-messenger-status" + (connected() ? " is-connected" : "")}>{connected() ? "Подключён" : "Не подключён"}</span>
                                </div>
                                {connected() && <div class="user-messenger-id">ID: {accountId(user)}</div>}
                                <Button variant={connected() ? "outline" : "primary"} onClick={() => {
                                  options.setUserInfo(null);
                                  if (connected()) options.disconnectTelegram(user, false, platform);
                                  else options.openTelegram(user, platform);
                                }}>{connected() ? "Отключить" : "Подключить"} {label}</Button>
                                {platform === "telegram" && user.role === "student" && connected() && (
                                  <Button variant="ghost" onClick={() => {
                                    options.setUserInfo(null);
                                    options.disconnectTelegram(user, true);
                                  }}>Сбросить тему Telegram</Button>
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
