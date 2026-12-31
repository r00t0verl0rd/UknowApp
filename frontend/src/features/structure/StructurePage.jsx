import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import { For, createMemo, createSignal } from "solid-js";
import {
  IconChevronLeft as ChevronLeft,
  IconGraduationCap as GraduationCap,
  IconPencil as Pencil,
  IconPlus as Plus,
  IconSmile as Smile,
  IconUnlink as Unlink,
} from "../../shared/components/Icons.jsx";
import EmptyState from "../../shared/components/EmptyState.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import Button from "../../shared/components/Button.jsx";
import IconButton from "../../shared/components/IconButton.jsx";
import FitText from "../../shared/components/FitText.jsx";

import { viewPreference, persistentViewValue, savePersistentViewValue } from "../../shared/services/viewSession.js";
const nameOrder = new Intl.Collator("ru", { sensitivity: "base" });
const sortedStudents = students => [...students].sort((a, b) => nameOrder.compare(a.full_name, b.full_name) || a.id - b.id);

function StudentPerson(options) {
  return (
    <div class="person-main">
      <div class="avatar student-avatar">
        <Smile />
      </div>
      <div class="person-info">
        <b><FitText text={options.student.full_name}>{options.student.full_name}</FitText></b>
        {options.student.additional_info && (
          <small class="student-additional-info"><FitText text={options.student.additional_info}>{options.student.additional_info}</FitText></small>
        )}
      </div>
    </div>
  );
}

function EditStudentButton(options) {
  return (
    <IconButton
      class="structure-person-action"
      title="Редактировать ученика"
      aria-label={`Редактировать ученика ${options.student.full_name}`}
      onClick={() => options.onEdit(options.student)}
    >
      <Pencil />
    </IconButton>
  );
}

