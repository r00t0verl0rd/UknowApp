import { scheduleCounterRefresh, subscribeScheduleUpdates } from "./scheduleEvents.js";
import { viewAccountKey, persistentViewValue, savePersistentViewValue } from "../../shared/services/viewSession.js";
import Button from "../../shared/components/Button.jsx";
import { request } from "../../shared/services/api.js";
import { For, createSignal, createEffect } from "solid-js";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import ScheduleCalendar from "./ScheduleCalendar.jsx";
import ScheduleDialogs from "./ScheduleDialogs.jsx";
import ScheduleParticipantPicker from "./ScheduleParticipantPicker.jsx";
import { dayStart } from "./calendarDates.js";
import { windowDays } from "./createCalendarWindow.js";
import "../../shared/styles/features/schedule.scss";

const CHANGE_NOTICE_MESSAGE = "Перенос занятий доступен за 6 часов до начала.";
const studentCounters = [
  ["remaining", "Доступно уроков"], ["available", "Без записи"],
  ["active", "Активные записи"], ["past", "Проведённые уроки"],
];
const teacherCounters = [["open", "Открытые слоты"], ["queue", "Уроки в очереди"], ["active", "Активные записи"], ["past", "Проведённые уроки"]];
export default function ParticipantSchedule(props) {
  const origin = dayStart(0);
  const [dayRangeStart, setDayRangeStart] = createSignal(-14);
  const [snapshot, setSnapshot] = createSignal(null);
  const [refreshVersion, setRefreshVersion] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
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
  const [calendarVisible, setCalendarVisibleState] = createSignal(props.participant ? restored?.calendarVisible !== false : restored?.calendarVisible === true && Boolean(restored?.id));
  const [selectedParticipantId, setSelectedParticipantId] = createSignal(String(props.participant?.id ?? restored?.id ?? ""));
  const persistSelection = () => savePersistentViewValue(accountKey, preferenceKey, {
    id: selectedParticipantId(), calendarVisible: calendarVisible(),
  });
  const setCalendarVisible = update => {
    const next = setCalendarVisibleState(update);
    persistSelection();
    return next;
  };
  let subscription;
  const scheduleData = () => snapshot()?.participantId === selectedParticipantId() ? snapshot().data : null;
  createEffect(() => [props.open, selectedParticipantId(), dayRangeStart(), calendarVisible(), refreshVersion()], ([open, id, start, visible]) => {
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
        setSnapshot({ participantId: id, data });
        setLoadError(null);
      }
    }).catch((error) => {
      if (!controller.signal.aborted) setLoadError({ participantId: id, message: error.message });
    });
    return () => controller.abort();
  });
  async function save(path, method, body, modal = false) {
    if (busy()) return false;
    setBusy(true);
    setFormError("");
    setScheduleNotice("");
    try {
      await request(`/api/schedule${path}`, { method, body: JSON.stringify(body) });
      return true;
    } catch (error) {
      if (error.message === CHANGE_NOTICE_MESSAGE) {
        setConfirmation(null);
        setRestriction(true);
      } else (modal ? setFormError : setScheduleNotice)(error.message);
      return false;
    } finally {
      setBusy(false);
      subscription?.invalidate();
    }
  }
  const changeSlot = (block, action, starts_at, modal) => save(`/slots/${block.id}`, "PATCH", {
    revision: block.revision, action, starts_at,
  }, modal);
  const canBook = (block) => props.participant && props.role === "student" && block.can_change
    && (block.status === "booked" || (block.status === "open" && scheduleData()?.counters.available > 0));
  const openSlotForm = (block) => {
    setFormError("");
    setSlotForm({ block });
  };
  const canCancelAsStaff = (block) => (props.canEditSlots || props.canCancelBookings)
    && block.status === "booked" && (block.can_change || (!props.participant && Date.parse(block.ends_at) > Date.now()));
  const openAction = (block) => {
    if (props.participant && block.status === "booked" && Date.parse(block.starts_at) - Date.now() < 6 * 3600_000) {
      setRestriction(true);
      return;
    }
    const action = canCancelAsStaff(block) ? "cancel_and_close" : props.canEditSlots ? "close" : block.status === "open" ? "book" : "cancel";
    setFormError("");
    setConfirmation({ block, action });
  };
  const openGrant = (correction) => {
    const studentId = selectedParticipantId();
    const student = props.people?.().find((person) => String(person.id) === studentId);
    if (!student) return;
    setFormError("");
    setGrant({
      studentId, name: student.full_name, id: crypto.randomUUID(), correction,
      ...scheduleData().counters,
    });
  };
  const chooseParticipant = (participant) => {
    if (selectedParticipantId() !== String(participant.id)) setCalendarVisibleState(false);
    setSelectedParticipantId(String(participant.id));
    persistSelection();
    setScheduleNotice("");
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

      {!props.participant && <ScheduleParticipantPicker config={props} selectedParticipantId={selectedParticipantId}
        chooseParticipant={chooseParticipant} />}
      <DisclosurePanel open={Boolean(selectedParticipantId())}>
        <div class="participant-panel schedule-participant-detail">
          <div class="schedule-summary">
            <dl class={`schedule-participant-counters schedule-participant-counters--${props.role}`} aria-label="Показатели расписания">
              <For each={props.role === "teacher" ? teacherCounters : studentCounters}>{([key, label]) =>
                <div class="schedule-counter">
                  <dt>{label}</dt>
                  <dd>
                    <CountBadge as="b" value={key === "remaining"
                      ? (scheduleData()?.counters.purchased ?? 0) - (scheduleData()?.counters.past ?? 0)
                      : scheduleData()?.counters[key] ?? 0}
                      label={label.toLocaleLowerCase("ru")} />
                  </dd>
                </div>
              }</For>
            </dl>
            {props.canGrantLessons && props.role === "student" && (
              <div class="modal-actions">
                <Button disabled={busy() || !scheduleData()} onClick={() => openGrant(false)}>Начислить занятия</Button>
                <Button variant="outline" disabled={busy() || !scheduleData()?.counters.available}
                  onClick={() => openGrant(true)}>Снять занятия</Button>
              </div>
            )}
          </div>
          {props.participant && props.role === "student" && scheduleData()?.counters.available === 0 &&
            <p class="hint">Для новой записи нет свободных занятий. Обратитесь к администратору.</p>}
          {loadError()?.participantId === selectedParticipantId() && <p class="schedule-calendar-notice" role="status">
            {loadError().message} <Button variant="ghost" onClick={refresh}>Повторить загрузку</Button>
          </p>}
          {scheduleNotice() && <p class="schedule-calendar-notice" role="status">
            {scheduleNotice()}
          </p>}
        </div>
        <ScheduleCalendar config={props} scheduleData={scheduleData} now={now} origin={origin}
          dayRangeStart={dayRangeStart} setDayRangeStart={setDayRangeStart}
          calendarVisible={calendarVisible} setCalendarVisible={setCalendarVisible}
          selectedParticipantId={selectedParticipantId} busy={busy} save={save} canBook={canBook}
          canCancelAsStaff={canCancelAsStaff} openAction={openAction} setScheduleNotice={setScheduleNotice}
          setFormError={setFormError} setConfirmation={setConfirmation} />
      </DisclosurePanel>
      <ScheduleDialogs restriction={restriction} setRestriction={setRestriction} restrictionMessage={CHANGE_NOTICE_MESSAGE} slotForm={slotForm} setSlotForm={setSlotForm} grant={grant} setGrant={setGrant}
        confirmation={confirmation} setConfirmation={setConfirmation} formError={formError} setFormError={setFormError}
        busy={busy} save={save} changeSlot={changeSlot} openSlotForm={openSlotForm} />
    </div>
  );
}
