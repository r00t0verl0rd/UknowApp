import { activeTimezone, effectiveTimezone, timezoneCity, timezoneOffsetMinutes, wallDate } from "../../shared/services/timezone.js";
import { For, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import IconButton from "../../shared/components/IconButton.jsx";
import { IconChevronDown as ChevronDown, IconRotateCw as RotateCw, IconUsers as Users } from "../../shared/components/Icons.jsx";
import {
  calendarDateKey, calendarDayOffset, calendarMinute, calendarDefaultHour, calendarHourHeight, calendarNavigationBounds, dayKey, dayStart, entryId, formatCalendarTime,
  freeTimeDuration, hours, slotStart,
  snapToCalendarStep, snapToCursorStep, calendarDays,
} from "./calendarDates.js";
import { createCalendarDrag } from "./createCalendarDrag.js";
import { createCalendarWindow, windowDays } from "./createCalendarWindow.js";
import { installCalendarScroll } from "./calendarScroll.js";

function CalendarRangeLabel(props) {
  let element;
  createEffect(() => props.label, () => {
    if (!element) return;
    const text = element.firstElementChild;
    const fit = () => {
      const width = text.offsetWidth;
      const scale = String(width ? Math.min(1, element.clientWidth / width) : 1);
      if (element.style.getPropertyValue("--range-scale") !== scale) element.style.setProperty("--range-scale", scale);
    };
    const observer = new ResizeObserver(fit);
    observer.observe(element);
    observer.observe(text);
    fit();
    return () => observer.disconnect();
  });
  return <span ref={node => { element = node; }} class="schedule-calendar-range" aria-live="polite" title={props.label}>
    <span>{props.label}</span>
  </span>;
}

// Read all natural text sizes before writing any scale. Interleaving these
// operations forces a style recalculation for every lesson during a pinch.
function createSlotObserver() {
  const measured = new WeakMap();
  const cards = new Set();
  const dirty = new Map();
  let frame = 0;
  const fit = () => {
    frame = 0;
    const entries = [...dirty].filter(([target]) => cards.has(target) && target.isConnected);
    dirty.clear();
    // Reset only cards whose dimensions or content changed, in one write
    // phase. Measuring and writing inside ResizeObserver delivery can force
    // another layout in the same frame and interfere with scrolling.
    for (const [target] of entries) {
      if (target.style.getPropertyValue("--slot-fit")) target.style.removeProperty("--slot-fit");
    }
    const changes = [];
    for (const [target, { width, height }] of entries) {
      const name = target.firstElementChild;
      const time = target.lastElementChild;
      const nameBox = name.getBoundingClientRect();
      const timeBox = time.getBoundingClientRect();
      const textWidth = Math.max(name.scrollWidth, time.scrollWidth, nameBox.width, timeBox.width);
      const scale = Math.min(width / textWidth, height / (nameBox.height + timeBox.height));
      if (scale < 1) changes.push([target, scale]);
    }
    for (const [target, scale] of changes) target.style.setProperty("--slot-fit", String(scale));
  };
  const observer = new ResizeObserver(entries => {
    for (const { target, contentRect:{ width, height } } of entries) {
      const previous = measured.get(target);
      if (!width || !height || (previous?.width === width && previous?.height === height)) continue;
      const size = { width, height };
      measured.set(target, size);
      dirty.set(target, size);
    }
    if (dirty.size && !frame) frame = requestAnimationFrame(fit);
  });
  const refit = () => {
    for (const card of cards) {
      const size = measured.get(card);
      if (size) dirty.set(card, size);
    }
    if (dirty.size && !frame) frame = requestAnimationFrame(fit);
  };
  document.fonts?.addEventListener("loadingdone", refit);
  onCleanup(() => {
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    dirty.clear();
    document.fonts?.removeEventListener("loadingdone", refit);
  });
  return card => {
    cards.add(card);
    measured.delete(card);
    observer.observe(card);
    return () => {
      cards.delete(card);
      dirty.delete(card);
      measured.delete(card);
      observer.unobserve(card);
    };
  };
}

function CalendarSlotText(props) {
  let name;
  const label = createMemo(() => props.name);
  const time = createMemo(() => props.time);
  createEffect(() => [label(), time()], () => props.observe(name.parentElement));
  return <><span ref={name} hidden={!label()}>{label()}</span><small>{time()}</small></>;
}

function PastLessonDetails(props) {
  const details = createMemo(() => {
    const start = new Date(props.lesson.starts_at);
    const end = props.lesson.ends_at ? new Date(props.lesson.ends_at) : new Date(+start + freeTimeDuration * 60000);
    return {
      date: wallDate(start).toLocaleDateString("ru-RU", { timeZone: "UTC" }),
      start: formatCalendarTime(Math.floor(calendarMinute(start))),
      end: formatCalendarTime(Math.floor(calendarMinute(end))),
      endISO: end.toISOString(),
      minutes: Math.round((end - start) / 60000),
    };
  });
  return <table>
    <thead><tr><th>Дата</th><th>Время</th><th>Длительность</th></tr></thead>
    <tbody><tr>
      <td>{details().date}</td>
      <td><time datetime={props.lesson.starts_at}>{details().start}</time> – <time datetime={details().endISO}>{details().end}</time></td>
      <td>{details().minutes} мин</td>
    </tr></tbody>
  </table>;
}

export default function ScheduleCalendar(options) {
  const props = options.config;
  const observeSlot = createSlotObserver();
  const { calendarVisible, setCalendarVisible, dayRangeStart } = options;
  const [calendarMounted, setCalendarMounted] = createSignal(calendarVisible());
  createEffect(calendarVisible, visible => { if (visible) setCalendarMounted(true); });
  const [studentFilter, setStudentFilter] = createSignal("");
  const [filterSearch, setFilterSearch] = createSignal("");
  const [filterOpen, setFilterOpen] = createSignal(false);
  let filterPanel;
  let filterAnchor;
  const dismissFilter = event => {
    if (filterPanel?.matches(":popover-open") && !filterAnchor?.contains(event.target)) filterPanel.hidePopover();
  };
  const escapeFilter = event => {
    if (event.key === "Escape" && filterPanel?.matches(":popover-open")) filterPanel.hidePopover();
  };
  document.addEventListener("pointerdown", dismissFilter, true);
  document.addEventListener("keydown", escapeFilter);
  onCleanup(() => {
    document.removeEventListener("pointerdown", dismissFilter, true);
    document.removeEventListener("keydown", escapeFilter);
  });
  const filterStudents = createMemo(() => options.scheduleData()?.assigned_students ?? []);
  const selectFilter = id => { cancelDrag(); setStudentFilter(id); filterPanel?.hidePopover?.(); };
  createEffect(() => options.selectedParticipantId(), () => { setStudentFilter(""); filterPanel?.hidePopover?.(); });
  const [cursorPosition, setCursorPosition] = createSignal(null);
  const [visibleDayOffset, setVisibleDayOffset] = createSignal(0);
  const calendarActive = () => props.open && calendarVisible() && calendarMounted();
  const studentResults = createMemo(() => {
    const query = filterSearch().trim().toLocaleLowerCase("ru");
    return query ? filterStudents().filter(student => student.full_name.toLocaleLowerCase("ru").includes(query)) : filterStudents();
  });
  const navigationBounds = createMemo(() => calendarNavigationBounds(options.origin, options.now()));
  let calendarScroll;
  const lessonPanelId = "schedule-" + props.viewKey + "-past-lesson";
  let lessonPanel;
  let lessonAnchor;
  const [pastLesson, setPastLesson] = createSignal(null);
  const closeLesson = () => {
    if (lessonPanel?.matches(":popover-open")) lessonPanel.hidePopover();
  };
  createEffect(() => pastLesson(), lesson => {
    if (!lesson) return;
    window.addEventListener("resize", closeLesson);
    document.addEventListener("scroll", closeLesson, true);
    return () => {
      window.removeEventListener("resize", closeLesson);
      document.removeEventListener("scroll", closeLesson, true);
    };
  });
  const {
    activeDrag, cancelDrag, startDrag, calendarPoint,
    moveFreeTime, finishFreeTimeDrag, consumeDragClick, resetClickGuard, suppressClick, hasTouchPress,
  } = createCalendarDrag({ ...options, scrollElement: () => calendarScroll, createSlot: (key, minute) => createSlot(key, minute) });
  const { goToToday, handleCalendarScroll, setCalendarScale } = createCalendarWindow({
    calendarActive, dayRangeStart, setDayRangeStart: options.setDayRangeStart, setVisibleDayOffset,
    navigationBounds, scrollElement: () => calendarScroll, activeDrag,
    initialOffset: options.initialDate ? calendarDayOffset(options.initialDate, options.origin) : null,
    initialMinute: options.initialDate ? calendarMinute(options.initialDate) : null,
    onInitialDate: options.onInitialDate,
  });
  createEffect(calendarActive, (active) => {
    if (active && calendarScroll) return installCalendarScroll(calendarScroll, activeDrag, { resetClickGuard, suppressClick, cancelDrag, setCalendarScale, dayRangeStart });
    cancelDrag();
  });
  createEffect(() => [options.selectedParticipantId(), effectiveTimezone()], () => {
    setCursorPosition(null);
    cancelDrag();
  });
  let previousParticipant = options.selectedParticipantId();
  createEffect(() => [options.selectedParticipantId(), calendarActive()], ([id, active]) => {
    if (id !== previousParticipant && id && active) goToToday(false);
    if (active || !id) previousParticipant = id;
  });
  const todayKey = createMemo(() => calendarDateKey(options.now()));
  const currentMinute = createMemo(() => calendarMinute(options.now()));
  const draggedId = createMemo(() => activeDrag()?.id);
  const indicator = createMemo(() => {
    const drag = activeDrag();
    if (drag?.touch) return { dayKey: drag.target.dayKey, minute: drag.target.startMinute, side: drag.tooltipSide };
    return cursorPosition();
  });
  let calendarCache;
  const scheduledDays = createMemo(() => {
    const timestamp = options.now().getTime();
    const slots = options.scheduleData()?.slots;
    const zone = effectiveTimezone();
    // The minute marker moves independently of lesson start/end transitions.
    if (calendarCache && calendarCache.slots === slots && calendarCache.zone === zone &&
        timestamp >= calendarCache.from && timestamp < calendarCache.until) return calendarCache.byDay;
    const byDay = new Map();
    let until = Infinity;
    for (const slot of slots ?? []) {
      const start = new Date(slot.starts_at);
      const canChange = slot.can_change !== false && start.getTime() > timestamp;
      if (slot.status === "open" && start.getTime() <= timestamp) continue;
      const end = slot.ends_at ? Date.parse(slot.ends_at) : start.getTime() + freeTimeDuration * 60_000;
      if (start.getTime() > timestamp) until = Math.min(until, start.getTime());
      if (slot.status === "booked" && end > timestamp) until = Math.min(until, end);
      const status = slot.status === "booked" && end <= timestamp ? "past" : slot.status;
      const block = { ...slot, status, can_change: canChange, dayKey: calendarDateKey(start), startMinute: Math.floor(calendarMinute(start)) };
      if (!byDay.has(block.dayKey)) byDay.set(block.dayKey, []);
      byDay.get(block.dayKey).push(block);
    }
    calendarCache = { slots, zone, from: timestamp, until, byDay };
    return byDay;
  });
  // Reuse every unaffected day while dragging; date conversion stays outside the pointer path.
  const sourceBlock = createMemo(() => {
    const id = draggedId();
    if (id == null) return;
    for (const blocks of scheduledDays().values()) {
      const match = blocks.find(block => block.id === id);
      if (match) return match;
    }
  });
  const blocksByDay = createMemo(() => {
    const days = scheduledDays();
    const target = activeDrag()?.target;
    const source = sourceBlock();
    if (!target || !source || (target.dayKey === source.dayKey && target.startMinute === source.startMinute)) return days;
    const preview = new Map(days);
    preview.set(source.dayKey, days.get(source.dayKey).filter(block => block !== source));
    preview.set(target.dayKey, [...(preview.get(target.dayKey) ?? []), { ...source, ...target }]);
    return preview;
  });
  const emptyDay = [];
  const visibleBlocks = key => {
    const blocks = blocksByDay().get(key);
    const filter = studentFilter();
    if (!blocks || !filter) return blocks ?? emptyDay;
    return blocks.filter(block => String(block.student_id) === filter);
  };
  const dates = createMemo(() => calendarDays(options.origin, dayRangeStart(), windowDays));
  const monthYearFormat = new Intl.DateTimeFormat("ru", { month: "long", year: "numeric", timeZone: "UTC" });
  const visibleRange = createMemo(() => {
    const { minDayOffset, maxDayOffset } = navigationBounds();
    const offset = Math.max(minDayOffset, Math.min(maxDayOffset, visibleDayOffset()));
    const instant = dayStart(offset, options.origin);
    const start = wallDate(instant);
    const utcOffset = timezoneOffsetMinutes(activeTimezone(), instant);
    const absoluteOffset = Math.abs(utcOffset);
    const hours = String(Math.floor(absoluteOffset / 60)).padStart(2, "0");
    const minutes = String(absoluteOffset % 60).padStart(2, "0");
    const zone = `UTC${utcOffset < 0 ? "-" : "+"}${hours}:${minutes}`;
    const monthYear = monthYearFormat.formatToParts(start).filter(part => part.type === "month" || part.type === "year").map(part => part.value).join(" ");
    const title = monthYear.charAt(0).toLocaleUpperCase("ru") + monthYear.slice(1);
    return `${title} · ${timezoneCity(activeTimezone())} (${zone})`;
  });
  const isPast = (dayKey, minute) => {
    return dayKey < todayKey() || (dayKey === todayKey() && minute <= currentMinute());
  };
  const createSlot = (key, startMinute) => {
    const day = { key };
    if (options.busy() || isPast(day.key, startMinute)) return;
    const participantId = options.selectedParticipantId();
    if (!participantId) {
      options.setScheduleNotice(`Сначала выберите ${props.roleLabel}.`);
      return;
    }
    const overlaps = blocksByDay().get(day.key)?.some((block) =>
      startMinute < block.startMinute + freeTimeDuration &&
      startMinute + freeTimeDuration > block.startMinute);
    if (overlaps) {
      options.setScheduleNotice("Свободные окна не могут накладываться друг на друга.");
      return;
    }
    try {
      const teacherId = props.canManageSlots ? { teacher_id: Number(participantId) } : {};
      void options.save("/slots", "POST", { id: crypto.randomUUID(), starts_at: slotStart(day.key, startMinute), ...teacherId });
    } catch (error) {
      options.setScheduleNotice(error.message);
    }
  };
  const addFreeTime = (event, day) => {
    if (consumeDragClick() || event.pointerType === "touch" || event.sourceCapabilities?.firesTouchEvents) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    createSlot(day.key, snapToCalendarStep((event.clientY - bounds.top) / bounds.height * 1440));
  };
  return (
    <div class="schedule-calendar-frame">
      <div class={["schedule-calendar-navigation", { "is-collapsed": !calendarVisible() }]} role="group" aria-label="Навигация по календарю">
        <IconButton
          class="schedule-calendar-nav-return"
          tone="neutral"
          aria-label="Вернуться к текущей дате"
          onClick={goToToday}
        ><RotateCw /></IconButton>
        <CalendarRangeLabel label={calendarVisible() ? visibleRange() : "Календарь"} />
        {props.canFilterStudents && calendarVisible() && <div class="schedule-calendar-filter-anchor" ref={element => { filterAnchor = element; }}>
          <IconButton tone="neutral" class={studentFilter() ? "schedule-calendar-filter is-active" : "schedule-calendar-filter"}
            aria-label={studentFilter() ? "Фильтр: " + (filterStudents().find(student => String(student.id) === studentFilter())?.full_name ?? "Ученик") : "Фильтр по ученикам"}
            aria-haspopup="dialog" aria-expanded={String(filterOpen())}
            onClick={event => {
              setFilterSearch("");
              const rect = event.currentTarget.getBoundingClientRect();
              if (filterPanel?.matches(":popover-open")) { filterPanel.hidePopover(); return; }
              filterPanel?.showPopover();
              if (filterPanel?.matches(":popover-open")) {
                filterPanel.style.left = Math.max(8, Math.min(rect.right - filterPanel.offsetWidth, window.innerWidth - filterPanel.offsetWidth - 8)) + "px";
                filterPanel.style.top = (rect.bottom + 6 + filterPanel.offsetHeight <= window.innerHeight ? rect.bottom + 6 : Math.max(8, rect.top - filterPanel.offsetHeight - 6)) + "px";
                // Do not autofocus search: mobile keyboards should open only on explicit input interaction.
              }
            }}><Users /></IconButton>
          <div class="schedule-student-menu" popover="manual" role="dialog" aria-label="Фильтр по ученикам"
            ref={element => { filterPanel = element; }} onToggle={event => setFilterOpen(event.newState === "open")}>
            <input type="search" placeholder="Поиск ученика" aria-label="Поиск ученика" value={filterSearch()}
              onInput={event => setFilterSearch(event.currentTarget.value)} />
            <div class="schedule-student-menu-list">
              <button type="button" class={studentFilter() ? "schedule-participant-option" : "schedule-participant-option is-selected"}
                aria-pressed={String(!studentFilter())} onClick={() => selectFilter("")}>Все ученики</button>
              <For each={studentResults()} keyed={entryId}
                fallback={<p>Ученики не найдены</p>}>
                {student => <button type="button" class={studentFilter() === String(student().id) ? "schedule-participant-option is-selected" : "schedule-participant-option"}
                  aria-pressed={String(studentFilter() === String(student().id))} onClick={() => selectFilter(String(student().id))}>{student().full_name}</button>}
              </For>
            </div>
          </div>
        </div>}
        <IconButton
          class="schedule-calendar-expand ui-expand-chevron"
          tone="neutral"
          aria-label={calendarVisible() ? "Свернуть календарь" : "Развернуть календарь"}
          aria-expanded={String(calendarVisible())}
          aria-controls={`schedule-calendar-${props.viewKey}`}
          onClick={event => {
            event.currentTarget.dispatchEvent(new Event("uknow:cancel-outer-scroll-restore", { bubbles: true }));
            setCalendarVisible(visible => !visible);
          }}
        ><ChevronDown /></IconButton>
      </div>
      <DisclosurePanel open={calendarVisible()}>
        <div
          id={`schedule-calendar-${props.viewKey}`}
          class="schedule-calendar-scroll"
          data-view-scroll-key={props.viewKey}
          style={{ "--schedule-visible-hour-count": hours.length - calendarDefaultHour, "--schedule-base-hour": `${calendarHourHeight}px` }}
          role="region"
          aria-label="Календарь по датам"
          aria-hidden={String(!calendarVisible())}
          inert={!calendarVisible()}
          tabindex="0"
          ref={(element) => { calendarScroll = element; }}
          onScroll={() => {
            if (cursorPosition() && !activeDrag()) setCursorPosition(null);
            handleCalendarScroll();
          }}
          onPointerDown={event => {
            if (event.isPrimary && !hasTouchPress()) resetClickGuard();
            if (event.pointerType === "touch") setCursorPosition(null);
          }}
        >
          {calendarMounted() && <div class="schedule-calendar" style={{ "--schedule-day-count": dates().length }}>
            <div aria-hidden="true" />
            <For each={dates()} keyed={dayKey}>{(date) => <div class={["schedule-calendar-day", { "is-weekend": date().isWeekend, "is-today": date().key === todayKey() }]}><span>{date().label}</span></div>}</For>
            <div class="schedule-calendar-time-track">
              <For each={hours}>{(hour) => <div class="schedule-calendar-time"><span>{hour}</span></div>}</For>
              <div
                class="schedule-current-time-indicator"
                style={{ top: `${currentMinute() / 1440 * 100}%` }}
                aria-label={`Текущее время ${formatCalendarTime(Math.floor(currentMinute()))}`}
              ><span>{formatCalendarTime(Math.floor(currentMinute()))}</span></div>
            </div>
            <For each={dates()} keyed={dayKey}>
              {(day) => (
                <div
                  class={["schedule-calendar-day-track", { "is-weekend": day().isWeekend, "is-past-day": day().key < todayKey(), "is-today": day().key === todayKey() }]}
                  style={{ "--schedule-past-height": day().key < todayKey() ? "100%" : day().key === todayKey() ? `${currentMinute() / 1440 * 100}%` : "0%" }}
                  data-calendar-date={day().key}
                  aria-label={day().label}
                  onPointerDown={event => {
                    if (props.canEditSlots && !options.busy() && event.pointerType === "touch" && !event.target.closest(".schedule-free-time-block")) startDrag(event);
                  }}
                  onContextMenu={event => { if (hasTouchPress() || event.pointerType === "touch") event.preventDefault(); }}
                  onClick={event => {
                     // Resolve permission at click time: the admin can switch from a student to a teacher.
                     if (props.canEditSlots && event.button === 0 && !event.target.closest(".schedule-free-time-block")) addFreeTime(event, day());
                   }}
                  onPointerMove={(event) => {
                    if (event.pointerType === "touch") return;
                    const point = calendarPoint(event);
                    moveFreeTime(event, point);
                    if (!point || isPast(point.dayKey, point.minute)) {
                      setCursorPosition(null);
                      return;
                    }
                    const minute = activeDrag()?.target?.startMinute ?? snapToCursorStep(point.minute);
                    if (isPast(point.dayKey, minute)) { setCursorPosition(null); return; }
                    setCursorPosition((current) => current?.dayKey === point.dayKey && current.minute === minute
                      ? current : { dayKey: point.dayKey, minute });
                  }}
                  onPointerLeave={() => {
                    if (!activeDrag()) setCursorPosition(null);
                  }}
                  onPointerUp={finishFreeTimeDrag}
                  onPointerCancel={cancelDrag}
                >
                  {indicator()?.dayKey === day().key && !isPast(day().key, indicator().minute) && (
                    <div
                      class={["schedule-cursor-time-indicator", { "is-left": indicator().side === "left" }]}
                      style={{ "--cursor-position": `${indicator().minute / 1440 * 100}%` }}
                      aria-hidden="true"
                    ><span>{formatCalendarTime(indicator().minute)}</span></div>
                  )}
                  <For each={visibleBlocks(day().key)} keyed={entryId}>
                    {(block) => {
                      const slotLabel = () => block().status === "open" ? "Свободное" : block().student_name ||
                        (props.role === "student" && props.canGrantLessons
                          ? props.people?.().find(person => String(person.id) === String(options.selectedParticipantId()))?.full_name || "Ученик"
                          : block().status === "past" ? "" : "Вы записаны");
                      const canEdit = () => options.canMove(block());
                      const canViewPast = () => props.personalStudent && block().status === "past";
                      const actionable = () => !options.busy() && (canEdit() || options.canBook(block()) ||
                        options.canCancelAsStaff(block()) || options.canDeleteOpen(block()) || canViewPast());
                      const isLive = () => {
                        if (block().status !== "booked") return false;
                        const start = Date.parse(block().starts_at);
                        const end = block().ends_at ? Date.parse(block().ends_at) : start + freeTimeDuration * 60_000;
                        const now = options.now().getTime();
                        return start <= now && now < end;
                      };
                      const timeLabel = createMemo(() => {
                        const endMinute = canViewPast() && block().ends_at
                          ? Math.floor(calendarMinute(new Date(block().ends_at))) : block().startMinute + freeTimeDuration;
                        return `${formatCalendarTime(block().startMinute)} — ${formatCalendarTime(endMinute)}`;
                      });
                      return (
                        <button
                          class={[
                            "schedule-free-time-block",
                            { "is-dragging": draggedId() === block().id, "is-editable": canEdit(),
                              "is-touch-dragging": draggedId() === block().id && activeDrag()?.touch,
                              "is-booked": block().status === "booked", "is-past": block().status === "past", "is-live": isLive() },
                          ]}
                          data-view-anchor={`schedule-free-time:${block().dayKey}:${block().startMinute}`}
                          type="button"
                          popovertarget={canViewPast() && !options.busy() ? lessonPanelId : undefined}
                          title={slotLabel()}
                          aria-label={`${slotLabel() || "Урок пройден"}, ${day().label}, ${isLive() ? "идёт урок, " : ""}${timeLabel()}`}
                          aria-disabled={String(!actionable())}
                          style={{
                            top: `${block().startMinute / 1440 * 100}%`,
                            height: `${freeTimeDuration / 1440 * 100}%`,
                          }}
                          onPointerDown={(event) => {
                            if (!canEdit() || options.busy()) return;
                            startDrag(event, block());
                          }}
                          onContextMenu={event => {
                            if (event.pointerType === "touch" || hasTouchPress()) event.preventDefault();
                          }}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (event.detail !== 0 && consumeDragClick()) { event.preventDefault(); return; }
                            if (canViewPast() && !options.busy()) {
                              if (lessonAnchor !== event.currentTarget) {
                                closeLesson();
                                lessonAnchor?.setAttribute("aria-expanded", "false");
                                lessonAnchor = event.currentTarget;
                              }
                              setPastLesson(block());
                              return;
                            }
                            if (!options.busy() && (event.pointerType === "touch" || event.sourceCapabilities?.firesTouchEvents) && options.canDeleteOpen(block())) {
                              options.setFormError("");
                              options.setConfirmation({ block: block(), action: "close" });
                              return;
                            }
                            if (actionable()) options.openAction(block());
                          }}
                        >
                          <CalendarSlotText observe={observeSlot} name={slotLabel()} time={block().status === "past" ? "Урок пройден" : isLive() ? "идёт урок" : timeLabel()} />
                        </button>
                      );
                    }}
                  </For>
                </div>
              )}
            </For>
          </div>}
        </div>
      </DisclosurePanel>
      {props.personalStudent && <div ref={lessonPanel} id={lessonPanelId} class="schedule-counter-popover schedule-lesson-popover"
        popover="auto" role="region" aria-label="Пройденный урок"
        onToggle={event => {
          options.positionPopup(event, lessonAnchor, 320);
          if (event.newState === "closed") setPastLesson(null);
        }}>
        {pastLesson() && <PastLessonDetails lesson={pastLesson()} />}
      </div>}
    </div>
  );
}
