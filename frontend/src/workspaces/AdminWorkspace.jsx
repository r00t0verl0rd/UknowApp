import "../shared/styles/workspace/boards.scss";
import "../shared/styles/admin.scss";
import { lazy, Loading, Switch, Match } from "solid-js";
const ChatsView = lazy(() => import("./ChatsView.jsx"));
const UsersModule = lazy(() => import("../features/users/index.js"));
const AdministrationModule = lazy(() => import("../features/administration/index.js"));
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
          <h1>Расписание</h1>
          <div class="schedule-sections">
            <details class="schedule-section">
              <summary class="student-card">
                <span>Ученики</span>
                <span class="schedule-chevron" aria-hidden="true" />
              </summary>
              <div class="schedule-section-content">Расписание учеников пока не добавлено.</div>
            </details>
            <details class="schedule-section">
              <summary class="teacher-card">
                <span>Учителя</span>
                <span class="schedule-chevron" aria-hidden="true" />
              </summary>
              <div class="schedule-section-content">Расписание учителей пока не добавлено.</div>
            </details>
            <details class="schedule-section">
              <summary class="setting-card">
                <span>Настройки</span>
                <span class="schedule-chevron" aria-hidden="true" />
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
