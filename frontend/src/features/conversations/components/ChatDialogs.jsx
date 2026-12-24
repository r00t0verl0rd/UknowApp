import { For, createSignal } from "solid-js";
import { IconTrash2 as Trash2, IconX as X } from "../../../shared/components/Icons.jsx";
import Modal from "../../../shared/components/Modal.jsx";
import ConfirmDialog from "../../../shared/components/ConfirmDialog.jsx";
import Button from "../../../shared/components/Button.jsx";
import IconButton from "../../../shared/components/IconButton.jsx";
import FormField from "../../../shared/components/FormField.jsx";
export default function ChatDialogs(options) {
  const [participantSearch, setParticipantSearch] = createSignal("");
  const participants = () => options.users
    .filter((user) => user.role === "teacher" || user.role === "student")
    .filter((user) => user.full_name.toLocaleLowerCase("ru").includes(participantSearch().trim().toLocaleLowerCase("ru")))
    .sort((a, b) => a.full_name.localeCompare(b.full_name, "ru", { sensitivity: "base" })
      || Number(a.id) - Number(b.id));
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
              void options.createPersonalChat(Number(event.currentTarget.elements.participant.value));
            }}
          >
            <FormField label="Поиск по имени">
              <input
                type="search"
                aria-label="Поиск участника по имени"
                placeholder="Введите имя"
                value={participantSearch()}
                onInput={(event) => setParticipantSearch(event.currentTarget.value)}
                disabled={options.creating}
              />
            </FormField>
            <FormField label="Участник">
              <select name="participant" required disabled={options.creating}>
                <option value="" disabled selected>
                  Выберите участника
                </option>
                <For each={participants()}>
                  {(user) => <option value={user.id}>{user.full_name}</option>}
                </For>
              </select>
            </FormField>
            <div class="modal-actions">
              <Button variant="ghost" disabled={options.creating} onClick={() => options.setModal(null)}>
                Отмена
              </Button>
              <Button type="submit" variant="primary" disabled={options.creating}>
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
