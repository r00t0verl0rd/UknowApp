import { For } from "solid-js";
import { createSignal, createEffect } from "solid-js";
import {
  IconCheck as Check,
  IconArchive as Archive,
  IconCopy as Copy,
  IconRefreshCw as RefreshCw,
  IconTrash2 as Trash2,
  IconX as X,
  IconUnlink as Unlink,
} from "../../../shared/components/Icons.jsx";
import Modal from "../../../shared/components/Modal.jsx";
import ConfirmDialog from "../../../shared/components/ConfirmDialog.jsx";
import Button from "../../../shared/components/Button.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import FormField from "../../../shared/components/FormField.jsx";
import { cleanMessengerIdInput } from "../services/messengerId.js";
async function copyText(value) {
  try {
    if (window.isSecureContext && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Если API буфера недоступно, используем запасной способ.
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);
  let copied = false;
  try {
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  }
  textarea.remove();
  return copied;
}
export default function UserDialogs(options) {
  const [confirmNewCode, setConfirmNewCode] = createSignal(false);
  const [permanentCandidate, setPermanentCandidate] = createSignal(null);
  createEffect(() => options.deleteCandidate?.id, () => setPermanentCandidate(null));
  createEffect(
    () => [options.modal?.id, options.modal?.mode],
    () => {
      setConfirmNewCode(false);
    },
  );
  return (
    <>
      {options.modal?.mode === "telegram" && (
        <Modal onClose={() => options.setModal(null)}>
          <div class="modal-head">
            <div><div class="eyebrow">{options.modal.user.full_name}</div><h2>Подключить {options.modal.platform === "max" ? "MAX" : "Telegram"}</h2></div>
            <IconButton aria-label="Закрыть" onClick={() => options.setModal(null)}><X /></IconButton>
          </div>
          <div class="stack">
            <section>
              <h3>Через бота</h3>
              <p>Участник открывает бота школы в {options.modal.platform === "max" ? "MAX" : "Telegram"}, нажимает «Старт» и отправляет свой действующий код входа в UknowSchool.</p>
              <Button onClick={async () => options.notify(await copyText("Откройте бота школы в " + (options.modal.platform === "max" ? "MAX" : "Telegram") + ", нажмите «Старт» и отправьте ему ваш код входа в UknowSchool.") ? "Инструкция скопирована" : "Не удалось скопировать инструкцию")}>Скопировать инструкцию</Button>
            </section>
            <section>
              <h3>Вручную по ID участника</h3>
              <p>Если вы знаете числовой ID участника, впишите его в профиль и нажмите «Сохранить».</p>
              <Button onClick={() => options.openEdit(options.modal.user, options.modal.platform === "max" ? "max" : true)}>Ввести ID</Button>
            </section>
            <Button variant="ghost" onClick={() => options.makeCode(options.modal.user)}>Код потерян? Перевыпустить</Button>
          </div>
        </Modal>
      )}
      {options.modal && !["create-personal", "telegram"].includes(options.modal.mode) && (
        <Modal
          onClose={() => options.setModal(null)}
          closeOnBackdrop={!options.savingUser}
          class={`${options.modal.mode === "create" ? "create-participant-modal" : options.modal.mode === "edit" ? "participant-profile-modal" : ""}`}
        >
          <div class="modal-head">
            <div>
              {options.modal.mode !== "edit" && (
                <div class="eyebrow">
                  {options.modal.mode === "create" ? "Новый участник" : "Назначение учителя"}
                </div>
              )}
              <h2>
                {options.modal.mode === "create"
                  ? "Добавить участника"
                  : options.modal.mode === "edit"
                    ? "Редактировать профиль участника"
                    : "Назначить ученика"}
              </h2>
            </div>
            <IconButton
              aria-label="Закрыть окно"
              title="Закрыть"
              disabled={options.savingUser}
              onClick={() => options.setModal(null)}
            >
              <X />
            </IconButton>
          </div>
          {options.modal.mode === "assign" ? (
            <form class="stack" onSubmit={options.assign}>
              <FormField label="Учитель">
                <select
                  value={options.teacherId}
                  onChange={(event) => options.setTeacherId(event.target.value)}
                  required
                >
                  <For each={options.allTeachers}>
                    {(teacher) => <option value={teacher.id}>{teacher.full_name}</option>}
                  </For>
                </select>
              </FormField>
              <FormField label="Ученик">
                <select
                  value={options.studentId}
                  onChange={(event) => options.setStudentId(event.target.value)}
                  required
                >
                  <For each={options.allStudents}>
                    {(student) => <option value={student.id}>{student.full_name}</option>}
                  </For>
                </select>
              </FormField>
              <p class="hint">Если ученик уже занимается с другим учителем, новое назначение заменит прежнее.</p>
              <div class="modal-actions">
                <Button variant="ghost" onClick={() => options.setModal(null)}>
                  Отмена
                </Button>
                <Button type="submit" variant="primary" disabled={!options.allStudents.length}>
                  Создать связь
                </Button>
              </div>
            </form>
          ) : (
            <form class="stack" onSubmit={options.saveUser}>
              <FormField label="Имя и фамилия">
                <input
                  value={options.name}
                  onInput={(event) => {
                    const nextName = event.target.value;
                    options.setName(nextName);
                    if (!options.panelLogin || options.panelLogin === options.name)
                      options.setPanelLogin(nextName);
                  }}
                  minLength="2"
                  maxLength="160"
                  required
                />
              </FormField>
              {options.role === "student" && (
                <FormField label="Доп. инфо">
                  <input
                    value={options.additionalInfo}
                    onInput={(event) => options.setAdditionalInfo(event.target.value)}
                    maxLength="500"
                  />
                </FormField>
              )}
              <FormField label="Роль">
                <select value={options.role} onChange={(event) => options.setRole(event.target.value)}>
                  <option value="teacher">Учитель</option>
                  <option value="student">Ученик</option>
                </select>
              </FormField>
              <FormField label="Telegram ID">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={options.telegramId}
                  onInput={(event) => options.setTelegramId(cleanMessengerIdInput(event.currentTarget))}
                />
              </FormField>
              <FormField label="MAX ID">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={options.maxId}
                  onInput={(event) => options.setMaxId(cleanMessengerIdInput(event.currentTarget))}
                />
              </FormField>
              {["teacher", "student"].includes(options.role) && (
                <div class="panel-credentials-panel">
                  <div class="panel-credential-row panel-login-edit-row">
                    <label for="panel-web-login">Логин веб-панели</label>
                    <input
                      id="panel-web-login"
                      value={options.panelLogin || options.name}
                      onInput={(event) => options.setPanelLogin(event.target.value)}
                      minLength="2"
                      maxLength="160"
                      required
                      autoComplete="off"
                    />
                  </div>
                  {options.modal.mode === "edit" &&
                    options.users.find((user) => user.id === options.modal.id)?.role === options.role && (
                      <div class="panel-credential-row panel-access-row">
                        <span>Единый код доступа</span>
                        <div class="panel-access-value">
                          <b>XXX-XXX</b>
                          <Button
                            variant="outline"
                            class="password-code-refresh"
                            onClick={() => setConfirmNewCode(true)}
                            disabled={options.savingUser}
                            title="Старый код сразу перестанет действовать"
                          >
                            <RefreshCw size={16} />
                            Новый код
                          </Button>
                        </div>
                      </div>
                    )}
                </div>
              )}
              {options.modal.mode === "edit" &&
                options.role !== options.users.find((user) => user.id === options.modal.id)?.role && (
                  <p class="hint">
                    При смене роли активные назначения будут закрыты. История переписок сохранится.
                  </p>
                )}
              <div class="modal-actions participant-form-actions">
                <Button type="submit" variant="primary" disabled={options.savingUser}>
                  {options.savingUser ? (
                    "Сохраняем…"
                  ) : (
                    <>
                      <Check />
                      Сохранить
                    </>
                  )}
                </Button>
                {options.modal.mode === "edit" && (
                  <IconButton
                    tone="danger"
                    class="user-action-btn"
                    onClick={() =>
                      options.removeUser(options.users.find((user) => user.id === options.modal.id))
                    }
                    disabled={options.savingUser}
                    title="Архивировать или удалить"
                    aria-label="Архивировать или удалить"
                  >
                    <Archive size={16} />
                  </IconButton>
                )}
              </div>
            </form>
          )}
        </Modal>
      )}

      {options.modal?.mode === "edit" && confirmNewCode() && (
        <ConfirmDialog
          eyebrow="Код доступа"
          title="Перевыпустить единый код?"
          titleId="new-access-code-title"
          busy={options.savingUser}
          tone="primary"
          confirmLabel="Выдать код"
          onClose={() => setConfirmNewCode(false)}
          onConfirm={async () => {
            setConfirmNewCode(false);
            await options.regeneratePanelAccessCode();
          }}
        >
          Этот код нужен для входа в веб-панель и подключения Telegram или MAX. Старый код сразу перестанет работать, а участнику потребуется войти заново. Передайте ему новый код.
        </ConfirmDialog>
      )}

      {options.deleteCandidate && permanentCandidate() !== options.deleteCandidate.id && (
        <Modal role="alertdialog" labelledBy="delete-user-title" class="confirm-delete-modal"
          closeOnBackdrop={!options.deletingUser}
          onClose={() => !options.deletingUser && options.setDeleteCandidate(null)}>
          <div class="modal-head">
            <h2 id="delete-user-title">{options.deleteCandidate.full_name}</h2>
            <IconButton aria-label="Закрыть" disabled={options.deletingUser}
              onClick={() => options.setDeleteCandidate(null)}><X /></IconButton>
          </div>
          <div class="participant-action-list">
            {!options.deleteCandidate.archived_at && (
              <button type="button" class="participant-action-card"
                aria-labelledby="participant-archive-label" aria-describedby="participant-archive-description"
                disabled={options.deletingUser} onClick={() => options.confirmRemoveUser(true)}>
                <span class="participant-action-icon"><Archive aria-hidden="true" /></span>
                <span class="participant-action-copy">
                  <span class="participant-action-title" id="participant-archive-label">В архив</span>
                  <span class="hint" id="participant-archive-description">История сохранится. Можно восстановить участника.</span>
                </span>
              </button>
            )}
            <button type="button" class="participant-action-card participant-action-card--danger"
              aria-labelledby="participant-purge-label" aria-describedby="participant-purge-description"
              disabled={options.deletingUser} onClick={() => setPermanentCandidate(options.deleteCandidate.id)}>
              <span class="participant-action-icon"><Trash2 aria-hidden="true" /></span>
              <span class="participant-action-copy">
                <span class="participant-action-title" id="participant-purge-label">Удалить полностью</span>
                <span class="hint" id="participant-purge-description">Профиль, занятия и чаты удалятся навсегда.</span>
              </span>
            </button>
            <Button class="participant-action-cancel" variant="ghost" disabled={options.deletingUser}
              onClick={() => options.setDeleteCandidate(null)}>Отмена</Button>
          </div>
        </Modal>
      )}

      {options.deleteCandidate && permanentCandidate() === options.deleteCandidate.id && (
        <ConfirmDialog title="Удалить полностью?" titleId="purge-participant-title"
          describedBy="purge-participant-description" confirmLabel="Удалить" cancelLabel="Назад"
          busy={options.deletingUser} busyLabel="Удаляем…"
          onClose={() => setPermanentCandidate(null)}
          onConfirm={() => options.confirmRemoveUser(false)}>
          <b>{options.deleteCandidate.full_name}</b>
          {" — профиль, занятия и переписки в приложении будут удалены. Восстановление невозможно."}
          {options.deleteCandidate.role === "teacher" && (
            <span class="participant-delete-notice">У учеников изменятся баланс и число пройденных занятий.</span>
          )}
        </ConfirmDialog>
      )}

      {options.unassignCandidate && (
        <ConfirmDialog
          eyebrow="Назначение"
          title="Отвязать ученика?"
          titleId="unassign-student-title"
          busy={options.unassigningStudent}
          icon={<Unlink />}
          confirmLabel="Отвязать ученика"
          busyLabel="Отвязываем…"
          onClose={() => options.setUnassignCandidate(null)}
          onConfirm={options.confirmUnassignStudent}
        >
          Ученик «<b>{options.unassignCandidate.full_name}</b>» перейдёт в список «Без учителя».
          История переписки сохранится, но старый диалог закроется.
        </ConfirmDialog>
      )}

      {options.disconnectCandidate && (
        <ConfirmDialog
          eyebrow={options.disconnectCandidate.platform === "max" ? "MAX" : "Telegram"}
          title={options.disconnectCandidate.topicOnly ? "Сбросить тему Telegram?" : (options.disconnectCandidate.platform === "max" ? "Отключить MAX?" : "Отключить Telegram?")}
          titleId="disconnect-telegram-title"
          busy={options.disconnectingTelegram}
          confirmLabel={options.disconnectCandidate.topicOnly ? "Сбросить тему" : "Отключить"}
          busyLabel="Выполняем…"
          onClose={() => options.setDisconnectCandidate(null)}
          onConfirm={options.confirmDisconnectTelegram}
        >
          Профиль и переписка «<b>{options.disconnectCandidate.full_name}</b>» сохранятся в UknowSchool.
          {options.disconnectCandidate.topicOnly
            ? " Личный Telegram останется подключён. Для новой темы добавьте бота заново или дождитесь первого сообщения ученика из нужной темы."
            : " Сообщения через этот мессенджер будут доступны после повторного подключения."}
        </ConfirmDialog>
      )}

      {options.issuedCredential && (
        <Modal onClose={() => options.setIssuedCredential(null)} class="credential-modal">
          <div class="modal-head">
            <div>
              <div class="eyebrow">
                {options.issuedCredential.role === "student"
                  ? "Доступ ученика"
                  : "Доступ преподавателя"}
              </div>
              <h2>{options.issuedCredential.full_name}</h2>
            </div>
            <IconButton aria-label="Закрыть" onClick={() => options.setIssuedCredential(null)}>
              <X />
            </IconButton>
          </div>
          <div class="credential-field">
            <div class="credential-field-label">Логин</div>
            <div class="credential-field-value">
              <b>{options.issuedCredential.username}</b>
              <IconButton
                onClick={async () =>
                  options.notify(
                    (await copyText(options.issuedCredential.username))
                      ? "Логин скопирован"
                      : "Не удалось скопировать логин",
                  )
                }
                aria-label="Скопировать логин"
              >
                <Copy size={16} />
              </IconButton>
            </div>
          </div>
          <div class="credential-field credential-field-code">
            <div class="credential-field-label">Единый код доступа</div>
            <div class="credential-field-value">
              <b>{options.issuedCredential.code}</b>
              <IconButton
                onClick={async () =>
                  options.notify(
                    (await copyText(options.issuedCredential.code))
                      ? "Код доступа скопирован"
                      : "Не удалось скопировать код доступа",
                  )
                }
                aria-label="Скопировать код доступа"
              >
                <Copy size={16} />
              </IconButton>
            </div>
          </div>
          <div class="modal-actions credential-actions">
            <Button
              variant="primary"
              onClick={async () =>
                options.notify(
                  (await copyText(
                    "Логин: " +
                      options.issuedCredential.username +
                      "\nКод доступа: " +
                      options.issuedCredential.code,
                  ))
                    ? "Данные для входа скопированы"
                    : "Не удалось скопировать данные",
                )
              }
            >
              <Copy size={16} />
              Скопировать данные
            </Button>
          </div>
        </Modal>
      )}

      {options.code && (
        <Modal onClose={() => options.setCode(null)}>
          <div class="modal-head">
            <div>
              <div class="eyebrow">Подключение Telegram или MAX</div>
              <h2>{options.code.full_name}</h2>
            </div>
            <IconButton onClick={() => options.setCode(null)}>
              <X />
            </IconButton>
          </div>
          {options.code.username && <p class="hint">Логин веб-панели: <b>{options.code.username}</b></p>}
          <div class="invite-code">{options.code.code}</div>
          <p class="hint">
            {options.code.shared_access
              ? "Передайте этот код участнику. Для входа в веб-панель он вводит логин и этот код. Для подключения Telegram или MAX он отправляет тот же код боту. Код действует до перевыпуска."
              : "Передайте код ученику для подключения Telegram или MAX. Использовать его можно только один раз."}
          </p>
          <div class="modal-actions">
            <Button variant="ghost" onClick={() => options.setCode(null)}>
              Закрыть
            </Button>
            <Button
              variant="primary"
              onClick={async () =>
                options.notify(
                  (await copyText(options.code.code)) ? "Код скопирован" : "Не удалось скопировать код",
                )
              }
            >
              <Copy />
              Скопировать
            </Button>
          </div>
        </Modal>
      )}
    </>
  );
}
