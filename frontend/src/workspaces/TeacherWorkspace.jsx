import { equalJson } from "../shared/services/snapshotRows.js";
import { scheduleCounterRefresh, subscribeScheduleUpdates } from "../features/schedule/scheduleEvents.js";
import { request } from "../shared/services/api.js";
import "../shared/styles/workspace/boards.scss";
import "../shared/styles/teacher.scss";
import { For, Match, Switch, createEffect, createMemo, createSignal, lazy } from "solid-js";
const ChatsView = lazy(() => import("./ChatsView.jsx"));
import CountBadge from "../shared/components/CountBadge.jsx";
import IconFilterSelect from "../shared/components/IconFilterSelect.jsx";
import { viewAccountKey, persistentViewValue, savePersistentViewValue } from "../shared/services/viewSession.js";
import { IconGraduationCap as GraduationCap, IconSmile as Smile } from "../shared/components/Icons.jsx";

const ParticipantSchedule = lazy(() => import("../features/schedule/ParticipantSchedule.jsx"));

// Граф учеников занимает пространство кабинета и не прокручивается отдельно.
const nameOrder = new Intl.Collator("ru", { sensitivity: "base" });
const STUDENT_SORTS = { name: "По имени", active: "Активные записи", queue: "Уроки в очереди", past: "Проведённые уроки" };
const STUDENT_METRICS = ["active", "queue", "past"];
const STUDENT_WIDTH = 150;
const STUDENT_HEIGHT = 86;
const ORBIT_STUDENT_LIMIT = 10;

function buildTeacherOrbit(count, availableWidth = 900) {
  const width = Math.max(320, Math.round(availableWidth));
  const centerX = width / 2;

  if (count < 3) {
    const centerY = 162;
    const studentY = 367;
    const offset = Math.min(165, (width - STUDENT_WIDTH - 30) / 4);
    const xs = count === 1 ? [centerX] : count === 2
      ? [centerX - offset, centerX + offset] : [];
    return {
      width, height:470, centerX, centerY, rings:[],
      links:xs.map(x => ({x1:centerX, y1:centerY, x2:x, y2:studentY})),
      nodes:xs.map((x,index) => ({index,x,y:studentY})),
    };
  }

  const radiusX = Math.max(178, Math.min(330, (width - STUDENT_WIDTH) / 2 - 25));
  let radiusY = 240;
  let offsets = [];
  // Высокий овал не даёт группам пересекаться.
  for (let attempt = 0; attempt < 25; attempt++) {
    offsets = Array.from({length:count}, (_,index) => {
      const angle = -Math.PI / 2 + index * 2 * Math.PI / count;
      return {index,x:radiusX*Math.cos(angle),y:radiusY*Math.sin(angle)};
    });
    const overlaps = offsets.some((node,i) => offsets.some((other,j) =>
      i < j && Math.abs(node.x-other.x) < STUDENT_WIDTH+12
        && Math.abs(node.y-other.y) < STUDENT_HEIGHT+13));
    const hitsTeacher = offsets.some(node =>
      Math.abs(node.x) < (214+STUDENT_WIDTH)/2 + 10
        && Math.abs(node.y) < (168+STUDENT_HEIGHT)/2 + 12);
    if (!overlaps && !hitsTeacher) break;
    radiusY += 38;
  }
  const centerY = radiusY + STUDENT_HEIGHT / 2 + 24;
  return {
    width, height:2*centerY, centerX, centerY,
    rings:[{radiusX,radiusY}],
    links:offsets.map(node => ({
      x1:centerX,y1:centerY,x2:centerX+node.x,y2:centerY+node.y,
    })),
    nodes:offsets.map(node => ({
      index:node.index,x:centerX+node.x,y:centerY+node.y,
    })),
  };
}

