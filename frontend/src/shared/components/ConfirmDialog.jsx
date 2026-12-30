import { children } from "solid-js";
import Modal from "./Modal.jsx";
import Button from "./Button.jsx";
import IconButton from "./IconButton.jsx";
import { IconX as X } from "./Icons.jsx";

// Диалог подтверждения действия: заголовок, пояснение, «Отмена» и кнопка подтверждения.
// Пока выполняется действие (busy), закрытие и обе кнопки заблокированы.
export default function ConfirmDialog(options) {
  const description = children(() => options.children);
  const confirmContent = () =>
    options.busy && options.busyLabel ? (
      options.busyLabel
    ) : (
      <>
        {options.icon}
        {options.confirmLabel}
      </>
    );
  return (
    <Modal
      onClose={options.onClose}
      closeOnBackdrop={!options.busy}
      class={options.hideTitle ? "confirm-delete-modal schedule-compact-confirm" : "confirm-delete-modal"}
      role="alertdialog"
      labelledBy={options.titleId}
      describedBy={options.describedBy}
    >
      <div class="modal-head" style={options.hideTitle ? { "justify-content": "flex-end" } : undefined}>
        <h2 id={options.titleId} style={options.hideTitle ? { position: "absolute", width: "1px", height: "1px", overflow: "hidden", "clip-path": "inset(50%)" } : undefined}>{options.title}</h2>
        {options.dismissible !== false && (
          <IconButton aria-label="Закрыть" disabled={options.busy} onClick={options.onClose}>
            <X />
          </IconButton>
        )}
      </div>
      {description() != null && <div class="hint" id={options.describedBy}>{description()}</div>}
      {options.preview}
      <div class="modal-actions">
        <Button variant="ghost" onClick={options.onCancel ?? options.onClose} disabled={options.busy || options.cancelDisabled}>
          {options.cancelLabel ?? "Отмена"}
        </Button>
        <Button variant={options.tone ?? "danger"} onClick={options.onConfirm} disabled={options.busy || options.confirmDisabled}>
          {confirmContent()}
        </Button>
      </div>
    </Modal>
  );
}
