import { wallDate } from "../../shared/services/timezone.js";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { IconCheck, IconClock3, IconRotateCw, IconSearch, IconX } from "../../shared/components/Icons.jsx";
import Button from "../../shared/components/Button.jsx";
import IconButton from "../../shared/components/IconButton.jsx";
import Modal from "../../shared/components/Modal.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import FitText from "../../shared/components/FitText.jsx";
import ConfirmDialog from "../../shared/components/ConfirmDialog.jsx";
import { entryId, freeTimeDuration } from "./calendarDates.js";
import OpenSlotList from "./OpenSlotList.jsx";

const lessonDate = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric",
});
const lessonClock = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", hour: "2-digit", minute: "2-digit" });
const lessonPlural = new Intl.PluralRules("ru");
const lessonForms = { one: "урок", few: "урока", many: "уроков" };
const signedNumber = value => `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value)}`;

function LessonTime(props) {
  const start = Date.parse(props.start);
  const end = props.end ? Date.parse(props.end) : start + freeTimeDuration * 60_000;
  const minutes = Math.round((end - start) / 60_000);
  return (
    <span class="schedule-lesson-time">
      <span class="schedule-lesson-date">{props.label}{lessonDate.format(wallDate(new Date(start)))}</span>
      <span class="schedule-lesson-range">
        <time datetime={props.start}>{lessonClock.format(wallDate(new Date(start)))}</time>
        {" – "}
        <time datetime={new Date(end).toISOString()}>{lessonClock.format(wallDate(new Date(end)))}</time>
      </span>
      <span class="schedule-lesson-duration"><IconClock3 size={16} aria-hidden="true" />{minutes} мин</span>
    </span>
  );
}

export function ScheduleBalancePopover(options) {
  const [quantity, setQuantity] = createSignal(0);
  const minQuantity = () => -Math.min(1000, Math.max(0, options.grant.available));
  const adjust = delta => setQuantity(value => Math.max(minQuantity(), Math.min(1000, value + delta)));
  let panel;
  const close = (restoreFocus = true) => {
    if (options.busy()) return;
    options.onClose();
    if (restoreFocus) options.anchor()?.querySelector("button")?.focus({ preventScroll: true });
  };
  createEffect(() => [], () => {
    panel?.focus({ preventScroll: true });
    const outside = event => {
      if (!options.anchor()?.contains(event.target) && !panel?.contains(event.target)) close(false);
    };
    const escape = event => {
      if (event.key === "Escape" && !options.busy()) {
        event.preventDefault();
        close();
      }
    };
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", escape);
    };
  });
  const minutes = () => quantity() * freeTimeDuration;
  const balanceTitle = () => quantity() > 0 ? "Начислить уроки" : quantity() < 0 ? "Списать уроки" : "Изменить баланс";
  return (
    <div id="schedule-balance-popover" class="schedule-balance-popover" role="dialog"
      aria-labelledby="schedule-balance-title schedule-balance-name" tabindex="-1" ref={element => { panel = element; }}>
      <header class="schedule-balance-heading">
        <h2 id="schedule-balance-title">{balanceTitle()}</h2>
        <p id="schedule-balance-name">{options.grant.name}</p>
      </header>
      <form onSubmit={async event => {
        event.preventDefault();
        const amount = quantity();
        if (options.busy() || amount === 0 || amount < minQuantity() || amount > 1000) return;
        const { studentId, id, purchased } = options.grant;
        const body = { id, quantity: amount, expected_purchased: purchased };
        if (await options.save(`/students/${studentId}/${amount < 0 ? "corrections" : "grants"}`, "POST", body, true)) close();
      }}>
        <div class="schedule-balance-stepper">
          <Button variant="danger" aria-label="Снять 50 минут" disabled={options.busy() || quantity() <= minQuantity()}
            onClick={() => adjust(-1)}>−</Button>
          <output class="schedule-balance-display" aria-label="Изменение времени и количества уроков" aria-live="polite">
            <span class="schedule-balance-counter schedule-balance-minutes">
              <strong>{signedNumber(minutes())}</strong>
              <span>мин</span>
            </span>
            <span class="schedule-balance-counter schedule-balance-lessons">
              <strong>{signedNumber(quantity())}</strong>
              <span>{lessonForms[lessonPlural.select(Math.abs(quantity()))]}</span>
            </span>
          </output>
          <Button variant="success" aria-label="Добавить 50 минут" disabled={options.busy() || quantity() >= 1000}
            onClick={() => adjust(1)}>+</Button>
        </div>
        {options.formError() && <p role="alert">{options.formError()}</p>}
        <div class="schedule-balance-actions">
          <Button variant="ghost" disabled={options.busy()} onClick={() => close()}>Отмена</Button>
          <Button type="submit" variant={quantity() < 0 ? "danger" : quantity() > 0 ? "success" : "outline"}
            disabled={options.busy() || quantity() === 0} aria-busy={String(options.busy())}>
            {options.busy() ? "Применяем…" : "Применить"}
          </Button>
        </div>
      </form>
    </div>
  );
}

