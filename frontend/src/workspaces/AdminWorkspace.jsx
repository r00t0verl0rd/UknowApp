import DisclosurePanel from "../shared/components/DisclosurePanel.jsx";
import "../shared/styles/workspace/boards.scss";
import "../shared/styles/admin.scss";
import { lazy, Loading, Switch, Match, For, createSignal, createEffect, createMemo, onCleanup } from "solid-js";
import {
  IconChevronDown as ChevronDown,
  IconChevronLeft as ChevronLeft,
  IconGraduationCap as GraduationCap,
  IconRotateCw as RotateCw,
  IconSearch as Search,
  IconSmile as Smile,
} from "../shared/components/Icons.jsx";
import IconButton from "../shared/components/IconButton.jsx";
const ChatsView = lazy(() => import("./ChatsView.jsx"));
const UsersModule = lazy(() => import("../features/users/index.js"));
const AdministrationModule = lazy(() => import("../features/administration/index.js"));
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
const formatMonthYear = new Intl.DateTimeFormat("ru", { month: "short", year: "numeric" });
const calendarDateKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const studentCounters = ["Купленные занятия", "Активные записи", "Без записи", "Прошедшие уроки"];
const teacherCounters = ["Активные записи", "Открытые слоты", "Очередь"];

function ParticipantSchedule(props) {
  const [dayRangeStart, setDayRangeStart] = createSignal(-14);
  const [dayRangeEnd, setDayRangeEnd] = createSignal(21);
  const [visibleDayOffset, setVisibleDayOffset] = createSignal(0);
  const [freeTimeBlocks, setFreeTimeBlocks] = createSignal([]);
  const [activeDrag, setActiveDrag] = createSignal(null);
  const [scheduleNotice, setScheduleNotice] = createSignal("");
  const [now, setNow] = createSignal(new Date());
  const [cursorPosition, setCursorPosition] = createSignal(null);
  const [calendarVisible, setCalendarVisible] = createSignal(false);
  const [participantSearch, setParticipantSearch] = createSignal("");
  const [selectedParticipantId, setSelectedParticipantId] = createSignal("");
  const [calendarMounted, setCalendarMounted] = createSignal(false);
  const calendarActive = () => props.open && calendarVisible();
  let calendarScroll;
  let prependingDays = false;
  let appendingDays = false;
  let calendarInitialized = false;
  let nextFreeTimeId = 1;
  let ignoreGridClick = false;
  let ignoreGridClickTimer;
  onCleanup(() => window.clearTimeout(ignoreGridClickTimer));
  const participants = createMemo(() => props.people().slice().sort((a, b) =>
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
  const blocksByDay = createMemo(() => {
    const byDay = new Map();
    const participantId = selectedParticipantId();
    for (const block of freeTimeBlocks()) {
      if (block.participantId !== participantId) continue;
      if (!byDay.has(block.dayKey)) byDay.set(block.dayKey, []);
      byDay.get(block.dayKey).push(block);
    }
    return byDay;
  });
  const openSlotCount = createMemo(() => {
    if (props.role !== "teacher" || !props.open || !selectedParticipantId()) return 0;
    const date = now();
    const today = calendarDateKey(date);
    const minute = date.getHours() * 60 + date.getMinutes();
    let count = 0;
    for (const [day, blocks] of blocksByDay()) {
      if (day > today) count += blocks.length;
      else if (day === today) count += blocks.filter((block) => block.startMinute >= minute).length;
    }
    return count;
  });
  const chooseParticipant = (participant) => {
    if (selectedParticipantId() !== String(participant.id)) setCalendarVisible(false);
    setSelectedParticipantId(String(participant.id));
    setScheduleNotice("");
    setCursorPosition(null);
    setActiveDrag(null);
  };
  createEffect(() => props.open && Boolean(selectedParticipantId()) && (props.role === "teacher" || calendarVisible()), (active) => {
    if (!active) return;
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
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
  const dateAtOffset = (offset) => {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() + offset);
    return date;
  };
  const dates = createMemo(() => Array.from({ length: dayRangeEnd() - dayRangeStart() }, (_, index) => {
    const date = dateAtOffset(dayRangeStart() + index);
    const key = calendarDateKey(date);
    return {
      key,
      label: `${weekDays[date.getDay()]} ${date.getDate()}`,
      isWeekend: date.getDay() === 0 || date.getDay() === 6,
    };
  }));
  const visibleRange = () => {
    const start = dateAtOffset(visibleDayOffset());
    const end = dateAtOffset(visibleDayOffset() + 6);
    if (start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth()) {
      return `${start.getDate()} — ${end.getDate()} ${formatMonthYear.format(end)}`;
    }
    if (start.getFullYear() === end.getFullYear()) {
      return `${formatDayMonth.format(start)} — ${formatDayMonth.format(end)} ${end.getFullYear()} г.`;
    }
    return `${formatDayMonth.format(start)} ${start.getFullYear()} — ${formatDayMonth.format(end)} ${end.getFullYear()} г.`;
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
    setScheduleNotice("");
    setFreeTimeBlocks((blocks) => [...blocks, {
      id: nextFreeTimeId++,
      participantId,
      dayKey: day.key,
      startMinute,
    }]);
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
    if (drag.participantId !== selectedParticipantId()) return;
    const overlaps = blocksByDay().get(dayKey)?.some((block) =>
      block.id !== drag.id &&
      startMinute < block.startMinute + freeTimeDuration &&
      startMinute + freeTimeDuration > block.startMinute);
    if (overlaps) {
      setScheduleNotice("Свободные окна не могут накладываться друг на друга.");
      return;
    }
    setScheduleNotice("");
    setFreeTimeBlocks((blocks) => {
      const index = blocks.findIndex((block) => block.id === drag.id);
      if (index < 0 || (blocks[index].dayKey === dayKey && blocks[index].startMinute === startMinute)) return blocks;
      const next = blocks.slice();
      next[index] = { ...blocks[index], dayKey, startMinute };
      return next;
    });
  };
  const finishFreeTimeDrag = (event) => {
    const drag = activeDrag();
    if (!drag) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (hasMoved) moveFreeTime(event, calendarPoint(event));
    else setFreeTimeBlocks((blocks) => blocks.filter((block) => block.id !== drag.id));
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
      <div class="participant-panel schedule-participant-picker" data-view-anchor={`schedule-participant:${props.viewKey}`}>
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
      </div>
      <DisclosurePanel open={Boolean(selectedParticipantId())}>
        <div class="participant-panel schedule-participant-detail">
          <dl class="schedule-participant-counters">
            <For each={props.role === "teacher" ? teacherCounters : studentCounters}>{(label) =>
              <div>
                <dt>{label}</dt>
                <dd class="ui-count-badge">
                  {label === "Открытые слоты" ? openSlotCount() : <span aria-label="Нет данных">—</span>}
                </dd>
              </div>
            }</For>
          </dl>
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
                    onClick={(event) => addFreeTime(event, day())}
                    onPointerMove={(event) => {
                      const point = calendarPoint(event);
                      moveFreeTime(event, point);
                      if (!point) {
                        setCursorPosition(null);
                        return;
                      }
                      const minute = snapToCursorStep(point.minute);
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
                        const timeLabel = createMemo(() => `${formatCalendarTime(block().startMinute)} — ${formatCalendarTime(block().startMinute + freeTimeDuration)}`);
                        return (
                          <button
                            class={`schedule-free-time-block${activeDrag()?.id === block().id ? " is-dragging" : ""}`}
                            data-view-anchor={`schedule-free-time:${block().dayKey}:${block().startMinute}`}
                            type="button"
                            aria-label={`Свободное время, ${day().label}, ${timeLabel()}. Нажмите, чтобы удалить, или перетащите для перемещения.`}
                            style={{
                              top: `${block().startMinute / 60 * calendarHourHeight}px`,
                              height: `${freeTimeDuration / 60 * calendarHourHeight}px`,
                            }}
                            onPointerDown={(event) => {
                              event.preventDefault();
                              event.stopPropagation();
                              const lockPageScroll = event.pointerType === "touch" || window.matchMedia("(max-width: 640px)").matches;
                              setActiveDrag({
                                id: block().id,
                                participantId: block().participantId,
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
                              if (event.detail === 0) {
                                setFreeTimeBlocks((blocks) => blocks.filter((item) => item.id !== block().id));
                              }
                            }}
                          >
                            <span>Свободное</span>
                            <span class="schedule-free-time-short">Своб.</span>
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
          {calendarVisible() && scheduleNotice() && <p class="schedule-calendar-notice" role="status">{scheduleNotice()}</p>}
        </div>
      </DisclosurePanel>
    </div>
  );
}
export default function AdminWorkspace(props) {
  return (
    <Loading fallback={null}>
      <AdminPage {...props} />
    </Loading>
  );
}
function AdminPage(options) {
  const [studentsScheduleOpen, setStudentsScheduleOpen] = createSignal(false);
  const [teachersScheduleOpen, setTeachersScheduleOpen] = createSignal(false);
  return (
    <Switch>
      <Match when={options.context.page === "boards"}>
        <section class="boards-placeholder" aria-label="Доски">
          <img src="/logo-main.svg" alt="" />
          <h1>Раздел в разработке.</h1>
          <p>Здесь появится удобное пространство для совместной работы, материалов и визуальных задач.</p>
        </section>
      </Match>
      <Match when={options.context.page === "schedule"}>
        <section class="schedule-page" aria-label="Расписание">
          <div class="schedule-sections">
            <section class="schedule-section participant-panel">
              <button type="button" class="student-card schedule-section-toggle"
                aria-expanded={studentsScheduleOpen()}
                onClick={() => setStudentsScheduleOpen((open) => !open)}>
                <span class="person-main">
                  <span class="avatar student-avatar" aria-hidden="true"><Smile /></span>
                  <strong class="schedule-section-title">Ученики</strong>
                </span>
                <span class="schedule-toggle-icon icon-btn ui-icon-button ui-icon-button--teacher ui-disclosure-icon" aria-expanded={studentsScheduleOpen()} aria-hidden="true"><ChevronLeft /></span>
              </button>
              <DisclosurePanel open={studentsScheduleOpen()}>
                <ParticipantSchedule
                  open={studentsScheduleOpen()}
                  viewKey="students"
                  role="student"
                  roleLabel="ученика"
                  people={() => options.context.directory.users.filter((user) => user.role === "student")}
                />
              </DisclosurePanel>
            </section>
            <section class="schedule-section participant-panel">
              <button type="button" class="teacher-card schedule-section-toggle"
                aria-expanded={teachersScheduleOpen()}
                onClick={() => setTeachersScheduleOpen((open) => !open)}>
                <span class="person-main">
                  <span class="avatar teacher-avatar" aria-hidden="true"><GraduationCap /></span>
                  <strong class="schedule-section-title">Учителя</strong>
                </span>
                <span class="schedule-toggle-icon icon-btn ui-icon-button ui-icon-button--student ui-disclosure-icon" aria-expanded={teachersScheduleOpen()} aria-hidden="true"><ChevronLeft /></span>
              </button>
              <DisclosurePanel open={teachersScheduleOpen()}>
                <ParticipantSchedule
                  open={teachersScheduleOpen()}
                  viewKey="teachers"
                  role="teacher"
                  roleLabel="учителя"
                  people={() => options.context.directory.users.filter((user) => user.role === "teacher")}
                />
              </DisclosurePanel>
            </section>
          </div>
        </section>
      </Match>
      <Match when={["graph", "users"].includes(options.context.page)}>
        <UsersModule
          profile={options.context.profile}
          page={options.context.page}
          directory={options.context.directory}
          request={options.context.request}
          adminDataLoading={options.context.adminDataLoading}
          refresh={options.context.refresh}
          notify={options.context.notify}
          setError={options.context.setError}
          selectedChat={options.context.chatState.selectedChat}
          setSelectedChat={options.context.chatState.setSelectedChat}
          setMessages={options.context.chatState.setMessages}
          modal={options.context.modal}
          setModal={options.context.setModal}
        />
      </Match>
      <Match when={options.context.page === "additional"}>
        <AdministrationModule
          page={options.context.page}
          auth={options.context.auth}
          profile={options.context.profile}
          request={options.context.request}
          refresh={options.context.refresh}
          notify={options.context.notify}
          setError={options.context.setError}
          setSelectedChat={options.context.chatState.setSelectedChat}
          setMessages={options.context.chatState.setMessages}
          restoreFlow={options.context.restoreFlow}
        />
      </Match>
      <Match when={options.context.page === "chats"}>
        <ChatsView context={options.context} users={options.context.directory.users} />
      </Match>
    </Switch>
  );
}
