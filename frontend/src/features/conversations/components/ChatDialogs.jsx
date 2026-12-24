import { For, createSignal } from "solid-js";
import { IconTrash2 as Trash2, IconX as X } from "../../../shared/components/Icons.jsx";
import Modal from "../../../shared/components/Modal.jsx";
import ConfirmDialog from "../../../shared/components/ConfirmDialog.jsx";
import Button from "../../../shared/components/Button.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import FormField from "../../../shared/components/FormField.jsx";
export default function ChatDialogs(options) {
  const [participantSearch, setParticipantSearch] = createSignal("");
  const [selectedParticipantId, setSelectedParticipantId] = createSignal("");
  const participants = () => options.users
    .filter((user) => user.role === "teacher" || user.role === "student")
    .filter((user) => user.full_name.toLocaleLowerCase("ru").includes(participantSearch().trim().toLocaleLowerCase("ru")))
    .sort((a, b) => a.full_name.localeCompare(b.full_name, "ru", { sensitivity: "base" })
      || Number(a.id) - Number(b.id));
  const selectedParticipant = () => options.users.find((user) => String(user.id) === selectedParticipantId());
  return (
    <>
      {options.modal?.mode === "create-personal" && (
        <Modal
          onClose={() => options.setModal(null)}
          closeOnBackdrop={!options.creating}
          class="create-participant-modal"
          labelledBy="personal-chat-title"
        >
          <div class="modal-head">
            <div>
              <div class="eyebrow">ЛИЧНЫЕ СООБЩЕНИЯ</div>
              <h2 id="personal-chat-title">Создать диалог</h2>
            </div>
            <IconButton
              onClick={() => options.setModal(null)}
              disabled={options.creating}
              aria-label="Закрыть"
            >
              <X />
            </IconButton>
          </div>
          <form
            class="stack"
            onSubmit={(event) => {
              event.preventDefault();
              if (selectedParticipantId()) {
                void options.createPersonalChat(Number(selectedParticipantId()));
              }
            }}
          >
            <FormField label="Поиск по имени">
              <div class="participant-picker">
                <input
                  type="search"
                  aria-label="Поиск участника по имени"
                  aria-controls="personal-chat-participant-results"
                  aria-expanded={Boolean(participantSearch().trim())}
                  placeholder="Введите имя"
                  value={participantSearch()}
                  onInput={(event) => {
                    setParticipantSearch(event.currentTarget.value);
                    setSelectedParticipantId("");
                  }}
                  disabled={options.creating}
                />
                {Boolean(participantSearch().trim()) && (
                  <div
                    id="personal-chat-participant-results"
                    class="participant-search-results"
                    role="listbox"
                    aria-label="Найденные участники"
                  >
                    <For each={participants()}>
                      {(user) => (
                        <button
                          type="button"
                          class={{
                            "participant-search-result": true,
                            selected: selectedParticipantId() === String(user.id),
                          }}
                          role="option"
                          aria-selected={selectedParticipantId() === String(user.id)}
                          onClick={() => setSelectedParticipantId(String(user.id))}
                          disabled={options.creating}
                        >
                          <span>{user.full_name}</span>
                          <small>{user.role === "teacher" ? "Учитель" : "Ученик"}</small>
                        </button>
                      )}
                    </For>
                    {participants().length === 0 && (
                      <div class="participant-search-empty" role="status">Ничего не найдено</div>
                    )}
                  </div>
                )}
              </div>
            </FormField>
            <FormField label="Участник">
              <div
                class={{
                  "participant-selection": true,
                  "has-selection": Boolean(selectedParticipant()),
                }}
                aria-live="polite"
              >
                {selectedParticipant()?.full_name || "Выберите участника"}
              </div>
            </FormField>
            <div class="modal-actions">
              <Button variant="ghost" disabled={options.creating} onClick={() => options.setModal(null)}>
                Отмена
              </Button>
              <Button type="submit" variant="primary" disabled={options.creating || !selectedParticipantId()}>
                {options.creating ? "Открываем…" : "Создать диалог"}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {options.deletePersonalChatCandidate && (
        <ConfirmDialog
          eyebrow="ЛИЧНЫЕ ДИАЛОГИ"
          title="Удалить личный диалог навсегда?"
          titleId="delete-personal-chat-title"
          describedBy="delete-personal-chat-description"
          busy={options.deletingPersonalChat}
          icon={<Trash2 />}
          confirmLabel="Удалить диалог"
          busyLabel="Удаляем…"
          onClose={() => options.setDeletePersonalChatCandidate(null)}
          onConfirm={options.confirmDeletePersonalChat}
          preview={
            <div class="message-delete-preview">
              {options.deletePersonalChatCandidate.participant?.full_name ||
                options.deletePersonalChatCandidate.title}
            </div>
          }
        >
          Диалог исчезнет у администратора и участника. Вся переписка и вложения
          будут безвозвратно удалены из базы данных и хранилища UknowSchool.
          Восстановить их через приложение нельзя.
        </ConfirmDialog>
      )}

      {options.deleteMessageCandidate && (
        <ConfirmDialog
          eyebrow="Сообщение"
          title="Удалить у всех?"
          titleId="delete-message-title"
          busy={options.deletingMessage}
          icon={<Trash2 />}
          confirmLabel="Удалить у всех"
          busyLabel="Удаляем…"
          onClose={() => options.setDeleteMessageCandidate(null)}
          onConfirm={options.confirmDeleteMessage}
          preview={
            <div class="message-delete-preview">
              {options.deleteMessageCandidate.text ||
                options.deleteMessageCandidate.metadata?.media?.file_name ||
                "Вложение"}
            </div>
          }
        >
          {options.selectedChat?.type === "personal"
            ? "Сообщение исчезнет из личного диалога UknowSchool."
            : "Сообщение исчезнет из UknowSchool. Копии в мессенджерах тоже попробуем удалить."}
        </ConfirmDialog>
      )}
    </>
  );
}