const moveDate = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "UTC", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit",
});

const quotaResetDate = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", day: "numeric", month: "long" });

export function MovePills(props) {
  return <span class="schedule-move-pills">
    <span class="schedule-quota-remaining" data-level={!props.quota.limit ? "normal" : props.quota.remaining === 0 ? "empty" : props.quota.remaining / props.quota.limit <= 0.4 ? "low" : "normal"}>{props.quota.limit ? `Доступно переносов и отмен · ${props.quota.remaining} из ${props.quota.limit} (сброс: ${quotaResetDate.format(wallDate(new Date(props.quota.resets_at * 1000)))})` : "Переносы и отмены без лимита"}</span>
  </span>;
}

const normalizeStudentName = value => value.toLocaleLowerCase("ru").replace(/ё/g, "е");

function BookingStudentPicker(props) {
  const [query, setQuery] = createSignal("");
  const names = createMemo(() => props.students.map(student => ({
    student, name: normalizeStudentName(student.name),
  })));
  const matches = createMemo(() => {
    const words = normalizeStudentName(query()).trim().split(/\s+/);
    return names().filter(({ name }) => words.every(word => name.includes(word))).map(({ student }) => student);
  });
  let results;
  return (
    <div class="schedule-booking-picker">
      <label class="search workspace-search ui-toolbar-control">
        <IconSearch aria-hidden="true" />
        <input type="search" aria-label="Поиск ученика по имени" placeholder="Поиск по имени"
          aria-controls="free-slot-students" value={query()} disabled={props.busy} onInput={event => {
            setQuery(event.currentTarget.value);
            props.onSelect(null);
            if (results) results.scrollTop = 0;
          }} />
      </label>
      <div id="free-slot-students" class="schedule-participant-results"
        style={{ "--booking-rows": Math.min(4, props.students.length) }}
        role="group" aria-label="Ученики с доступными уроками"
        ref={element => { results = element; }}>
        <div class="schedule-participant-group" data-role="student">
          <For each={matches()} keyed={entryId}>{student => (
            <button type="button" class={["schedule-participant-option", { "is-selected": props.selectedId === student().id }]}
              aria-pressed={String(props.selectedId === student().id)} disabled={props.busy}
              onClick={() => props.onSelect(student())}>
              <span class="schedule-participant-name"><FitText deferOffscreen text={student().name}>{student().name}</FitText></span>
              <CountBadge value={student().count} label="доступно уроков" title="Доступно уроков" />
            </button>
          )}</For>
          {matches().length === 0 && <p class="schedule-participant-empty" role="status">Ничего не найдено.</p>}
        </div>
      </div>
    </div>
  );
}

