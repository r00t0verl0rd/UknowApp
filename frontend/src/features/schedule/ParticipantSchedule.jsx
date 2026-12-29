import { equalJson } from "../../shared/services/snapshotRows.js";
import { effectiveTimezone } from "../../shared/services/timezone.js";
import { scheduleCounterRefresh, subscribeScheduleUpdates } from "./scheduleEvents.js";
import { viewAccountKey, persistentViewValue, savePersistentViewValue } from "../../shared/services/viewSession.js";
import Button from "../../shared/components/Button.jsx";
import { request } from "../../shared/services/api.js";
import { For, Show, createSignal, createEffect, createMemo, onCleanup } from "solid-js";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import ScheduleCalendar from "./ScheduleCalendar.jsx";
import ScheduleDialogs, { ScheduleBalancePopover } from "./ScheduleDialogs.jsx";
import ScheduleParticipantPicker from "./ScheduleParticipantPicker.jsx";
import { calendarDayOffset, calendarNavigationBounds, dayStart, readScheduleLink } from "./calendarDates.js";
import { windowDays } from "./createCalendarWindow.js";
import { DEFAULT_CHANGE_NOTICE_HOURS, isWithinChangeNotice } from "./changeNotice.js";
import "../../shared/styles/features/schedule.scss";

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
  const [grant, setGrant] = createSignal(null);
  const [confirmation, setConfirmation] = createSignal(null);
  const [restriction, setRestriction] = createSignal(false);
  const [formError, setFormError] = createSignal("");
  const refresh = () => setRefreshVersion((version) => version + 1);
  const [loadError, setLoadError] = createSignal(null);
  const [scheduleNotice, setScheduleNotice] = createSignal("");
  const [overlapNotice, setOverlapNotice] = createSignal("");
  let overlapTimer;
  const clearOverlap = () => {
    window.clearTimeout(overlapTimer);
    setOverlapNotice("");
  };
  const showOverlap = message => {
    clearOverlap();
    setOverlapNotice(message);
    overlapTimer = window.setTimeout(clearOverlap, 5000);
  };
  onCleanup(() => window.clearTimeout(overlapTimer));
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
    get canFilterStudents() { return selectedRole() === "teacher" && Boolean(props.participant ? props.role === "teacher" : props.canManageSlots); },
    get canGrantLessons() { return props.canGrantLessons; },
    get canEditSlots() { return teacherSlotsEditable(); },
    get canManageSlots() { return props.canManageSlots; },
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
        const previousSlots = scheduleData()?.slots;
        if (selectedParticipantId() === id && equalJson(previousSlots, data.slots)) {
          data = { ...data, slots: previousSlots };
        }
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
    clearOverlap();
    try {
      await request(`/api/schedule${path}`, { method, body: JSON.stringify(body) });
      if (path.startsWith("/students/") || body?.action === "cancel_past") setBalanceRefreshing(true);
      return true;
    } catch (error) {
      if (error.status === 409 && error.code === "change_notice") {
        setConfirmation(null);
        setRestriction(error.message);
      } else if (error.status === 409 && error.code === "schedule_overlap") {
        setConfirmation(null);
        showOverlap(error.message);
      } else (modal ? setFormError : setScheduleNotice)(error.message);
      return false;
    } finally {
      setBusy(false);
      subscription?.invalidate();
    }
  }
  const noticeHours = () => scheduleData()?.change_notice_hours ?? DEFAULT_CHANGE_NOTICE_HOURS;
  const changeSlot = (block, action, starts_at, modal, target, student_id) => save(`/slots/${block.id}`, "PATCH", {
    revision: block.revision, action, starts_at, target_id: target?.id, target_revision: target?.revision, student_id,
  }, modal);
  // Admins manage slots of the teacher on screen and book the selected student into that teacher's open slots.
  const teacherSlotsEditable = () => Boolean(props.canEditSlots) || (Boolean(props.canManageSlots) && selectedRole() === "teacher");
  const canManageOpen = block => teacherSlotsEditable() && block.status === "open" && block.can_change;
  const canBook = (block) => props.canManageSlots
    ? selectedRole() === "student" && block.status === "open" && block.can_change
    : props.participant && props.role === "student" && block.can_change
      && (block.status === "booked" || (block.status === "open" && scheduleData()?.counters.available > 0));
  const isAdminBooking = block => props.canCancelBookings && block.status === "booked" && block.can_change;
  const canMove = block => canManageOpen(block) || isAdminBooking(block) || (props.canEditSlots
    && block.status === "booked" && block.can_change && !isWithinChangeNotice(block.starts_at, now().getTime(), noticeHours()));
  const canRefundPast = block => props.canCancelBookings && block.status === "past";
  const canCancelAsStaff = block => canRefundPast(block) || isAdminBooking(block) || (props.canEditSlots && block.status === "booked" && block.can_change);
  const openAction = (block) => {
    if (switchingParticipant()) return;
    if (canRefundPast(block)) {
      setFormError("");
      setConfirmation({ block, action: "cancel_past", studentName: block.student_name || selectedParticipant()?.full_name });
      return;
    }
    if (!block.can_change) return;
    if (!isAdminBooking(block) && props.participant && block.status === "booked" && isWithinChangeNotice(block.starts_at, Date.now(), noticeHours())) {
      setRestriction(scheduleData()?.change_notice_message || "Изменить запись сейчас нельзя.");
      return;
    }
    const action = canCancelAsStaff(block) ? "cancel_and_close" : canManageOpen(block) ? "close" : block.status === "open" ? "book" : "cancel";
    setFormError("");
    if (props.canEditSlots && action === "close") {
      const students = scheduleData()?.counter_details?.queue?.filter(item => item.count > 0 && item.id);
      if (students?.length) {
        setConfirmation({ block, action: "choose", students });
        return;
      }
    }
    setConfirmation({ block, action, studentId: props.canManageSlots && action === "book" ? Number(selectedParticipantId()) : undefined });
  };
  const balanceDisabled = () => busy() || switchingParticipant() || balanceRefreshing() || selectedRole() !== "student" || !scheduleData() || loadError()?.participantId === selectedParticipantId();
  const balancePending = () => selectedRole() === "student"
    ? switchingParticipant() || balanceRefreshing() || (!scheduleData() && !loadError())
    : Boolean(selection().id && !selectedParticipant() && props.directoryLoading);
  let counterList;
  const closeCounterPopup = () => {
    counterList?.querySelectorAll(".schedule-counter-popover:popover-open").forEach(panel => panel.hidePopover());
  };
  const toggleCounterPopup = event => {
    const trigger = event.currentTarget;
    const panel = trigger.nextElementSibling;
    if (panel.matches(":popover-open")) { panel.hidePopover(); return; }
    closeCounterPopup();
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(Math.max(rect.width, 220), window.innerWidth - 16);
    panel.style.width = width + "px";
    panel.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + "px";
    panel.style.top = Math.min(rect.bottom + 6, window.innerHeight - 8) + "px";
    panel.showPopover();
    const height = panel.getBoundingClientRect().height;
    if (rect.bottom + 6 + height > window.innerHeight - 8) {
      panel.style.top = Math.max(8, rect.top - height - 6) + "px";
    }
  };
  createEffect(() => props.open, open => {
    if (!open) { closeCounterPopup(); return; }
    window.addEventListener("resize", closeCounterPopup);
    return () => window.removeEventListener("resize", closeCounterPopup);
  });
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
  const [participantJump, setParticipantJump] = createSignal(null);
  const [studentSearch, setStudentSearch] = createSignal("");
  let studentMenu;
  const jumpToParticipant = (id, role) => {
    const person = props.people?.().find(person => String(person.id) === String(id) && person.role === role);
    if (!person || busy() || switchingParticipant()) return;
    studentMenu?.hidePopover?.();
    setParticipantJump({ id: String(person.id) });
    chooseParticipant(person, true);
  };
  const chooseParticipant = (participant, forceOpen = false) => {
    const id = String(participant.id);
    if (busy()) return;
    const deselect = !forceOpen && id === requestedParticipantId();
    studentMenu?.hidePopover?.();
    setGrant(null);
    closeCounterPopup();
    setConfirmation(null);
    setBalanceRefreshing(false);
    setLoadError(null);
    setScheduleNotice("");
    clearOverlap();
    updateSelection(previous => {
      if (deselect) return { ...previous, id: "", pendingId: "", snapshot: null };
      if (id === previous.id) return { ...previous, pendingId: "" };
      if (scheduleData()) return { ...previous, pendingId: id, calendarVisible: forceOpen || previous.calendarVisible };
      return { ...previous, id, pendingId: "", snapshot: null, calendarVisible: forceOpen || previous.calendarVisible };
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
  const calendarSlots = createMemo(() => scheduleData()?.slots);
  createEffect(() => [props.open && calendarVisible(), calendarSlots()], ([visible, slots]) => {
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
        chooseParticipant={chooseParticipant} participantJump={participantJump} busy={busy} pendingParticipantId={pendingParticipantId} balanceOpen={() => Boolean(grant())} action={
          <div class="schedule-balance-anchor" ref={element => { balanceAnchor = element; }}>
            <Button variant="primary" disabled={balanceDisabled()}
              class={balancePending() ? "is-loading" : undefined}
              aria-busy={String(balancePending() || switchingParticipant())} aria-haspopup="dialog"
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
            {!props.participant && <div class="schedule-summary-heading" data-role={selectedRole()}>
              <h2 class="schedule-statistics-title" title={selectedParticipant()?.full_name}>{selectedParticipant()?.full_name}</h2>
              <Show when={selectedRole() === "teacher" && scheduleData()}>
                <div class="schedule-student-menu-anchor">
                  <button type="button" class="schedule-teacher-link" aria-haspopup="dialog"
                    aria-expanded="false" disabled={busy() || switchingParticipant()}
                    onClick={() => { setStudentSearch(""); studentMenu?.togglePopover(); }}>
                    Ученики <CountBadge as="span" value={scheduleData()?.assigned_students?.length ?? 0} label="учеников" /> ▾
                  </button>
                  <div class="schedule-student-menu" popover="auto" role="dialog" aria-label="Ученики преподавателя"
                    ref={element => { studentMenu = element; }}
                    onToggle={event => {
                      const panel = event.currentTarget;
                      const trigger = panel.previousElementSibling;
                      const open = event.newState === "open";
                      trigger?.setAttribute("aria-expanded", String(open));
                      if (open && trigger) {
                        const rect = trigger.getBoundingClientRect();
                        panel.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - panel.offsetWidth - 8)) + "px";
                        panel.style.top = (rect.bottom + 6 + panel.offsetHeight <= window.innerHeight
                          ? rect.bottom + 6 : Math.max(8, rect.top - panel.offsetHeight - 6)) + "px";
                        panel.querySelector("input")?.focus();
                      }
                    }}>
                    <input type="search" aria-label="Поиск ученика преподавателя" placeholder="Поиск ученика"
                      value={studentSearch()} onInput={event => setStudentSearch(event.currentTarget.value)} />
                    <div class="schedule-student-menu-list">
                      <For each={(scheduleData()?.assigned_students ?? []).filter(student =>
                        student.full_name.toLocaleLowerCase("ru").includes(studentSearch().trim().toLocaleLowerCase("ru")))}
                        fallback={<p>Ученики не найдены</p>}>
                        {student => <button type="button" class="schedule-participant-option"
                          disabled={busy() || switchingParticipant() || !props.people?.().some(person => String(person.id) === String(student.id) && person.role === "student")}
                          onClick={() => jumpToParticipant(student.id, "student")}>{student.full_name}</button>}
                      </For>
                    </div>
                  </div>
                </div>
              </Show>
            <Show when={selectedRole() === "student" && scheduleData()}>
              <div class="schedule-assigned-teachers" role="group" aria-label="Преподаватели ученика">
                
                <For each={scheduleData()?.assigned_teachers ?? []} fallback={<span>Не назначен</span>}>
                  {teacher => <button type="button" class="schedule-teacher-link" title={teacher.full_name}
                    disabled={busy() || switchingParticipant() || !props.people?.().some(person => String(person.id) === String(teacher.id) && person.role === "teacher")}
                    onClick={() => jumpToParticipant(teacher.id, "teacher")}>{teacher.full_name}</button>}
                </For>
              </div>
            </Show>
            </div>}
            <dl class={`schedule-participant-counters schedule-participant-counters--${selectedRole()}`} aria-label="Показатели расписания" ref={element => { counterList = element; }}>
              <For each={selectedRole() === "teacher" ? teacherCounters : studentCounters}>{([key, label]) =>
                <div class="schedule-counter ui-lesson-counter" data-counter={key}>
                  <dt>{label}</dt>
                  <dd>
                    {!scheduleData() ? <span class="ui-count-badge schedule-counter-placeholder" aria-label={loadError() ? "Нет данных" : "Загрузка"}>{loadError() ? "—" : ""}</span> : <CountBadge as="b" value={key === "remaining"
                      ? (scheduleData()?.counters.purchased ?? 0) - (scheduleData()?.counters.past ?? 0)
                      : scheduleData()?.counters[key] ?? 0}
                      label={label.toLocaleLowerCase("ru")} />}
                  </dd>
                  <Show when={selectedRole() === "teacher" && (key === "active" || key === "queue")}>
                    <button type="button" class="schedule-counter-trigger" aria-label={label + ": подробности"}
                      aria-expanded="false" aria-haspopup="true" disabled={!scheduleData() || switchingParticipant()}
                      onClick={toggleCounterPopup} />
                      <div class="schedule-counter-popover" popover="auto" role="region" aria-label={label}
                        onToggle={event => event.currentTarget.previousElementSibling?.setAttribute("aria-expanded", String(event.newState === "open"))}>
                        <table><thead><tr><th>Имя</th><th>Количество</th></tr></thead><tbody>
                          <For each={scheduleData()?.counter_details?.[key] ?? []} fallback={<tr><td colspan="2">Нет занятий</td></tr>}>
                            {row => <tr><td>{row.name}</td><td>{row.count}</td></tr>}
                          </For>
                        </tbody></table>
                      </div>
                  </Show>
                </div>
              }</For>
            </dl>
          </div>
          {props.participant && props.role === "student" && scheduleData()?.counters.available === 0 &&
            <p class="hint">Для новой записи нет свободных занятий. Обратитесь к администратору.</p>}
          {loadError()?.participantId === requestedParticipantId() && <p class="schedule-calendar-notice" role="status">
            {switchingParticipant() ? `Не удалось загрузить расписание: ${props.people?.().find(person => String(person.id) === pendingParticipantId())?.full_name ?? ""}. ` : ""}{loadError().message} <Button variant="ghost" onClick={refresh}>Повторить загрузку</Button>
          </p>}
          {scheduleNotice() && <p class="schedule-calendar-notice" role="status">
            {scheduleNotice()}
          </p>}
        </div>
        <ScheduleCalendar config={calendarConfig} scheduleData={scheduleData} now={now} origin={origin}
          dayRangeStart={dayRangeStart} setDayRangeStart={setDayRangeStart}
          initialDate={link.instant} onInitialDate={consumeLink}
          calendarVisible={calendarVisible} setCalendarVisible={setCalendarVisible}
          selectedParticipantId={selectedParticipantId} busy={() => busy() || switchingParticipant()} save={save} canBook={canBook}
          canMove={canMove} canCancelAsStaff={canCancelAsStaff} canDeleteOpen={canManageOpen} openAction={openAction} setScheduleNotice={setScheduleNotice}
          setFormError={setFormError} setConfirmation={setConfirmation} />
      </DisclosurePanel>
      <Show when={props.open && overlapNotice()}>
        <div class="schedule-overlap-pill" role="alert">
          <span aria-hidden="true">⚠</span> {overlapNotice()}
        </div>
      </Show>
      <ScheduleDialogs restriction={restriction} setRestriction={setRestriction}
        confirmation={confirmation} setConfirmation={setConfirmation} formError={formError}
        busy={busy} changeSlot={changeSlot} />
    </div>
  );
}
