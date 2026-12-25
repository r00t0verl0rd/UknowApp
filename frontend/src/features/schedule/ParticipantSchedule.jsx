import { subscribeScheduleUpdates } from "./scheduleEvents.js";
import Button from "../../shared/components/Button.jsx";
import Modal from "../../shared/components/Modal.jsx";
import ConfirmDialog from "../../shared/components/ConfirmDialog.jsx";
import { request } from "../../shared/services/api.js";
import { For, createSignal, createEffect, createMemo, onCleanup } from "solid-js";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import IconButton from "../../shared/components/IconButton.jsx";
import {
  IconChevronDown as ChevronDown,
  IconRotateCw as RotateCw,
  IconSearch as Search,
} from "../../shared/components/Icons.jsx";
import "../../shared/styles/features/schedule.scss";

const weekDays = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];
const hours = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(2, "0")}:00`);
const calendarHourHeight = 36;
const freeTimeDuration = 50;
const snapToCalendarStep = (minute) => Math.min(24 * 60 - freeTimeDuration, Math.max(0, Math.round(minute / 5) * 5));
const snapToCursorStep = (minute) => Math.min(23 * 60 + 55, Math.max(0, Math.round(minute / 5) * 5));
const formatCalendarTime = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const participantOrder = new Intl.Collator("ru", { sensitivity: "base" });
const dayKey = (day) => day.key;
const entryId = (entry) => entry.id;
const formatDayMonth = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
const formatMonth = new Intl.DateTimeFormat("ru", { month: "short" });
const calendarDateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const studentCounters = [
  ["purchased", "Купленные занятия"], ["active", "Активные записи"],
  ["available", "Без записи"], ["past", "Прошедшие уроки"],
];
const teacherCounters = [["active", "Активные записи"], ["open", "Открытые слоты"], ["queue", "Ученики в очереди"]];
const dayStart = (offset) => {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return date;
};
function slotStart(day, minute) {
  const localTime = `${day}T${formatCalendarTime(minute)}`;
  const date = new Date(localTime);
  if (calendarDateKey(date) !== day || date.getHours() * 60 + date.getMinutes() !== minute) {
    throw new Error("Это местное время недоступно из-за перевода часов.");
  }
  return date.toISOString();
}

export default function ParticipantSchedule(props) {
  const [dayRangeStart, setDayRangeStart] = createSignal(-14);
  const [dayRangeEnd, setDayRangeEnd] = createSignal(21);
  const [visibleDayOffset, setVisibleDayOffset] = createSignal(0);
  const [snapshot, setSnapshot] = createSignal(null);
  const [refreshVersion, setRefreshVersion] = createSignal(0);
  const [busy, setBusy] = createSignal(false);
  const [slotForm, setSlotForm] = createSignal(null);
  const [grant, setGrant] = createSignal(null);
  const [grantAmount, setGrantAmount] = createSignal(0);
  const [confirmation, setConfirmation] = createSignal(null);
  const [formError, setFormError] = createSignal("");
  const refresh = () => setRefreshVersion((version) => version + 1);
  const [activeDrag, setActiveDrag] = createSignal(null);
  const [loadError, setLoadError] = createSignal(null);
  const [scheduleNotice, setScheduleNotice] = createSignal("");
  const [now, setNow] = createSignal(new Date());
  const [cursorPosition, setCursorPosition] = createSignal(null);
  const [calendarVisible, setCalendarVisible] = createSignal(Boolean(props.participant));
  const [participantSearch, setParticipantSearch] = createSignal("");
  const [selectedParticipantId, setSelectedParticipantId] = createSignal(String(props.participant?.id ?? ""));
  const [calendarMounted, setCalendarMounted] = createSignal(Boolean(props.participant));
  const calendarActive = () => props.open && calendarVisible();
  let subscription;
  let calendarScroll;
  let prependingDays = false;
  let appendingDays = false;
  let calendarInitialized = false;
  let ignoreGridClick = false;
  let ignoreGridClickTimer;
  onCleanup(() => window.clearTimeout(ignoreGridClickTimer));
  const participants = createMemo(() => (props.people?.() ?? []).slice().sort((a, b) =>
    participantOrder.compare(a.full_name, b.full_name) || String(a.id).localeCompare(String(b.id))));
  const searchableParticipants = createMemo(() => participants().map((participant) => ({
    participant,
    name: String(participant.full_name || "").toLocaleLowerCase("ru"),
  })));
  const visibleParticipants = createMemo(() => {
    const query = participantSearch().trim().toLocaleLowerCase("ru");
    if (!query) return participants();
    return searchableParticipants().filter(({ name }) => name.includes(query)).map(({ participant }) => participant);
  });
  const rangePage = createMemo(() => Math.floor(visibleDayOffset() / 14));
  const scheduleData = () => snapshot()?.participantId === selectedParticipantId() ? snapshot().data : null;
  createEffect(() => [props.open, selectedParticipantId(), rangePage(), calendarVisible(), refreshVersion()], ([open, id, page, visible]) => {
    if (!open || !id) return;
    const controller = new AbortController();
    const params = new URLSearchParams({
      start: dayStart(page * 14 - 14).toISOString(),
      end: dayStart(page * 14 + 29).toISOString(),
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
  const blocksByDay = createMemo(() => {
    const byDay = new Map();
    for (const slot of scheduleData()?.slots ?? []) {
      const start = new Date(slot.starts_at);
      const block = { ...slot, dayKey: calendarDateKey(start), startMinute: start.getHours() * 60 + start.getMinutes() };
      const target = activeDrag()?.id === slot.id ? activeDrag().target : null;
      if (target) Object.assign(block, target);
      if (!byDay.has(block.dayKey)) byDay.set(block.dayKey, []);
      byDay.get(block.dayKey).push(block);
    }
    return byDay;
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
      (modal ? setFormError : setScheduleNotice)(error.message);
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
  const openSlotForm = (block = null) => {
    setFormError("");
    setSlotForm({ id: crypto.randomUUID(), block });
  };
  const canCancelAsStaff = (block) => (props.canEditSlots || props.canCancelBookings)
    && block.status === "booked" && block.can_change;
  const openAction = (block) => {
    const action = canCancelAsStaff(block) ? "cancel_and_close" : props.canEditSlots ? "close" : block.status === "open" ? "book" : "cancel";
    setFormError("");
    setConfirmation({ block, action });
  };
  const openGrant = (correction) => {
    const studentId = selectedParticipantId();
    const student = participants().find((person) => String(person.id) === studentId);
    if (!student) return;
    setFormError("");
    setGrantAmount(0);
    setGrant({
      studentId, name: student.full_name, id: crypto.randomUUID(), correction,
      ...scheduleData().counters,
    });
  };
  const chooseParticipant = (participant) => {
    if (selectedParticipantId() !== String(participant.id)) setCalendarVisible(false);
    setSelectedParticipantId(String(participant.id));
    setScheduleNotice("");
    setCursorPosition(null);
    setActiveDrag(null);
  };
  createEffect(() => props.open && Boolean(selectedParticipantId()), (active) => {
    if (!active) return;
    setNow(new Date());
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      setNow(new Date());
      if (!busy() && !activeDrag() && !confirmation()) refresh();
    }, 30_000);
    subscription = subscribeScheduleUpdates(() => {
      if (!busy()) refresh();
    });
    return () => {
      window.clearInterval(timer);
      subscription.dispose();
      subscription = undefined;
    };
  });
  createEffect(() => [activeDrag()?.id], ([dragId]) => {
    if (dragId == null) return;
    const root = document.documentElement;
    const body = document.body;
    const scrollY = window.scrollY;
    const touchDrag = activeDrag()?.lockPageScroll;
    const scrollbarWidth = window.innerWidth - root.clientWidth;
    const previousBodyStyles = {
      position: body.style.position,
      top: body.style.top,
      left: body.style.left,
      right: body.style.right,
      width: body.style.width,
      paddingRight: body.style.paddingRight,
    };
    root.classList.add("schedule-pointer-lock");
    body.classList.add("schedule-pointer-lock");
    if (touchDrag) {
      body.style.position = "fixed";
      body.style.top = `-${scrollY}px`;
      body.style.left = "0";
      body.style.right = "0";
      body.style.width = "100%";
    } else if (scrollbarWidth > 0) {
      body.style.paddingRight = `${scrollbarWidth}px`;
    }
    return () => {
      root.classList.remove("schedule-pointer-lock");
      body.classList.remove("schedule-pointer-lock");
      body.style.position = previousBodyStyles.position;
      body.style.top = previousBodyStyles.top;
      body.style.left = previousBodyStyles.left;
      body.style.right = previousBodyStyles.right;
      body.style.width = previousBodyStyles.width;
      body.style.paddingRight = previousBodyStyles.paddingRight;
      if (touchDrag) window.scrollTo(0, scrollY);
    };
  });
  const dayWidth = () => calendarScroll?.querySelector(".schedule-calendar-day-track")?.getBoundingClientRect().width
    || (window.matchMedia("(max-width: 640px)").matches ? 96 : 120);
  const dates = createMemo(() => Array.from({ length: dayRangeEnd() - dayRangeStart() }, (_, index) => {
    const date = dayStart(dayRangeStart() + index);
    const key = calendarDateKey(date);
    return {
      key,
      label: `${weekDays[date.getDay()]} ${date.getDate()}`,
      isWeekend: date.getDay() === 0 || date.getDay() === 6,
    };
  }));
  const visibleRange = () => {
    const start = dayStart(visibleDayOffset());
    const end = dayStart(visibleDayOffset() + 6);
    if (start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth()) {
      return `${start.getDate()} — ${end.getDate()} ${formatMonth.format(end)} ${end.getFullYear()}`;
    }
    if (start.getFullYear() === end.getFullYear()) {
      return `${formatDayMonth.format(start)} — ${formatDayMonth.format(end)} ${end.getFullYear()}`;
    }
    return `${formatDayMonth.format(start)} ${start.getFullYear()} — ${formatDayMonth.format(end)} ${end.getFullYear()}`;
  };
  const goToToday = () => {
    if (!calendarScroll) return;
    calendarScroll.scrollTo({
      left: -dayRangeStart() * dayWidth(),
      top: 7 * calendarHourHeight,
      behavior: "smooth",
    });
    setVisibleDayOffset(0);
  };
  const handleCalendarScroll = () => {
    if (!calendarActive() || !calendarScroll?.clientWidth || prependingDays) return;
    const width = dayWidth();
    setVisibleDayOffset(dayRangeStart() + Math.floor(calendarScroll.scrollLeft / width));
    if (calendarScroll.scrollLeft < width * 4) {
      prependingDays = true;
      setDayRangeStart((offset) => offset - 14);
      requestAnimationFrame(() => {
        if (calendarScroll) calendarScroll.scrollLeft += width * 14;
        prependingDays = false;
      });
    } else if (!appendingDays && calendarScroll.scrollLeft + calendarScroll.clientWidth > calendarScroll.scrollWidth - width * 4) {
      appendingDays = true;
      setDayRangeEnd((offset) => offset + 14);
      requestAnimationFrame(() => { appendingDays = false; });
    }
  };
  const initializeCalendarPosition = () => {
    requestAnimationFrame(() => {
      if (!calendarActive() || !calendarScroll?.clientWidth || calendarInitialized) return;
      calendarInitialized = true;
      calendarScroll.scrollLeft = -dayRangeStart() * dayWidth();
      calendarScroll.scrollTop = 7 * calendarHourHeight;
      handleCalendarScroll();
    });
  };
  createEffect(calendarActive, (isOpen) => {
    if (isOpen) initializeCalendarPosition();
  });
  const addFreeTime = (event, day) => {
    if (ignoreGridClick) {
      ignoreGridClick = false;
      window.clearTimeout(ignoreGridClickTimer);
      return;
    }
    const participantId = selectedParticipantId();
    if (!participantId) {
      setScheduleNotice(`Сначала выберите ${props.roleLabel}.`);
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const startMinute = snapToCalendarStep((event.clientY - bounds.top) / bounds.height * 24 * 60);
    const overlaps = blocksByDay().get(day.key)?.some((block) =>
      startMinute < block.startMinute + freeTimeDuration &&
      startMinute + freeTimeDuration > block.startMinute);
    if (overlaps) {
      setScheduleNotice("Свободные окна не могут накладываться друг на друга.");
      return;
    }
    try {
      void save("/slots", "POST", { id: crypto.randomUUID(), starts_at: slotStart(day.key, startMinute) });
    } catch (error) {
      setScheduleNotice(error.message);
    }
  };
  const calendarPoint = (event) => {
    const track = activeDrag()
      ? document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-calendar-date]")
      : event.currentTarget;
    if (!track || !calendarScroll?.contains(track)) return null;
    const bounds = track.getBoundingClientRect();
    const pixelsToMinutes = 24 * 60 / bounds.height;
    return {
      dayKey: track.dataset.calendarDate,
      minute: (event.clientY - bounds.top) * pixelsToMinutes,
      pixelsToMinutes,
    };
  };
  const moveFreeTime = (event, point) => {
    const drag = activeDrag();
    if (!drag) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (!hasMoved) return;
    if (!drag.hasMoved) setActiveDrag({ ...drag, hasMoved: true });
    if (!point) return;
    const { dayKey, minute, pixelsToMinutes } = point;
    const startMinute = snapToCalendarStep(minute - drag.pointerOffsetY * pixelsToMinutes);
    if (drag.target?.dayKey === dayKey && drag.target?.startMinute === startMinute) return;
    setActiveDrag({ ...drag, hasMoved: true, target: { dayKey, startMinute } });
  };
  const finishFreeTimeDrag = (event) => {
    const drag = activeDrag();
    if (!drag) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (hasMoved) {
      const point = calendarPoint(event);
      if (point) {
        const minute = snapToCalendarStep(point.minute - drag.pointerOffsetY * point.pixelsToMinutes);
        try {
          const start = slotStart(point.dayKey, minute);
          if (start !== new Date(drag.block.starts_at).toISOString()) {
            setFormError("");
            setConfirmation({ block: drag.block, action: "move", start });
          }
        } catch (error) {
          setScheduleNotice(error.message);
        }
      }
    } else openAction(drag.block);
    ignoreGridClick = true;
    window.clearTimeout(ignoreGridClickTimer);
    ignoreGridClickTimer = window.setTimeout(() => { ignoreGridClick = false; }, 100);
    setActiveDrag(null);
  };
  const currentMinute = () => {
    const date = now();
    return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
  };
  return (
    <div class="schedule-calendar-panel">

      {!props.participant && <div class="participant-panel schedule-participant-picker" data-view-anchor={`schedule-participant:${props.viewKey}`}>
        <label class="search">
          <Search aria-hidden="true" />
          <input
            type="search"
            aria-label={`Поиск ${props.roleLabel} по имени`}
            aria-controls={`schedule-participant-list-${props.viewKey}`}
            placeholder="Поиск по имени"
            value={participantSearch()}
            onInput={(event) => setParticipantSearch(event.currentTarget.value)}
          />
        </label>
        <div
          id={`schedule-participant-list-${props.viewKey}`}
          class="schedule-participant-results"
          role="group"
          aria-label={`Список: ${props.roleLabel}`}
        >
          <For each={visibleParticipants()} keyed={entryId}>
            {(participant) => {
              const selected = () => selectedParticipantId() === String(participant().id);
              return (
                <button
                  type="button"
                  class={`schedule-participant-option ${props.role}${selected() ? " is-selected" : ""}`}
                  aria-pressed={selected()}
                  onClick={() => chooseParticipant(participant())}
                >
                  <span class="schedule-participant-name">{participant().full_name}</span>
                  {selected() && <span class="role-tag success" aria-hidden="true">Выбран</span>}
                </button>
              );
            }}
          </For>
          {visibleParticipants().length === 0 && (
            <p class="schedule-participant-empty" role="status">
              {participants().length === 0 ? "Участников пока нет." : "Ничего не найдено."}
            </p>
          )}
        </div>
      </div>}
      <DisclosurePanel open={Boolean(selectedParticipantId())}>
        <div class="participant-panel schedule-participant-detail">
          <dl class="schedule-participant-counters">
            <For each={props.role === "teacher" ? teacherCounters : studentCounters}>{([key, label]) =>
              <div>
                <dt>{label}</dt>
                <dd class="ui-count-badge">
                  {scheduleData()?.counters[key] ?? "—"}
                </dd>
              </div>
            }</For>
          </dl>
          {props.canGrantLessons && props.role === "student" && (
            <div class="modal-actions">
              <Button disabled={busy() || !scheduleData()} onClick={() => openGrant(false)}>Начислить занятия</Button>
              <Button variant="outline" disabled={busy() || !scheduleData()?.counters.available}
                onClick={() => openGrant(true)}>Скорректировать баланс</Button>
            </div>
          )}
          {props.participant && props.role === "student" && scheduleData()?.counters.available === 0 &&
            <p class="hint">Для новой записи нет свободных занятий. Обратитесь к администратору.</p>}
          {props.canEditSlots && <Button onClick={() => openSlotForm()}>Открыть слот</Button>}
          {props.role === "teacher" && Boolean(scheduleData()?.queue.length) && (
            <details>
              <summary>Привязанные ученики</summary>
              <ul>
                <For each={scheduleData()?.queue}>{(student) =>
                  <li>{student.name} · без записи {student.available} · предстоит {student.active} · прошло {student.past}</li>
                }</For>
              </ul>
            </details>
          )}
          {loadError()?.participantId === selectedParticipantId() && <p class="schedule-calendar-notice" role="status">
            {loadError().message} <Button variant="ghost" onClick={refresh}>Повторить загрузку</Button>
          </p>}
          {scheduleNotice() && <p class="schedule-calendar-notice" role="status">
            {scheduleNotice()} <Button variant="ghost" onClick={() => { setScheduleNotice(""); refresh(); }}>Обновить</Button>
          </p>}
        </div>
        <div class="schedule-calendar-frame">
          <div class={`schedule-calendar-navigation${calendarVisible() ? "" : " is-collapsed"}`} role="group" aria-label="Навигация по календарю">
            <IconButton
              class="schedule-calendar-nav-return"
              tone="neutral"
              aria-label="Вернуться к текущей дате"
              onClick={goToToday}
            ><RotateCw /></IconButton>
            <span class="schedule-calendar-range" aria-live="polite">{calendarVisible() ? visibleRange() : "Календарь"}</span>
            <IconButton
              class="schedule-calendar-expand ui-expand-chevron"
              tone="neutral"
              aria-label={calendarVisible() ? "Свернуть календарь" : "Развернуть календарь"}
              aria-expanded={calendarVisible()}
              aria-controls={`schedule-calendar-${props.viewKey}`}
              onClick={() => {
                setCalendarMounted(true);
                setCalendarVisible((visible) => !visible);
              }}
            ><ChevronDown /></IconButton>
          </div>
          <div
            id={`schedule-calendar-${props.viewKey}`}
            class={`schedule-calendar-scroll${calendarVisible() ? "" : " is-collapsed"}`}
            data-view-scroll-key={props.viewKey}
            role="region"
            aria-label="Календарь по датам"
            aria-hidden={!calendarVisible()}
            inert={!calendarVisible()}
            tabindex="0"
            ref={(element) => {
              calendarScroll = element;
            }}
            onScroll={handleCalendarScroll}
          >
            {calendarMounted() && <div class="schedule-calendar" style={{ "--schedule-day-count": dates().length }}>
              <div class="schedule-calendar-corner" />
              <For each={dates()} keyed={dayKey}>{(date) => <div class={`schedule-calendar-day${date().isWeekend ? " is-weekend" : ""}`}>{date().label}</div>}</For>
              <div class="schedule-calendar-time-track">
                <For each={hours}>{(hour) => <div class="schedule-calendar-time">{hour}</div>}</For>
                <div
                  class="schedule-current-time-indicator"
                  style={{ top: `${currentMinute() / 60 * calendarHourHeight}px` }}
                  aria-label={`Текущее время ${formatCalendarTime(Math.floor(currentMinute()))}`}
                ><span>{formatCalendarTime(Math.floor(currentMinute()))}</span></div>
              </div>
              <For each={dates()} keyed={dayKey}>
                {(day) => (
                  <div
                    class={`schedule-calendar-day-track${day().isWeekend ? " is-weekend" : ""}`}
                    data-calendar-date={day().key}
                    aria-label={day().label}
                    onClick={props.canEditSlots ? (event) => addFreeTime(event, day()) : undefined}
                    onPointerMove={(event) => {
                      const point = calendarPoint(event);
                      moveFreeTime(event, point);
                      if (!point) {
                        setCursorPosition(null);
                        return;
                      }
                      const minute = activeDrag()?.target?.startMinute ?? snapToCursorStep(point.minute);
                      setCursorPosition((current) => current?.dayKey === point.dayKey && current.minute === minute
                        ? current : { dayKey: point.dayKey, minute });
                    }}
                    onPointerLeave={() => {
                      if (!activeDrag()) setCursorPosition(null);
                    }}
                    onPointerUp={finishFreeTimeDrag}
                    onPointerCancel={() => setActiveDrag(null)}
                  >
                    {cursorPosition()?.dayKey === day().key && (
                      <div
                        class="schedule-cursor-time-indicator"
                        style={{ top: `${cursorPosition().minute / 60 * calendarHourHeight}px` }}
                        aria-hidden="true"
                      ><span>{formatCalendarTime(cursorPosition().minute)}</span></div>
                    )}
                    <For each={blocksByDay().get(day().key)} keyed={entryId}>
                      {(block) => {
                        const slotLabel = () => block().status === "open" ? "Свободное" : block().student_name ||
                          (block().status === "past" ? "Прошло" : "Вы записаны");
                        const canEdit = () => props.canEditSlots && block().status === "open" && block().can_change;
                        const timeLabel = createMemo(() => `${formatCalendarTime(block().startMinute)} — ${formatCalendarTime(block().startMinute + freeTimeDuration)}`);
                        return (
                          <button
                            class={[
                              "schedule-free-time-block",
                              { "is-dragging": activeDrag()?.id === block().id, "is-editable": canEdit(),
                                "is-booked": block().status === "booked", "is-past": block().status === "past" },
                            ]}
                            data-view-anchor={`schedule-free-time:${block().dayKey}:${block().startMinute}`}
                            type="button"
                            aria-label={`${slotLabel()}, ${day().label}, ${timeLabel()}`}
                            aria-disabled={busy() || !(canEdit() || canBook(block()) || canCancelAsStaff(block()))}
                            style={{
                              top: `${block().startMinute / 60 * calendarHourHeight}px`,
                              height: `${freeTimeDuration / 60 * calendarHourHeight}px`,
                            }}
                            onPointerDown={(event) => {
                              if (!canEdit() || busy()) return;
                              event.preventDefault();
                              event.stopPropagation();
                              const lockPageScroll = event.pointerType === "touch" || window.matchMedia("(max-width: 640px)").matches;
                              setActiveDrag({
                                id: block().id,
                                block: block(),
                                pointerOffsetY: lockPageScroll ? 0 : event.clientY - event.currentTarget.getBoundingClientRect().top,
                                originX: event.clientX,
                                originY: event.clientY,
                                hasMoved: false,
                                lockPageScroll,
                              });
                              event.currentTarget.parentElement.setPointerCapture(event.pointerId);
                            }}
                            onClick={(event) => {
                              event.stopPropagation();
                              if (!busy() && (canBook(block()) || canCancelAsStaff(block()) || (canEdit() && event.detail === 0))) openAction(block());
                            }}
                          >
                            <span>{slotLabel()}</span>
                            <span class="schedule-free-time-short">{block().status === "open" ? "Своб." : slotLabel()}</span>
                            <small>{timeLabel()}</small>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                )}
              </For>
            </div>}
          </div>
        </div>
      </DisclosurePanel>
      {slotForm() && <Modal onClose={() => setSlotForm(null)} closeOnBackdrop={!busy()}>
        <div class="modal-head"><h2>{slotForm().block ? "Перенести слот" : "Открыть слот"}</h2></div>
        <form onSubmit={async (event) => {
          event.preventDefault();
          const [day, localTime] = String(new FormData(event.currentTarget).get("start")).split("T");
          const [hours, minutes] = localTime.split(":").map(Number);
          if (hours * 60 + minutes + freeTimeDuration > 1440) {
            setFormError("Слот должен завершиться до конца выбранного дня.");
            return;
          }
          try {
            const start = slotStart(day, hours * 60 + minutes);
            const { id, block } = slotForm();
            const saved = block ? await changeSlot(block, "move", start, true)
              : await save("/slots", "POST", { id, starts_at: start }, true);
            if (saved) setSlotForm(null);
          } catch (error) {
            setFormError(error.message);
          }
        }}>
          <label>Дата и местное время <input type="datetime-local" name="start" step="300" required
            value={slotForm().block ? `${slotForm().block.dayKey}T${formatCalendarTime(slotForm().block.startMinute)}` : ""} /></label>
          {formError() && <p role="alert">{formError()}</p>}
          <div class="modal-actions">
            <Button variant="ghost" type="button" disabled={busy()} onClick={() => setSlotForm(null)}>Отмена</Button>
            <Button type="submit" disabled={busy()}>Сохранить</Button>
          </div>
        </form>
      </Modal>}
      {grant() && <Modal onClose={() => setGrant(null)} closeOnBackdrop={!busy()}>
        <div class="modal-head"><h2>{grant().correction ? "Скорректировать баланс" : "Начислить занятия"}</h2></div>
        <form onSubmit={async (event) => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const quantity = Number(fields.get("quantity"));
          const { studentId, id, purchased, correction } = grant();
          const body = { id, quantity: correction ? -quantity : quantity, expected_purchased: purchased };
          if (correction) {
            body.reason = String(fields.get("reason")).trim();
            if (!body.reason) { setFormError("Укажите причину коррекции."); return; }
          }
          if (await save(`/students/${studentId}/${correction ? "corrections" : "grants"}`, "POST", body, true)) setGrant(null);
        }}>
          <p><strong>{grant().name}</strong></p>
          <label>Количество занятий <input type="number" name="quantity" min="1" max={grant().correction ? Math.min(grant().available, 1000) : 1000} step="1"
            inputmode="numeric" required disabled={busy()}
            onInput={(event) => setGrantAmount(event.currentTarget.validity.valid ? event.currentTarget.valueAsNumber : 0)} /></label>
          {grant().correction && <label>Причина коррекции <textarea name="reason" maxlength="500" required disabled={busy()} /></label>}
          <p class="hint" aria-live="polite">Всего куплено {grant().purchased} → {grant().purchased + (grant().correction ? -grantAmount() : grantAmount())}.</p>
          {formError() && <p role="alert">{formError()}</p>}
          <div class="modal-actions">
            <Button variant="ghost" type="button" disabled={busy()} onClick={() => setGrant(null)}>Отмена</Button>
            <Button type="submit" disabled={busy() || !grantAmount()}>{grant().correction ? "Подтвердить списание" : "Подтвердить начисление"}</Button>
          </div>
        </form>
      </Modal>}
      {confirmation() && <ConfirmDialog
        title={{ move: "Перенести слот?", close: "Закрыть свободный слот?", book: "Записаться на занятие?", cancel: "Отменить запись?", cancel_and_close: "Отменить запись и закрыть слот?" }[confirmation().action]}
        confirmLabel={{ move: "Перенести", close: "Закрыть слот", book: "Записаться", cancel: "Отменить запись", cancel_and_close: "Отменить и закрыть слот" }[confirmation().action]}
        cancelLabel="Назад"
        tone={["book", "move"].includes(confirmation().action) ? "primary" : "danger"}
        busy={busy()}
        preview={confirmation().action === "close" && <Button disabled={busy()} onClick={() => {
          const block = confirmation().block;
          setConfirmation(null);
          openSlotForm(block);
        }}>Перенести слот</Button>}
        onClose={() => setConfirmation(null)}
        onConfirm={async () => {
          const { block, action, start } = confirmation();
          if (await changeSlot(block, action, start, true)) setConfirmation(null);
        }}
      >
        {new Date(confirmation().block.starts_at).toLocaleString("ru-RU")}
        {confirmation().action === "move" && ` → ${new Date(confirmation().start).toLocaleString("ru-RU")}`}
        {confirmation().action === "book" && " · Будет использовано 1 занятие."}
        {["cancel", "cancel_and_close"].includes(confirmation().action) && " · На баланс вернётся 1 занятие."}
        {formError() && <span role="alert"> · {formError()}</span>}
      </ConfirmDialog>}
    </div>
  );
}
