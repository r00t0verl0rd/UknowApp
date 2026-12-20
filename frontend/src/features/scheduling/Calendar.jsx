import { createMemo, createSignal, createEffect, For, Show } from "solid-js";
import { STEP, dateKey, clock, calendarDays, displayHours, visibleRange, slotGroups, nearestSlot, lessonLanes } from "./calendarModel.js";

const percent = (x, range) => (x - range.start) / (range.end - range.start) * 100;
const position = (start, finish, range) => ({
  top: Math.max(0, percent(start, range)) + "%",
  height: Math.max(0, Math.min(100, percent(finish, range)) - Math.max(0, percent(start, range))) + "%",
});
const weekday = new Intl.DateTimeFormat("ru-RU", { weekday: "short" });

export default function Calendar(props) {
  const columns = createMemo(() => calendarDays(props.day, props.days, props.data));
  const hours = createMemo(() => displayHours(columns()));
  const [now, setNow] = createSignal(Date.now() / 1000);
  const [preview, setPreview] = createSignal(null);
  let gesture;
  createEffect(() => [], () => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 60000);
    return () => clearInterval(timer);
  });

  function target(e) {
    const column = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-calendar-day]");
    const day = columns().find(d => d.key === column?.dataset.calendarDay);
    if (!day) return null;
    const range = visibleRange(day, hours());
    const rect = column.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    const time = Math.max(range.start, Math.min(range.end - STEP,
      Math.round((range.start + fraction * (range.end - range.start)) / STEP) * STEP));
    return { day: day.key, time, end: range.end };
  }
  function begin(e, lesson = null, rule = null, resize = false) {
    if (props.busy || e.button !== 0 || !e.isPrimary || (lesson && !props.canMove(lesson))) return;
    if (rule && !props.canEditRule(rule)) return;
    if (!lesson && !rule && (!props.canCreate || e.pointerType === "touch" || e.target !== e.currentTarget)) return;
    const hit = target(e);
    if (!hit) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    gesture = { lesson, rule, resize, pointer: e.pointerId, origin: hit, x: e.clientX, y: e.clientY };
  }
  function update(e) {
    if (!gesture || gesture.pointer !== e.pointerId) return;
    const hit = target(e);
    if (!hit || (((!gesture.lesson && !gesture.rule) || gesture.resize) && hit.day !== gesture.origin.day)) {
      setPreview(null);
      return;
    }
    const moved = Math.hypot(e.clientX - gesture.x, e.clientY - gesture.y) >= 5;
    if (!moved && !preview()) return;
    const item = gesture.lesson || gesture.rule;
    const start = gesture.resize ? item.start : item ? hit.time : Math.min(hit.time, gesture.origin.time);
    const finish = gesture.resize ? Math.max(start + STEP, hit.time + STEP) : item
      ? start + item.finish - item.start : Math.max(hit.time, gesture.origin.time) + STEP;
    setPreview({ day: hit.day, start, finish, valid: finish <= hit.end && start > now() });
  }
  function end(e) {
    if (!gesture || gesture.pointer !== e.pointerId) return;
    update(e);
    const { lesson, rule } = gesture;
    const next = preview();
    gesture = null;
    setPreview(null);
    if (!next?.valid || props.busy) return;
    if (lesson && next.start !== lesson.start) props.onMove(lesson, next.start);
    else if (rule && (next.start !== rule.start || next.finish !== rule.finish)) props.onEditRule(rule, next.start, next.finish);
    else if (!lesson && !rule) props.onCreate(next.start, (next.finish - next.start) / 60);
  }
  function abort() { gesture = null; setPreview(null); }
  const pointerEvents = {
    onPointerMove: update, onPointerUp: end, onPointerCancel: abort, onLostPointerCapture: abort,
  };

  return (
    <div class="calendar-scroll">
      <div class="calendar-grid" style={{ "--calendar-days": props.days, "--calendar-hours": hours().last - hours().first }}>
        <div class="calendar-corner">Время</div>
        <For each={columns()}>
          {day => <button type="button" class={["calendar-day-heading", { "is-today": day.key === dateKey(new Date()) }]}
            onClick={() => props.onDay(day.key)} title="Открыть день">
            <span>{weekday.format(day.day)}</span><strong>{day.day.getDate()}</strong>
            <small title="Занятий за день" aria-label={"Занятий за день: " + day.lessons.length}>{day.lessons.length || "–"}</small>
          </button>}
        </For>
        <div class="calendar-times">
          <For each={Array.from({ length: hours().last - hours().first }, (_, i) => hours().first + i)}>
            {hour => <span>{String(hour).padStart(2, "0")}:00</span>}
          </For>
        </div>
        <For each={columns()}>
          {day => {
            const range = () => visibleRange(day, hours());
            return <div class={["calendar-day", { "is-today": day.key === dateKey(new Date()), "can-create": props.canCreate }]} data-calendar-day={day.key} onPointerDown={e => begin(e)} {...pointerEvents}>
              <For each={day.rules.filter(r => r.kind === "work" || r.kind === "break")}>
                {r => <div class={"calendar-rule is-" + r.kind} style={position(r.start, r.finish, range())}
                  title={props.labels[r.kind] + " " + clock(r.start) + "–" + clock(r.finish)}>
                  <span>{props.labels[r.kind]}</span>
                  <Show when={props.canEditRule(r) && r.start >= day.begin && r.finish <= day.end}>
                    <button type="button" class="calendar-rule-handle" aria-label="Переместить рабочий интервал"
                      title="Переместить интервал" onPointerDown={e => begin(e, null, r)} {...pointerEvents}>⠿</button>
                    <button type="button" class="calendar-rule-resize" aria-label="Изменить длительность интервала"
                      title="Изменить длительность" onPointerDown={e => begin(e, null, r, true)} {...pointerEvents}>↕</button>
                  </Show>
                </div>}
              </For>
              <For each={slotGroups(day.slots)}>
                {group => <button type="button" class="calendar-free"
                  title={clock(group[0]) + "–" + clock(group.at(-1)) + " · доступные начала занятий"}
                  aria-label={"Записаться " + day.key + " " + clock(group[0])}
                  style={position(group[0], group.at(-1) + STEP, range())}
                  onClick={e => {
                    const hit = target(e);
                    props.onSlot(e.detail && hit ? nearestSlot(group, hit.time) : group[0]);
                  }}>+</button>}
              </For>
              <For each={lessonLanes(day.lessons)}>
                {entry => {
                  const l = entry.lesson;
                  return <div class={"calendar-lesson is-" + l.status}
                    style={{ ...position(l.start, l.finish, range()), "--lane": entry.lane, "--lanes": entry.columns }}>
                    <button type="button" class="calendar-lesson-info" onClick={() => props.onLesson(l)}
                      title={clock(l.start) + "–" + clock(l.finish) + " · " + props.lessonName(l) + " · " + props.labels[l.status]}>
                      <small>{clock(l.start)}–{clock(l.finish)}</small><strong>{props.lessonName(l)}</strong>
                    </button>
                    <Show when={props.canMove(l)}>
                      <button type="button" class="calendar-handle" aria-label="Перетащить урок"
                        title="Перетащить урок"
                        onPointerDown={e => begin(e, l)} {...pointerEvents}
                        onClick={e => { if (e.detail === 0) props.onLesson(l); }}>⠿</button>
                    </Show>
                  </div>;
                }}
              </For>
              <Show when={now() >= range().start && now() < range().end}>
                <div class="calendar-now" style={{ top: percent(now(), range()) + "%" }} />
              </Show>
              <Show when={preview()?.day === day.key}>
                <div class={["calendar-preview", { "is-invalid": !preview().valid }]}
                  style={position(preview().start, preview().finish, range())}>{clock(preview().start)}–{clock(preview().finish)}</div>
              </Show>
            </div>;
          }}
        </For>
      </div>
    </div>
  );
}
