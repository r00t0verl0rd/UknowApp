import { effectiveTimezone, formatZoned } from "../../shared/services/timezone.js";
import { scheduleCounterRefresh, subscribeScheduleUpdates } from "./scheduleEvents.js";
import { viewAccountKey, persistentViewValue, savePersistentViewValue } from "../../shared/services/viewSession.js";
import Button from "../../shared/components/Button.jsx";
import { request } from "../../shared/services/api.js";
import { For, Show, createSignal, createEffect, createMemo } from "solid-js";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import ScheduleCalendar from "./ScheduleCalendar.jsx";
import ScheduleDialogs, { ScheduleBalancePopover } from "./ScheduleDialogs.jsx";
import ScheduleParticipantPicker from "./ScheduleParticipantPicker.jsx";
import { calendarDayOffset, calendarNavigationBounds, dayStart, readScheduleLink } from "./calendarDates.js";
import { windowDays } from "./createCalendarWindow.js";
import "../../shared/styles/features/schedule.scss";

const CHANGE_NOTICE_MESSAGE = "Перенос занятий доступен за 6 часов до начала.";
const studentCounters = [
  ["remaining", "Доступно уроков"], ["available", "Без записи"],
  ["active", "Активные записи"], ["past", "Проведённые уроки"],
];
const teacherCounters = [["open", "Открытые слоты"], ["queue", "Уроки в очереди"], ["active", "Активные записи"], ["past", "Проведённые уроки"]];
export default function ParticipantSchedule(props) {
  const origin = new Date();
  const link = readScheduleLink(window.location.search);
  const bounds = calendarNavigationBounds(origin);
  const initialOffset = link.instant ? Math.max(bounds.minDayOffset, Math.min(bounds.maxDayOffset,
    calendarDayOffset(link.instant, origin))) : 0;
  const [dayRangeStart, setDayRangeStart] = createSignal(Math.max(bounds.minDayOffset,
    Math.min(bounds.maxDayOffset - windowDays + 1, initialOffset - 14)));
  function consumeLink() {
    const url = new URL(window.location.href);
    url.searchParams.delete("lessonAt");
    url.searchParams.delete("participant");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  }
  const [refreshVersion, setRefreshVersion] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [balanceRefreshing, setBalanceRefreshing] = createSignal(false);
  const [slotForm, setSlotForm] = createSignal(null);
  const [grant, setGrant] = createSignal(null);
  const [confirmation, setConfirmation] = createSignal(null);
  const [restriction, setRestriction] = createSignal(false);
  const [formError, setFormError] = createSignal("");
  const refresh = () => setRefreshVersion((version) => version + 1);
  const [loadError, setLoadError] = createSignal(null);
  const [scheduleNotice, setScheduleNotice] = createSignal("");
  const [now, setNow] = createSignal(new Date());
  const preferenceKey = "schedule." + props.viewKey + ".participant";
  const accountKey = props.viewAccountKey ?? viewAccountKey(props.participant);
  const restored = accountKey == null ? null : persistentViewValue(accountKey, preferenceKey, null);
  const [selection, setSelection] = createSignal({
    id: String(props.participant?.id ?? link.participant ?? restored?.id ?? ""),
    calendarVisible: link.instant ? true : restored?.calendarVisible !== false,
    pendingId: "", snapshot: null,
  });
  const selectedParticipant = createMemo(() => props.participant ?? props.people?.().find(person => String(person.id) === selection().id));
  const selectedParticipantId = createMemo(() => selectedParticipant() ? selection().id : "");
  const pendingParticipantId = createMemo(() => selection().pendingId);
  const requestedParticipantId = createMemo(() => pendingParticipantId() || selectedParticipantId());
  const selectedRole = () => selectedParticipant()?.role ?? props.role;
  const calendarVisible = createMemo(() => Boolean(selectedParticipantId()) && selection().calendarVisible);
  const switchingParticipant = () => Boolean(pendingParticipantId());
  const calendarConfig = {
    get open() { return props.open && Boolean(selectedParticipantId()); },
    get role() { return selectedRole(); },
    get canGrantLessons() { return props.canGrantLessons; },
    get canEditSlots() { return props.canEditSlots; },
    get people() { return props.people; },
    get viewKey() { return props.viewKey; },
  };
  const updateSelection = update => setSelection(previous => {
    const next = update(previous);
    if (next.id !== previous.id || next.calendarVisible !== previous.calendarVisible) {
      savePersistentViewValue(accountKey, preferenceKey, { id: next.id, calendarVisible: next.calendarVisible });
    }
    return next;
  });
  const setCalendarVisible = update => updateSelection(previous => ({
    ...previous, calendarVisible: update(previous.calendarVisible),
  }));
  const [movingLesson, setMovingLesson] = createSignal(null);
  let subscription;
  const scheduleData = createMemo(() => selection().snapshot?.participantId === selectedParticipantId() ? selection().snapshot.data : null);
  createEffect(() => [props.open, requestedParticipantId(), dayRangeStart(), calendarVisible(), refreshVersion(), effectiveTimezone()], ([open, id, start, visible]) => {
    if (!open || !id) return;
    const controller = new AbortController();
    const params = new URLSearchParams({
      start: dayStart(start, origin).toISOString(),
      end: dayStart(start + windowDays, origin).toISOString(),
    });
    if (!visible) params.set("include_slots", "false");
    if (!props.participant) params.set("participant_id", id);
    request(`/api/schedule?${params}`, { signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) {
        // Commit the participant and their data together; never pair a new
        // name with the previous student's balance or an empty calendar.
        if (requestedParticipantId() !== id) return;
        updateSelection(previous => ({ ...previous, id, pendingId: "", snapshot: { participantId: id, data } }));
        setLoadError(null);
        setBalanceRefreshing(false);
      }
    }).catch((error) => {
      if (!controller.signal.aborted) {
        setLoadError({ participantId: id, message: error.message });
        setBalanceRefreshing(false);
      }
    });
    return () => controller.abort();
  });
  async function save(path, method, body, modal = false) {
    if (busy() || switchingParticipant()) return false;
    setBusy(true);
    setFormError("");
    setScheduleNotice("");
    try {
      await request(`/api/schedule${path}`, { method, body: JSON.stringify(body) });
      if (path.startsWith("/students/")) setBalanceRefreshing(true);
      return true;
    } catch (error) {
      if (error.message === CHANGE_NOTICE_MESSAGE) {
        setConfirmation(null);
        setSlotForm(null);
        setMovingLesson(null);
        setRestriction(true);
      } else (modal ? setFormError : setScheduleNotice)(error.message);
      return false;
    } finally {
      setBusy(false);
      subscription?.invalidate();
    }
  }
  const changeSlot = (block, action, starts_at, modal, target) => save(`/slots/${block.id}`, "PATCH", {
    revision: block.revision, action, starts_at, target_id: target?.id, target_revision: target?.revision,
  }, modal);
  const canBook = (block) => props.participant && props.role === "student" && block.can_change
    && (movingLesson()
      ? block.status === "open" && block.teacher_id === movingLesson().teacher_id
      : block.status === "booked" || (block.status === "open" && scheduleData()?.counters.available > 0));
  const openSlotForm = (block) => {
    setFormError("");
    if (props.role === "student") setMovingLesson(block);
    else setSlotForm({ block });
  };
  const canCancelAsStaff = (block) => (props.canEditSlots || props.canCancelBookings)
    && block.status === "booked" && (block.can_change || (!props.participant && Date.parse(block.ends_at) > Date.now()));
  const openAction = (block) => {
    if (switchingParticipant()) return;
    const source = movingLesson() ?? block;
    if (props.participant && source.status === "booked" && Date.parse(source.starts_at) - Date.now() < 6 * 3600_000) {
      setMovingLesson(null);
      setRestriction(true);
      return;
    }
    const action = canCancelAsStaff(block) ? "cancel_and_close" : props.canEditSlots ? "close" : block.status === "open" ? "book" : "cancel";
    setFormError("");
    if (movingLesson()) {
      setConfirmation({ block: source, action: "move", start: block.starts_at, target: block });
      setMovingLesson(null);
    } else setConfirmation({ block, action });
  };
  const balanceDisabled = () => busy() || switchingParticipant() || balanceRefreshing() || selectedRole() !== "student" || !scheduleData() || loadError()?.participantId === selectedParticipantId();
  let balanceAnchor;
  const openGrant = () => {
    if (balanceDisabled()) return;
    if (grant()) { setGrant(null); return; }
    const counters = scheduleData().counters;
    setFormError("");
    setGrant({
      studentId: selectedParticipantId(), name: selectedParticipant().full_name,
      id: crypto.randomUUID(), ...counters,
    });
  };
  const chooseParticipant = (participant) => {
    const id = String(participant.id);
    if (busy()) return;
    const deselect = id === requestedParticipantId();
    setGrant(null);
    setConfirmation(null);
    setSlotForm(null);
    setMovingLesson(null);
    setBalanceRefreshing(false);
    setLoadError(null);
    setScheduleNotice("");
    updateSelection(previous => {
      if (deselect) return { ...previous, id: "", pendingId: "", snapshot: null };
      if (id === previous.id) return { ...previous, pendingId: "" };
      if (scheduleData()) return { ...previous, pendingId: id };
      return { ...previous, id, pendingId: "", snapshot: null };
    });
  };
  createEffect(() => props.open && Boolean(selectedParticipantId()), (active) => {
    if (!active) return;
    subscription = subscribeScheduleUpdates(refresh);
    return () => {
      subscription.dispose();
      subscription = undefined;
    };
  });
  createEffect(() => [props.open && calendarVisible(), scheduleData()?.slots], ([visible, slots]) => {
    if (!visible) return;
    let timer;
    function updateClock() {
      clearTimeout(timer);
      if (document.hidden) return;
      const timestamp = Date.now();
      setNow(new Date(timestamp));
      let next = timestamp + (60_000 - timestamp % 60_000);
      for (const slot of slots ?? []) {
        const start = Date.parse(slot.starts_at);
        const end = Date.parse(slot.ends_at);
        if (start > timestamp) next = Math.min(next, start);
        if (slot.status === "booked" && end > timestamp) next = Math.min(next, end);
      }
      timer = setTimeout(updateClock, next - timestamp);
    }
    updateClock();
    document.addEventListener("visibilitychange", updateClock);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", updateClock);
    };
  });
  createEffect(() => [props.open, scheduleData()?.next_counter_change_at, scheduleData()?.server_now], ([open, timestamp, serverNow]) => {
    if (!open) return;
    const timer = scheduleCounterRefresh(timestamp, serverNow, () => subscription?.invalidate());
    return () => clearTimeout(timer);
  });
  return (
    <div class="schedule-calendar-panel">

      {!props.participant && <ScheduleParticipantPicker config={props} selectedParticipantId={requestedParticipantId}
        chooseParticipant={chooseParticipant} busy={busy} pendingParticipantId={pendingParticipantId} action={
          <div class="schedule-balance-anchor" ref={element => { balanceAnchor = element; }}>
            <Button variant="primary" disabled={balanceDisabled()}
              class={switchingParticipant() && selectedRole() === "student" && scheduleData() ? "is-switching-participant" : undefined}
              aria-busy={String(switchingParticipant())} aria-haspopup="dialog"
              aria-expanded={String(Boolean(grant()))} aria-controls={grant() ? "schedule-balance-popover" : undefined}
              onClick={openGrant}>Занятие +/−</Button>
          </div>
        } balance={
          <Show when={grant()}>
            <ScheduleBalancePopover grant={grant()} anchor={() => balanceAnchor} onClose={() => setGrant(null)}
              busy={busy} save={save} formError={formError} />
          </Show>
        } />}
      <DisclosurePanel open={Boolean(selectedParticipantId())}>
        <div class={`${props.participant ? "participant-panel" : "workspace-panel"} schedule-participant-detail`}>
          <div class="schedule-summary" aria-busy={String(switchingParticipant() || !scheduleData() && !loadError())}>
            {!props.participant && <h2 class="schedule-statistics-title">{selectedParticipant()?.full_name}</h2>}
            <dl class={`schedule-participant-counters schedule-participant-counters--${selectedRole()}`} aria-label="Показатели расписания">
              <For each={selectedRole() === "teacher" ? teacherCounters : studentCounters}>{([key, label]) =>
                <div class="schedule-counter" data-counter={!props.participant ? key : undefined}>
                  <dt>{label}</dt>
                  <dd>
                    {!scheduleData() ? <span class="ui-count-badge schedule-counter-placeholder" aria-label={loadError() ? "Нет данных" : "Загрузка"}>{loadError() ? "—" : ""}</span> : <CountBadge as="b" value={key === "remaining"
                      ? (scheduleData()?.counters.purchased ?? 0) - (scheduleData()?.counters.past ?? 0)
                      : scheduleData()?.counters[key] ?? 0}
                      label={label.toLocaleLowerCase("ru")} />}
                  </dd>
                </div>
              }</For>
            </dl>
          </div>
          {props.participant && props.role === "student" && !movingLesson() && scheduleData()?.counters.available === 0 &&
            <p class="hint">Для новой записи нет свободных занятий. Обратитесь к администратору.</p>}
          {loadError()?.participantId === requestedParticipantId() && <p class="schedule-calendar-notice" role="status">
            {switchingParticipant() ? `Не удалось загрузить расписание: ${props.people?.().find(person => String(person.id) === pendingParticipantId())?.full_name ?? ""}. ` : ""}{loadError().message} <Button variant="ghost" onClick={refresh}>Повторить загрузку</Button>
          </p>}
          {scheduleNotice() && <p class="schedule-calendar-notice" role="status">
            {scheduleNotice()}
          </p>}
        </div>
        {movingLesson() && <div class="schedule-calendar-notice" role="status">
          Выберите свободное время своего учителя для переноса занятия {formatZoned(movingLesson().starts_at, { dateStyle: "short", timeStyle: "short" })}.
          <Button variant="ghost" onClick={() => setMovingLesson(null)}>Отменить перенос</Button>
        </div>}
        <ScheduleCalendar config={calendarConfig} scheduleData={scheduleData} now={now} origin={origin}
          dayRangeStart={dayRangeStart} setDayRangeStart={setDayRangeStart}
          initialDate={link.instant} onInitialDate={consumeLink}
          calendarVisible={calendarVisible} setCalendarVisible={setCalendarVisible}
          selectedParticipantId={selectedParticipantId} busy={() => busy() || switchingParticipant()} save={save} canBook={canBook}
          canCancelAsStaff={canCancelAsStaff} openAction={openAction} setScheduleNotice={setScheduleNotice}
          setFormError={setFormError} setConfirmation={setConfirmation} />
      </DisclosurePanel>
      <ScheduleDialogs personal={Boolean(props.participant)} restriction={restriction} setRestriction={setRestriction} restrictionMessage={CHANGE_NOTICE_MESSAGE} slotForm={slotForm} setSlotForm={setSlotForm}
        confirmation={confirmation} setConfirmation={setConfirmation} formError={formError} setFormError={setFormError}
        busy={busy} save={save} changeSlot={changeSlot} openSlotForm={openSlotForm} />
    </div>
  );
}
