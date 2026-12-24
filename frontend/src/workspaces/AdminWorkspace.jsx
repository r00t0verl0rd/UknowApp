import "../shared/styles/workspace/boards.scss";
import "../shared/styles/admin.scss";
import { lazy, Loading, Switch, Match, For, createSignal, createEffect } from "solid-js";
import { IconChevronLeft as ChevronLeft, IconChevronRight as ChevronRight } from "../shared/components/Icons.jsx";
const ChatsView = lazy(() => import("./ChatsView.jsx"));
const UsersModule = lazy(() => import("../features/users/index.js"));
const AdministrationModule = lazy(() => import("../features/administration/index.js"));
const weekDays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const hours = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(2, "0")}:00`);
const calendarHourHeight = 54;
const freeTimeDuration = 50;
const snapToCalendarStep = (minute) => Math.min(24 * 60 - freeTimeDuration, Math.max(0, Math.round(minute / 5) * 5));
const snapToCursorStep = (minute) => Math.min(23 * 60 + 55, Math.max(0, Math.round(minute / 5) * 5));
const formatCalendarTime = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
function WeekCalendar() {
  const [weekOffset, setWeekOffset] = createSignal(0);
  const [freeTimeBlocks, setFreeTimeBlocks] = createSignal([]);
  const [activeDrag, setActiveDrag] = createSignal(null);
  const [scheduleNotice, setScheduleNotice] = createSignal("");
  const [now, setNow] = createSignal(new Date());
  const [cursorPosition, setCursorPosition] = createSignal(null);
  let nextFreeTimeId = 1;
  let ignoreGridClick = false;
  let ignoreGridClickTimer;
  createEffect(() => [], () => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  });
  const weekStart = () => {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - (date.getDay() + 6) % 7 + weekOffset() * 7);
    return date;
  };
  const dates = () => weekDays.map((name, index) => {
    const date = new Date(weekStart());
    date.setDate(date.getDate() + index);
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    return {
      key,
      label: `${name} ${date.getDate()}`,
    };
  });
  const weekRange = () => {
    const start = weekStart();
    const end = new Date(start);
    end.setDate(end.getDate() + 6);
    const formatDayMonth = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" });
    const formatMonthYear = new Intl.DateTimeFormat("ru", { month: "short", year: "numeric" });
    if (start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth()) {
      return `${start.getDate()} — ${end.getDate()} ${formatMonthYear.format(end)} г.`;
    }
    if (start.getFullYear() === end.getFullYear()) {
      return `${formatDayMonth.format(start)} — ${formatDayMonth.format(end)} ${end.getFullYear()} г.`;
    }
    return `${formatDayMonth.format(start)} ${start.getFullYear()} — ${formatDayMonth.format(end)} ${end.getFullYear()} г.`;
  };
  const addFreeTime = (event, day) => {
    if (ignoreGridClick) {
      ignoreGridClick = false;
      window.clearTimeout(ignoreGridClickTimer);
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const startMinute = snapToCalendarStep((event.clientY - bounds.top) / bounds.height * 24 * 60);
    const overlaps = freeTimeBlocks().some((block) =>
      block.dayKey === day.key &&
      startMinute < block.startMinute + freeTimeDuration &&
      startMinute + freeTimeDuration > block.startMinute);
    if (overlaps) {
      setScheduleNotice("Свободные окна не могут накладываться друг на друга.");
      return;
    }
    setScheduleNotice("");
    setFreeTimeBlocks((blocks) => [...blocks, {
      id: nextFreeTimeId++,
      dayKey: day.key,
      startMinute,
    }]);
  };
  const updateCursorPosition = (event) => {
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const track = target?.closest("[data-calendar-date]");
    if (!track) {
      setCursorPosition(null);
      return;
    }
    const bounds = track.getBoundingClientRect();
    const minute = snapToCursorStep((event.clientY - bounds.top) / bounds.height * 24 * 60);
    setCursorPosition({ dayKey: track.dataset.calendarDate, minute });
  };
  const moveFreeTime = (event) => {
    const drag = activeDrag();
    if (!drag) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (!hasMoved) return;
    if (!drag.hasMoved) setActiveDrag({ ...drag, hasMoved: true });
    const target = document.elementFromPoint(event.clientX, event.clientY);
    const track = target?.closest("[data-calendar-date]");
    if (!track) return;
    const bounds = track.getBoundingClientRect();
    const startMinute = snapToCalendarStep((event.clientY - bounds.top - drag.pointerOffsetY) / bounds.height * 24 * 60);
    const dayKey = track.dataset.calendarDate;
    const overlaps = freeTimeBlocks().some((block) =>
      block.id !== drag.id &&
      block.dayKey === dayKey &&
      startMinute < block.startMinute + freeTimeDuration &&
      startMinute + freeTimeDuration > block.startMinute);
    if (overlaps) {
      setScheduleNotice("Свободные окна не могут накладываться друг на друга.");
      return;
    }
    setScheduleNotice("");
    setFreeTimeBlocks((blocks) => blocks.map((block) =>
      block.id === drag.id ? { ...block, dayKey, startMinute } : block));
  };
  const finishFreeTimeDrag = (event) => {
    const drag = activeDrag();
    if (!drag) return;
    const hasMoved = drag.hasMoved || Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY) >= 4;
    if (hasMoved) moveFreeTime(event);
    else setFreeTimeBlocks((blocks) => blocks.filter((block) => block.id !== drag.id));
    ignoreGridClick = true;
    window.clearTimeout(ignoreGridClickTimer);
    ignoreGridClickTimer = window.setTimeout(() => { ignoreGridClick = false; }, 100);
    setActiveDrag(null);
  };
  const todayDateKey = () => {
    const date = now();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  };
  const currentMinute = () => {
    const date = now();
    return date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
  };
  return (
    <div class="schedule-calendar-panel">
      <div class="schedule-calendar-navigation" role="group" aria-label="Навигация по неделям">
        <button
          class="schedule-calendar-nav-button"
          type="button"
          aria-label="Предыдущая неделя"
          onClick={() => setWeekOffset((offset) => offset - 1)}
        ><ChevronLeft /></button>
        <span class="schedule-calendar-range" aria-live="polite">{weekRange()}</span>
        <button
          class="schedule-calendar-nav-today"
          type="button"
          disabled={weekOffset() === 0}
          onClick={() => setWeekOffset(0)}
        >Сегодня</button>
        <button
          class="schedule-calendar-nav-button"
          type="button"
          aria-label="Следующая неделя"
          onClick={() => setWeekOffset((offset) => offset + 1)}
        ><ChevronRight /></button>
      </div>
      <div class="schedule-calendar-scroll" role="region" aria-label="Календарь на неделю" tabindex="0">
        <div class="schedule-calendar">
          <div class="schedule-calendar-corner" />
          <For each={dates()}>{(date) => <div class="schedule-calendar-day">{date.label}</div>}</For>
          <div class="schedule-calendar-time-track">
            <For each={hours}>{(hour) => <div class="schedule-calendar-time">{hour}</div>}</For>
          </div>
          <For each={dates()}>
            {(day) => (
              <div
                class="schedule-calendar-day-track"
                data-calendar-date={day.key}
                aria-label={day.label}
                onClick={(event) => addFreeTime(event, day)}
                onPointerMove={(event) => {
                  moveFreeTime(event);
                  updateCursorPosition(event);
                }}
                onPointerLeave={() => {
                  if (!activeDrag()) setCursorPosition(null);
                }}
                onPointerUp={finishFreeTimeDrag}
                onPointerCancel={() => setActiveDrag(null)}
              >
                <For each={hours}>{() => <div class="schedule-calendar-hour-line" />}</For>
                {day.key === todayDateKey() && (
                  <div
                    class="schedule-current-time-indicator"
                    style={{ top: `${currentMinute() / 60 * calendarHourHeight}px` }}
                    aria-label={`Текущее время ${formatCalendarTime(Math.floor(currentMinute()))}`}
                  ><span>{formatCalendarTime(Math.floor(currentMinute()))}</span></div>
                )}
                {cursorPosition()?.dayKey === day.key && (
                  <div
                    class="schedule-cursor-time-indicator"
                    style={{ top: `${cursorPosition().minute / 60 * calendarHourHeight}px` }}
                    aria-hidden="true"
                  ><span>{formatCalendarTime(cursorPosition().minute)}</span></div>
                )}
                <For each={freeTimeBlocks().filter((block) => block.dayKey === day.key)}>
                  {(block) => {
                    const timeLabel = () => `${formatCalendarTime(block.startMinute)} — ${formatCalendarTime(block.startMinute + freeTimeDuration)}`;
                    return (
                      <button
                        class={`schedule-free-time-block${activeDrag()?.id === block.id ? " is-dragging" : ""}`}
                        type="button"
                        aria-label={`Свободное время, ${day.label}, ${timeLabel()}. Нажмите, чтобы удалить, или перетащите для перемещения.`}
                        style={{
                          top: `${block.startMinute / 60 * calendarHourHeight}px`,
                          height: `${freeTimeDuration / 60 * calendarHourHeight}px`,
                        }}
                        onPointerDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          const bounds = event.currentTarget.getBoundingClientRect();
                          setActiveDrag({
                            id: block.id,
                            pointerOffsetY: event.clientY - bounds.top,
                            originX: event.clientX,
                            originY: event.clientY,
                            hasMoved: false,
                          });
                          event.currentTarget.parentElement.setPointerCapture(event.pointerId);
                        }}
                        onClick={(event) => event.stopPropagation()}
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
        </div>
      </div>
      {scheduleNotice() && <p class="schedule-calendar-notice" role="status">{scheduleNotice()}</p>}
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
            <details class="schedule-section">
              <summary class="student-card">
                <span>Ученики</span>
                <span class="schedule-toggle-icon" aria-hidden="true"><ChevronLeft /></span>
              </summary>
              <WeekCalendar />
            </details>
            <details class="schedule-section">
              <summary class="teacher-card">
                <span>Учителя</span>
                <span class="schedule-toggle-icon" aria-hidden="true"><ChevronLeft /></span>
              </summary>
              <WeekCalendar />
            </details>
            <details class="schedule-section">
              <summary class="setting-card">
                <span>Настройки</span>
                <span class="schedule-toggle-icon" aria-hidden="true"><ChevronLeft /></span>
              </summary>
              <div class="schedule-section-content">Настройки расписания пока не добавлены.</div>
            </details>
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
