import "../shared/styles/workspace/boards.scss";
import "../shared/styles/admin.scss";
import { lazy, Loading, Switch, Match, For, createSignal } from "solid-js";
import { IconChevronLeft as ChevronLeft, IconChevronRight as ChevronRight } from "../shared/components/Icons.jsx";
const ChatsView = lazy(() => import("./ChatsView.jsx"));
const UsersModule = lazy(() => import("../features/users/index.js"));
const AdministrationModule = lazy(() => import("../features/administration/index.js"));
const weekDays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
const hours = Array.from({ length: 24 }, (_, index) => `${String(index).padStart(2, "0")}:00`);
function WeekCalendar() {
  const [weekOffset, setWeekOffset] = createSignal(0);
  const weekStart = () => {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - (date.getDay() + 6) % 7 + weekOffset() * 7);
    return date;
  };
  const dates = () => weekDays.map((name, index) => {
    const date = new Date(weekStart());
    date.setDate(date.getDate() + index);
    return `${name} ${new Intl.DateTimeFormat("ru", { day: "numeric", month: "short" }).format(date)}`;
  });
  const weekRange = () => {
    const start = weekStart();
    const end = new Date(start);
    end.setDate(end.getDate() + 6);
    const format = new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", year: "numeric" });
    return `${format.format(start)} — ${format.format(end)}`;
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
          <For each={dates()}>{(date) => <div class="schedule-calendar-day">{date}</div>}</For>
          <For each={hours}>
            {(hour) => <>
              <div class="schedule-calendar-time">{hour}</div>
              <For each={weekDays}>{(day) => <div class="schedule-calendar-slot" aria-label={`${day}, ${hour}`} />}</For>
            </>}
          </For>
        </div>
      </div>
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
