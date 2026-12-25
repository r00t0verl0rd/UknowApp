import { viewAccountKey, persistentViewValue, savePersistentViewValue } from "../shared/services/viewSession.js";
import IconButton from "../shared/components/IconButton.jsx";
import DisclosurePanel from "../shared/components/DisclosurePanel.jsx";
import "../shared/styles/workspace/boards.scss";
import "../shared/styles/admin.scss";
import { lazy, Loading, Switch, Match, createSignal } from "solid-js";
import {
  IconChevronLeft as ChevronLeft,
  IconGraduationCap as GraduationCap,
  IconSmile as Smile,
} from "../shared/components/Icons.jsx";
const ParticipantSchedule = lazy(() => import("../features/schedule/ParticipantSchedule.jsx"));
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
  const accountKey = viewAccountKey(options.context.profile);
  const sectionState = name => {
    const key = "schedule." + name + ".open";
    const [value, setValue] = createSignal(persistentViewValue(accountKey, key, false) === true);
    return [value, update => setValue(previous => {
      const next = typeof update === "function" ? update(previous) : update;
      savePersistentViewValue(accountKey, key, next);
      return next;
    })];
  };
  const [studentsScheduleOpen, setStudentsScheduleOpen] = sectionState("students");
  const [teachersScheduleOpen, setTeachersScheduleOpen] = sectionState("teachers");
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
              <div class="student-card schedule-section-toggle">
                <span class="person-main">
                  <span class="avatar student-avatar" aria-hidden="true"><Smile /></span>
                  <strong class="schedule-section-title">Ученики</strong>
                </span>
                <IconButton tone="teacher" class="schedule-toggle-icon ui-disclosure-icon"
                  aria-label="Ученики" aria-expanded={studentsScheduleOpen() ? "true" : "false"}
                  onClick={() => setStudentsScheduleOpen((open) => !open)}><ChevronLeft /></IconButton>
              </div>
              <DisclosurePanel open={studentsScheduleOpen()}>
                <ParticipantSchedule
                  open={studentsScheduleOpen()}
                  viewAccountKey={accountKey}
                  viewKey="students"
                  role="student"
                  canGrantLessons
                  canCancelBookings
                  roleLabel="ученика"
                  people={() => options.context.directory.users.filter((user) => user.role === "student")}
                />
              </DisclosurePanel>
            </section>
            <section class="schedule-section participant-panel">
              <div class="teacher-card schedule-section-toggle">
                <span class="person-main">
                  <span class="avatar teacher-avatar" aria-hidden="true"><GraduationCap /></span>
                  <strong class="schedule-section-title">Учителя</strong>
                </span>
                <IconButton tone="student" class="schedule-toggle-icon ui-disclosure-icon"
                  aria-label="Учителя" aria-expanded={teachersScheduleOpen() ? "true" : "false"}
                  onClick={() => setTeachersScheduleOpen((open) => !open)}><ChevronLeft /></IconButton>
              </div>
              <DisclosurePanel open={teachersScheduleOpen()}>
                <ParticipantSchedule
                  open={teachersScheduleOpen()}
                  viewAccountKey={accountKey}
                  viewKey="teachers"
                  canCancelBookings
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