export default function StructurePage(options) {
  const unassignedStudents = createMemo(() => sortedStudents(options.unassignedStudents ?? []));
  const [collapsedTeacherIds, setCollapsedTeacherIdsState] = createSignal(new Set(
    persistentViewValue(options.userId, "graph.collapsed", viewPreference(options.userId, "graph.collapsed", [])),
  ));
  const setCollapsedTeacherIds = value => setCollapsedTeacherIdsState(previous => {
    const next = typeof value === "function" ? value(previous) : value;
    savePersistentViewValue(options.userId, "graph.collapsed", [...next]);
    return next;
  });
  return (
    <>
      <div class="structure-legend-row">
        <div class="legend structure-legend">
          <div class="structure-legend-item">
            <span class="teacher-dot" />
            <strong class="structure-legend-name">Учителя</strong>
            <strong class="structure-legend-short" aria-hidden="true">Уч-ля</strong>
            <CountBadge as="b" value={options.overview?.counts?.teachers || 0} label="учителей" />
          </div>
          <div class="structure-legend-item">
            <span class="student-dot" />
            <strong class="structure-legend-name">Ученики</strong>
            <strong class="structure-legend-short" aria-hidden="true">Уч-ки</strong>
            <CountBadge as="b" value={options.overview?.counts?.students || 0} label="учеников" />
          </div>
        </div>
        <Button
          type="button"
          variant="action"
          class="structure-add-participant"
          aria-label="Добавить участника"
          title="Добавить участника"
          onClick={() => options.openCreate()}
        >
          <Plus aria-hidden="true" />
          <span class="structure-add-label"><FitText text="Добавить участника">Добавить<span class="structure-add-detail"> участника</span></FitText></span>
        </Button>
      </div>
      <div class="structure-scroll" role="region" aria-label="Структура школы">
        <div class="admin-card">
          <img src="/logo-main.svg" alt="" />
          <div class="admin-card-info">
            <b><FitText text={options.profile?.full_name || "Администратор"}>{options.profile?.full_name || "Администратор"}</FitText></b>
            <small><FitText text="Полное управление">Полное управление</FitText></small>
          </div>
        </div>
        <div class="grid">
          <For each={options.allTeachers ?? []}>
            {(teacher) => {
              const students = createMemo(() => sortedStudents(options.studentsByTeacherId?.get(teacher.id) ?? []));
              const collapsed = () => collapsedTeacherIds().has(teacher.id);
              return (
                <section data-view-anchor={"teacher:" + teacher.id} class={`participant-panel${collapsed() ? " is-collapsed" : ""}`}>
                  <div class="teacher-card">
                    <div class="person-main">
                      <div class="avatar teacher-avatar">
                        <GraduationCap />
                      </div>
                      <div class="person-info">
                        <b><FitText text={teacher.full_name}>{teacher.full_name}</FitText></b>
                        <small><FitText text={"Ученики: " + students().length}>Ученики: {students().length}</FitText></small>
                      </div>
                    </div>
                    <div class="person-actions">
                      <IconButton
                        tone="student"
                        class="teacher-collapse-btn ui-disclosure-icon"
                        title={collapsed() ? "Показать учеников" : "Скрыть учеников"}
                        aria-label={collapsed() ? "Показать учеников" : "Скрыть учеников"}
                        aria-expanded={collapsed() ? "false" : "true"}
                        onClick={() =>
                          setCollapsedTeacherIds((current) => {
                            const next = new Set(current);
                            if (next.has(teacher.id)) next.delete(teacher.id);
                            else next.add(teacher.id);
                            return next;
                          })
                        }
                      >
                        <ChevronLeft />
                      </IconButton>
                      <IconButton
                        title="Редактировать преподавателя"
                        aria-label={`Редактировать преподавателя ${teacher.full_name}`}
                        onClick={() => options.openEdit(teacher)}
                      >
                        <Pencil />
                      </IconButton>
                    </div>
                  </div>
                  <DisclosurePanel open={!collapsed()}>
                    <Button
                      type="button"
                      variant="action"
                      class="add-student"
                      onClick={() => {
                        options.setTeacherId(String(teacher.id));
                        options.setStudentId(
                          (options.allStudents ?? [])[0]?.id ? String((options.allStudents ?? [])[0].id) : "",
                        );
                        options.setModal({
                          mode: "assign",
                        });
                      }}
                    >
                      <Plus aria-hidden="true" />
                      Назначить ученика
                    </Button>

                    {students().length > 0 && <div class="student-list">
                      <For each={students()}>
                        {(student) => (
                          <div class="student-card">
                            <StudentPerson student={student} />
                            <EditStudentButton student={student} onEdit={options.openEdit} />
                            <IconButton
                              class="structure-person-action"
                              title="Отвязать от учителя"
                              aria-label={"Отвязать ученика " + student.full_name + " от учителя"}
                              onClick={() => options.unassignStudent(student)}
                            >
                              <Unlink />
                            </IconButton>
                          </div>
                        )}
                      </For>
                    </div>}
                    {!students().length && <p class="empty-students">Нет назначенных учеников</p>}
                  </DisclosurePanel>
                </section>
              );
            }}
          </For>
        </div>
        {!options.loading && !(options.allTeachers ?? []).length && (
          <EmptyState>
            <GraduationCap />
            <b>Пока нет учителей</b>
            <span>Добавьте первого учителя, затем учеников и связи между ними.</span>
          </EmptyState>
        )}
        {!!(options.unassignedStudents ?? []).length && (
          <section class="unassigned">
            <h2 class="unassigned-title">Ученики без учителя</h2>
            <div class="unassigned-grid">
              <For each={unassignedStudents()}>
                {(student) => (
                  <div class="student-card unassigned-student-card">
                    <StudentPerson student={student} />
                    <div class="unassigned-student-actions">
                      <EditStudentButton student={student} onEdit={options.openEdit} />
                      <Button
                        type="button"
                        variant="action"
                        disabled={!(options.allTeachers ?? []).length}
                        onClick={() => {
                          options.setStudentId(String(student.id));
                          options.setTeacherId(String((options.allTeachers ?? [])[0]?.id || ""));
                          options.setModal({
                            mode: "assign",
                          });
                        }}
                      >
                        Назначить
                      </Button>
                    </div>
                  </div>
                )}
              </For>
            </div>
          </section>
        )}
      </div>
    </>
  );
}
