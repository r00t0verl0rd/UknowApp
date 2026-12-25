import "../shared/styles/workspace/boards.scss";
import { lazy, Match, Switch } from "solid-js";
import ChatsView from "./ChatsView.jsx";

const ParticipantSchedule = lazy(() => import("../features/schedule/ParticipantSchedule.jsx"));

export default function StudentWorkspace(options) {
  return (
    <Switch>
      <Match when={options.context.page === "schedule"}>
        <ParticipantSchedule open participant={options.context.profile} role="student" viewKey="personal-schedule" />
      </Match>
      <Match when={options.context.page === "boards"}>
        <section class="boards-placeholder" aria-label="Доски">
          <img src="/logo-main.svg" alt="" />
          <h1>Раздел в разработке.</h1>
          <p>Здесь появится удобное пространство для совместной работы, материалов и визуальных задач.</p>
        </section>
      </Match>
      <Match when={options.context.page === "chats"}>
        <ChatsView context={options.context} />
      </Match>
    </Switch>
  );
}