function SlotActions(props) {
  const [choice, setChoice] = createSignal(null);
  const booking = () => props.action === "choose";
  const allowed = () => !props.busy && !props.locked;
  const candidates = createMemo(() => {
    if (booking()) return (props.data.counter_details?.queue ?? []).filter(student => student.id && student.count > 0);
    if (props.locked) return [];
    // The full free-slot list also includes dates outside the visible calendar window.
    return (props.data.open_slots ?? props.data.slots).filter(slot => slot.teacher_id === props.block.teacher_id &&
      slot.status === "open" && slot.can_change && Date.parse(slot.starts_at) > Date.now());
  });
  const selected = createMemo(() => {
    const current = choice();
    if (!current) return null;
    return candidates().find(item => item.id === current.id && (booking() ||
      (item.revision === current.revision && item.starts_at === current.starts_at)));
  });
  const selectionLabel = () => booking() ? selected().name : moveDate.format(wallDate(selected().starts_at));
  const select = item => {
    if (!allowed()) return;
    props.clearError();
    setChoice(current => current?.id === item?.id ? null : item);
  };
  const submit = () => {
    const item = selected();
    if (!allowed() || !item) return;
    props.submit(booking()
      ? { block: props.block, action: "book", studentId: item.id }
      : { block: props.block, action: "move", target: item, start: item.starts_at });
  };
  return (
    <Modal class="schedule-slot-dialog" role="dialog" labelledBy="schedule-slot-title"
      closeOnBackdrop={!props.busy} onClose={props.onClose}>
      <div class="modal-head">
        <h2 id="schedule-slot-title">{booking() ? "Свободный слот" : "Мой урок"}</h2>
        <IconButton aria-label="Закрыть" disabled={props.busy} onClick={props.onClose}><IconX /></IconButton>
      </div>
      <LessonTime start={props.block.starts_at} end={props.block.ends_at} />
      <Show when={booking()} fallback={
        <>
          <Show when={props.quota}><MovePills quota={props.quota} /></Show>
          <Show when={props.freeChange}><p class="hint">Первые 5 минут после записи перенос и отмена не расходуют лимит.</p></Show>
          <Show when={!props.locked}>
            <Show when={candidates().length} fallback={<p class="hint">У преподавателя пока нет свободных слотов для переноса.</p>}>
              <h3 class="schedule-move-title">Время для переноса</h3>
              <OpenSlotList slots={candidates()} isSelected={slot => selected()?.id === slot.id}
                canSelect={slot => allowed() && Date.parse(slot.starts_at) > props.now.getTime()} onSelect={select} />
            </Show>
          </Show>
        </>
      }>
        <Show when={candidates().length} fallback={<p class="hint">Нет учеников с доступными уроками для записи.</p>}>
          <BookingStudentPicker students={candidates()} selectedId={selected()?.id} busy={props.busy} onSelect={select} />
        </Show>
      </Show>
      <Show when={props.error}><p role="alert">{props.error}</p></Show>
      <Show when={choice() && !selected() && !props.error && !props.busy}>
        <p role="alert">{booking() ? "Ученик больше недоступен для записи." : "Выбранное время уже недоступно."}</p>
      </Show>
      <div class="modal-actions">
        <Show when={selected()} fallback={
          <Button variant="danger" disabled={!allowed()}
            onClick={() => props.submit({ block: props.block, action: booking() ? "close" : "cancel" })}>
            {booking() ? "Закрыть слот" : "Отменить запись"}
          </Button>
        }>
          <span class="schedule-slot-selection" role="status">
            <IconCheck size={16} aria-hidden="true" />
            <FitText text={selectionLabel()}>{selectionLabel()}</FitText>
          </span>
        </Show>
        <Show when={candidates().length}>
          <Button variant="primary" aria-label={booking() ? "Записать ученика" : "Перенести"}
            disabled={!allowed() || !selected()} aria-busy={String(props.busy && Boolean(selected()))} onClick={submit}>
            {booking() ? "Записать" : "Перенести"}
          </Button>
        </Show>
      </div>
    </Modal>
  );
}