function TeacherStructurePage(options) {
  const account = () => viewAccountKey(options.context.profile);
  const initialSort = persistentViewValue(account(), "graph.studentSort", "name");
  const [sort, setSort] = createSignal(Object.hasOwn(STUDENT_SORTS, initialSort) ? initialSort : "name");
  const [lessonTotals, setLessonTotals] = createSignal({});
  const [selectedStudent, setSelectedStudent] = createSignal(null);
  const [note, setNote] = createSignal("");
  const noteExamples = [
    "Повторить Past Simple на следующем уроке.",
    "Проверить неправильные глаголы.",
    "Потренировать произношение звука th.",
    "Добавить больше разговорной практики.",
    "Вернуться к теме путешествий.",
    "Повторить лексику прошлого урока.",
    "Разобрать ошибки в домашнем задании.",
    "Подготовить небольшое аудирование.",
    "Проверить понимание Present Perfect.",
    "Подобрать текст по интересам ученика.",
    "Потренировать вопросы в диалоге.",
    "Повторить правила чтения.",
    "Подготовить игру на новую лексику.",
    "Уделить больше времени артиклям.",
    "Обсудить любимый фильм на английском.",
    "Проверить прогресс в устной речи.",
    "Повторить сложные слова с прошлого занятия.",
    "Подготовить задания на закрепление темы."
  ];
  const [noteExample, setNoteExample] = createSignal(-1);
  let studentDialog;
  function openStudent(student) {
    setNoteExample(previous => (previous + 1 + Math.floor(Math.random() * (noteExamples.length - 1))) % noteExamples.length);
    setSelectedStudent(student);
    setNote(persistentViewValue(account(), `student.note.${student.id}`, ""));
    studentDialog.showModal();
  }
  function changeNote(event) {
    const value = event.currentTarget.value;
    setNote(value);
    if (selectedStudent()) savePersistentViewValue(account(), `student.note.${selectedStudent().id}`, value);
  }
  const counter = (id, metric) => lessonTotals()[metric]?.[id];
  const students = createMemo(() => {
    const order = sort();
    return options.context.chatState.chats.filter(chat => chat.student && chat.type !== "personal")
      .sort((a, b) => {
        if (order !== "name") {
          const left = counter(a.student.id, order) ?? -Infinity;
          const right = counter(b.student.id, order) ?? -Infinity;
          if (left !== right) return right > left ? 1 : -1;
        }
        return nameOrder.compare(a.student.full_name, b.student.full_name) || a.student.id - b.student.id;
      });
  });
  const changeSort = event => {
    const value = event.target.value;
    if (!Object.hasOwn(STUDENT_SORTS, value)) return;
    setSort(value);
    savePersistentViewValue(account(), "graph.studentSort", value);
  };
  createEffect(() => options.context.profile?.id, (teacherId) => {
    if (!teacherId) return;
    let controller;
    let counterTimer;
    const loadTotals = () => {
      controller?.abort();
      const requestController = new AbortController();
      controller = requestController;
      request("/api/schedule/student-past", { signal: requestController.signal }).then((data) => {
        if (!requestController.signal.aborted && data.past && typeof data.past === "object") {
          clearTimeout(counterTimer);
          counterTimer = scheduleCounterRefresh(data.next_counter_change_at, data.server_now, () => {
            if (!document.hidden) loadTotals();
          });
          const next = { past: data.past, active: data.active || {}, queue: data.queue || {} };
          setLessonTotals(previous => equalJson(previous, next) ? previous : next);
        }
      }).catch(() => {});
    };
    loadTotals();
    const subscription = subscribeScheduleUpdates(loadTotals);
    return () => {
      controller?.abort();
      clearTimeout(counterTimer);
      subscription.dispose();
    };
  });
  const [availableWidth, setAvailableWidth] = createSignal(900);
  const useGrid = createMemo(() => students().length > ORBIT_STUDENT_LIMIT || availableWidth() < 720);
  const layout = createMemo(() => useGrid() ? null : buildTeacherOrbit(students().length, availableWidth()));
  const teacherName = () => options.context.profile?.full_name || "Преподаватель";
  let stage;

  // Высоту схемы рассчитываем по ширине колонки и числу учеников.
  createEffect(() => [], () => {
    if (!stage) return;
    const measure = () => setAvailableWidth(Math.max(320, Math.round(stage.clientWidth || 900)));
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(([entry]) => {
      setAvailableWidth(Math.max(320, Math.round(entry.contentRect.width || 900)));
    }) : null;
    if (observer) observer.observe(stage);
    else window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  });

  return (
    <section class="teacher-constellation" aria-label="Структура преподавателя">
      <header class="teacher-constellation-intro">
        <div class="teacher-constellation-count">
          <span class="student-dot" aria-hidden="true" />
          <span>Мои ученики</span>
          <CountBadge as="b" value={students().length} label="учеников" />
        </div>
        <IconFilterSelect title={"Сортировка: " + STUDENT_SORTS[sort()]}
          aria-label="Сортировка учеников" value={sort()} onChange={changeSort}>
          <For each={Object.entries(STUDENT_SORTS)}>{([value, label]) => <option value={value}>{label}</option>}</For>
        </IconFilterSelect>
      </header>
      <dialog ref={studentDialog} class="teacher-student-island" aria-labelledby="teacher-student-island-title"
        onClick={event => { if (event.target === studentDialog) studentDialog.close(); }}>
        <div class="teacher-student-island-body">
          <header>
            <span class="teacher-constellation-student-avatar"><Smile size={15} aria-hidden="true" /></span>
            <h2 id="teacher-student-island-title">{selectedStudent()?.full_name}</h2>
            <button type="button" class="btn teacher-student-island-close" aria-label="Закрыть" onClick={() => studentDialog.close()}>×</button>
          </header>
          <dl class="teacher-student-island-metrics">
            <For each={STUDENT_METRICS}>{metric =>
              <div class="ui-lesson-counter" data-counter={metric}><dt>{{active:"Записано", queue:"В очереди", past:"Проведено"}[metric]}</dt><dd>{counter(selectedStudent()?.id, metric) ?? "—"}</dd></div>
            }</For>
          </dl>
          <label class="teacher-student-note">
            <strong>Заметка для себя</strong>
            <textarea rows="5" maxLength={4000} value={note()} onInput={changeNote}
              placeholder={`Например: ${noteExamples[noteExample()] ?? noteExamples[0]}`} />
          </label>
        </div>
      </dialog>

      <div class="teacher-constellation-stage" ref={stage} role="group" aria-label="Ученики преподавателя">
        <div
          class={["teacher-constellation-canvas", { "is-grid": useGrid(), "is-small-class": !useGrid() && students().length > 0 && students().length <= 2 }]}
          style={layout() ? {
            "--constellation-canvas-height": layout().height + "px",
            "--constellation-center-y": layout().centerY + "px",
          } : undefined}
        >
          {layout() && <svg class="teacher-constellation-network" viewBox={`0 0 ${layout().width} ${layout().height}`} aria-hidden="true">
            <For each={layout().rings}>
              {(ring) => (
                <ellipse
                  class="teacher-constellation-orbit-ring"
                  cx={layout().centerX}
                  cy={layout().centerY}
                  rx={ring.radiusX}
                  ry={ring.radiusY}
                />
              )}
            </For>
            <For each={layout().links}>
              {(link) => (
                <line class="teacher-constellation-link" x1={link.x1} y1={link.y1} x2={link.x2} y2={link.y2} />
              )}
            </For>
          </svg>}

          <div class="teacher-constellation-center" tabindex="0" aria-label={"Преподаватель " + teacherName()}>
            <span class="teacher-constellation-center-avatar"><GraduationCap size={30} aria-hidden="true" /></span>
            <strong title={teacherName()}>{teacherName()}</strong>
          </div>

          <ul class="teacher-constellation-satellites" aria-label="Ученики преподавателя">
            <For each={students()}>
              {(chat, index) => (
                <li
                  class="teacher-constellation-student"
                  tabindex="0"
                  role="button"
                  aria-haspopup="dialog"
                  onClick={() => openStudent(chat.student)}
                  onKeyDown={event => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      openStudent(chat.student);
                    }
                  }}
                  style={layout() ? { "--orbit-x": layout().nodes[index()].x + "px", "--orbit-y": layout().nodes[index()].y + "px" } : undefined}
                  title={chat.student.full_name}
                >
                  <div class="teacher-constellation-student-heading">
                    <span class="teacher-constellation-student-avatar"><Smile size={15} aria-hidden="true" /></span>
                    <strong class="teacher-constellation-student-name">{chat.student.full_name}</strong>
                  </div>
                  <dl class="teacher-constellation-student-lessons">
                    <For each={STUDENT_METRICS}>{metric => (
                      <div class="ui-lesson-counter" data-counter={metric} title={STUDENT_SORTS[metric]}>
                        <dt>{STUDENT_SORTS[metric]}</dt>
                        <dd>{counter(chat.student.id, metric) ?? "—"}</dd>
                      </div>
                    )}</For>
                  </dl>
                </li>
              )}
            </For>
          </ul>

          {!options.context.inboxLoading && !students().length && (
            <p class="teacher-constellation-empty">Ученики появятся здесь после назначения.</p>
          )}
        </div>
      </div>
    </section>
  );
}

export default function TeacherWorkspace(options) {
  return (
    <Switch>
      <Match when={options.context.page === "schedule"}>
        <ParticipantSchedule open participant={options.context.profile} role="teacher" viewKey="personal-schedule" canEditSlots />
      </Match>
      <Match when={options.context.page === "boards"}>
        <section class="boards-placeholder" aria-label="Доски">
          <img src="/logo-main.svg" alt="" />
          <h1>Раздел в разработке.</h1>
          <p>Здесь появится удобное пространство для совместной работы, материалов и визуальных задач.</p>
        </section>
      </Match>
      <Match when={options.context.page === "graph"}>
        <TeacherStructurePage context={options.context} />
      </Match>
      <Match when={options.context.page === "chats"}>
        <ChatsView context={options.context} />
      </Match>
    </Switch>
  );
}