export default function ScheduleDialogs(options) {
  const quota = () => options.scheduleData()?.move_quota;
  const freeChange = () => (options.confirmation()?.block.free_change_until ?? 0) * 1000 > options.now().getTime();
  const locked = () => options.confirmation()?.block.status === "booked" && quota()?.remaining === 0 && !freeChange();
  const choosing = () => ["choose", "cancel"].includes(options.confirmation()?.action);
  const close = () => { if (!options.busy()) options.setConfirmation(null); };
  const moveLabel = block => block.status === "booked" ? "Перенести урок" : "Перенести слот";
  return (
    <>
      <Show when={options.restriction()}>
        <Modal onClose={() => options.setRestriction(false)}>
          <div class="modal-head"><h2>Изменение записи недоступно</h2></div>
          <p>{options.restriction()}</p>
          <div class="modal-actions"><Button onClick={() => options.setRestriction(false)}>Понятно</Button></div>
        </Modal>
      </Show>
      <Show when={choosing()}>
        <SlotActions action={options.confirmation().action} block={options.confirmation().block}
          data={options.scheduleData()} now={options.now()} quota={quota()} locked={locked()} freeChange={freeChange()}
          busy={options.busy()} error={options.formError()} clearError={() => options.setFormError("")}
          submit={options.changeSlot} onClose={close} />
      </Show>
      <Show when={options.confirmation() && !choosing()}>
        <ConfirmDialog
          confirmDisabled={["move", "cancel_and_close"].includes(options.confirmation().action) && locked()}
          titleId="schedule-confirmation-title"
          describedBy="schedule-confirmation-description"
          title={{ move: moveLabel(options.confirmation().block) + "?", book: options.confirmation().studentId ? "Записать ученика на урок?" : "Записаться на урок?", cancel_and_close: "Отменить запись и закрыть слот?", cancel_past: "Отменить прошедший урок?" }[options.confirmation().action]}
          confirmLabel={{ move: "Перенести", book: options.confirmation().studentId ? "Записать" : "Записаться", cancel_and_close: "Отменить", cancel_past: "Отменить урок" }[options.confirmation().action]}
          tone={["book", "move"].includes(options.confirmation().action) ? "primary" : "danger"}
          busy={options.busy()}
          onClose={close}
          onConfirm={() => options.changeSlot(options.confirmation())}
        >
          <Show when={quota() && options.confirmation().block.status === "booked" && options.confirmation().action === "move"}>
            <MovePills quota={quota()} />
            <Show when={freeChange()}><span>Перенос или отмена без расхода лимита в течение 5 минут после записи.</span></Show>
          </Show>
          <Show when={options.confirmation().action === "cancel_past"}>
            <strong class="schedule-refund-name">{options.confirmation().studentName}</strong>
          </Show>
          <Show when={options.confirmation().action === "book" && options.confirmation().studentName}>
            <strong>{options.confirmation().studentName}</strong>
          </Show>
          <Show when={options.confirmation().action === "book" && options.confirmation().block.teacher_name}>
            <strong>{options.confirmation().block.teacher_name}</strong>
          </Show>
          <LessonTime start={options.confirmation().block.starts_at} end={options.confirmation().block.ends_at}
            label={options.confirmation().action === "move" ? "Было · " : ""} />
          <Show when={options.confirmation().action === "cancel_past"}>
            <span class="schedule-refund-summary">
              <IconRotateCw size={18} aria-hidden="true" />
              <span>
                <strong>На баланс ученика вернётся 1 урок</strong>
                Этот урок больше не будет считаться пройденным.
              </span>
            </span>
          </Show>
          {options.confirmation().action === "move" && <LessonTime start={options.confirmation().start} label="Станет · " />}
          {options.formError() && <span role="alert">{options.formError()}</span>}
        </ConfirmDialog>
      </Show>
    </>
  );
}
