import { createMemo, createSignal, createEffect, For, Show } from "solid-js";
import Calendar from "./Calendar.jsx";
import { dateKey as date, monday, dayAt, inputTime } from "./calendarModel.js";
import { IconCalendar, IconChevronLeft, IconChevronRight, IconPlus } from "../../shared/components/Icons.jsx";
import { request } from "../../shared/services/api.js";
import { subscribePanelEvents } from "../../shared/services/panelEventStream.js";
import "../../shared/styles/features/schedule.scss";

const path = "/api/scheduling";
const local = (x) =>
  new Date(x * 1000).toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
const labels = {
  scheduled: "Запланировано",
  completed: "Проведено",
  cancelled_with_charge: "Отмена со списанием",
  cancelled_without_charge: "Отмена с возвратом",
  work: "Работа",
  break: "Перерыв",
  series: "Серия",
  paused: "Серия на паузе",
};
const limit = (n) => (n === -1 ? "∞" : n);

export default function Schedule(props) {
  const role = props.profile.role,
    admin = role === "admin",
    student = role === "student";
  const [school, setSchool] = createSignal({
    users: [],
    pairs: [],
    admins: [],
  });
  const [s, setS] = createSignal(student ? props.profile.id : 0),
    [t, setT] = createSignal(role === "teacher" ? props.profile.id : 0);
  const [day, setDay] = createSignal(monday(new Date())),
    [days, setDays] = createSignal(7);
  const [minutes, setMinutes] = createSignal(50),
    [data, setData] = createSignal(null);
  const [error, setError] = createSignal(""),
    [moving, setMoving] = createSignal(null),
    [busy, setBusy] = createSignal(false);
  const [search, setSearch] = createSignal("");
  const [selected, setSelected] = createSignal(null);
  const [slotListOpen, setSlotListOpen] = createSignal(false);
  const [draftStart, setDraftStart] = createSignal("");
  const [draftLength, setDraftLength] = createSignal(50);
  let lessonPanel, workForm;
  const names = createMemo(() => new Map(school().users.map(u => [u.id, u.name])));
  const admins = createMemo(() => new Map(school().admins.map(a => [a.id, a])));
  const name = (i) => names().get(i);
  const adminName = (i) => {
    const a = admins().get(i);
    return a ? a.name + " #A" + a.number : name(i) || "Система";
  };
  let version = 0;
  function range(n) {
    return dayAt(day(), n);
  }
  async function refresh() {
    const seq = ++version;
    if (!day()) return;
    const query = new URLSearchParams({
      begin: range(0) / 1000,
      end: range(days()) / 1000,
      student: s(),
      teacher: t(),
      minutes: minutes(),
      ignore: moving()?.id || 0,
    });
    try {
      const result = await request(path + "?" + query);
      if (seq === version) {
        setData({ ...result, rules: result.rules || [], slots: result.slots || [] });
        setSelected(id => result.lessons.some(l => l.id === id) ? id : null);
        setError("");
      }
    } catch (e) {
      if (seq === version) {
        setError(e.message);
        setData(null);
      }
    }
  }
  createEffect(
    () => [day(), days(), s(), t(), minutes(), moving()],
    () => {
      setData(null);
      void refresh();
    },
  );
  createEffect(
    () => [],
    () => {
      request(path + "/people")
        .then(setSchool)
        .catch((e) => setError(e.message));
      const unsubscribe = subscribePanelEvents((e) => {
        if (JSON.parse(e.data).action === "schedule") void refresh();
      });
      return () => { version++; unsubscribe?.(); };
    },
  );
  async function act(action, extra = {}) {
    if (busy()) return;
    setBusy(true);
    setError("");
    try {
      await request(path, {
        method: "POST",
        body: JSON.stringify({
          action,
          student: s(),
          teacher: t(),
          minutes: minutes(),
          token: crypto.randomUUID(),
          ...extra,
        }),
      });
      setMoving(null);
      await refresh();
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  function picker(kind, value, set) {
    return (
      <select
        value={value()}
        aria-label={kind === "teacher" ? "Преподаватель" : "Ученик"}
        onChange={(e) => {
          setMoving(null);
          setSelected(null);
          const id = +e.currentTarget.value;
          if (admin && id && kind === "teacher" && s() && !school().pairs.some(p => p[0] === id && p[1] === s())) setS(0);
          if (admin && id && kind === "student" && t() && !school().pairs.some(p => p[0] === t() && p[1] === id)) setT(0);
          set(id);
        }}
      >
        <option value="0">
          {kind === "teacher" ? "Все преподаватели" : "Все ученики"}
        </option>
        <For
          each={school().users.filter(
            (u) =>
              u.role === kind &&
              (admin || school().pairs.some((p) => p.includes(u.id))),
          )}
        >
          {(u) => (
            <option value={u.id} selected={value() === u.id}>
              {u.name}
            </option>
          )}
        </For>
      </select>
    );
  }
  function cancel(l) {
    const late = Date.now() / 1000 > l.start - data().settings.free * 60;
    if (
      !confirm(
        student && late
          ? "Поздняя отмена спишет урок. Продолжить?"
          : "Отменить с возвратом урока?",
      )
    )
      return;
    const reason = admin && late ? prompt("Причина возврата") : "";
    if (reason !== null)
      void act("cancel", { id: l.id, confirm: true, reason });
  }
  function move(l) {
    setT(l.teacher);
    setS(l.student);
    setMinutes((l.finish - l.start) / 60);
    setMoving(l);
  }
  function canMove(l) {
    return l.status === "scheduled" && l.start > Date.now() / 1000 &&
      (!student || (l.start - Date.now() / 1000 >= (data()?.settings.deadline ?? 0) * 60 &&
        data()?.packs.find(p => p.id === l.pack)?.moves !== 0));
  }
  function directMove(l, start) {
    if (!canMove(l) || start <= Date.now() / 1000) return;
    if (confirm("Перенести " + local(l.start) + " → " + local(start) + "?")) {
      void act("move", { id: l.id, start, student: l.student, teacher: l.teacher, minutes: (l.finish - l.start) / 60 });
    }
  }
  function canEditRule(r) {
    return !student && !!t() && !moving() && !r.weekly && r.start > Date.now() / 1000;
  }
  function editRule(r, start, finish) {
    if (!canEditRule(r) || start <= Date.now() / 1000) return;
    if (confirm("Изменить интервал: " + local(start) + " — " + local(finish) + "?")) {
      void act("edit_window", { id: r.id, start, minutes: (finish - start) / 60 });
    }
  }
  function openLesson(l) {
    setSelected(l.id);
    lessonPanel?.scrollIntoView({ block: "nearest" });
  }
  function createWindow(start, length) {
    setDraftStart(inputTime(start));
    setDraftLength(length);
    workForm?.scrollIntoView({ block: "center" });
  }
  function changeDay(key, count = days()) {
    if (!key) return;
    setDay(count === 7 ? monday(dayAt(key)) : key);
    setDays(count);
    setSelected(null);
  }
  function slot(x) {
    const l = moving();
    if (
      confirm(
        (l ? "Перенести " + local(l.start) + " → " : "Запись на ") +
          local(x) +
          "?",
      )
    )
      void act(l ? "move" : "book", { start: x, id: l?.id });
  }
  function correction(p, action) {
    const n = prompt(
      action === "moves"
        ? "Новый остаток переносов (−1 без ограничений)"
        : "Изменение доступных уроков (+/−)",
    );
    if (!n) return;
    const reason = prompt("Причина");
    if (reason)
      void act(action, {
        id: p.id,
        reason,
        [action === "moves" ? "moves" : "count"]: +n,
      });
  }
  return (
    <section class="schedule" aria-label="Расписание">
      <header class="schedule-heading">
        <div><IconCalendar size={24} /><h1>Расписание</h1></div>
        <small>{Intl.DateTimeFormat().resolvedOptions().timeZone}</small>
      </header>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <fieldset disabled={busy()}>
        <section class="schedule-toolbar">
          {role !== "teacher" && picker("teacher", t, setT)}
          {!student && picker("student", s, setS)}
          <div class="schedule-date-controls">
          <button type="button" aria-label="Предыдущий период" onClick={() => changeDay(date(range(-days())))}><IconChevronLeft size={18} /></button>
          <input
            type="date"
            value={day()}
            aria-label="Дата календаря"
            onChange={(e) => changeDay(e.currentTarget.value)}
          />
          <button type="button" aria-label="Следующий период" onClick={() => changeDay(date(range(days())))}><IconChevronRight size={18} /></button>
          <button type="button" onClick={() => changeDay(date(new Date()))}>Сегодня</button>
          </div>
          <div class="schedule-view-switch" aria-label="Вид календаря">
            <button type="button" aria-pressed={days() === 1} onClick={() => changeDay(days() === 7 && day() === monday(new Date()) ? date(new Date()) : day(), 1)}>День</button>
            <button type="button" aria-pressed={days() === 7} onClick={() => changeDay(day(), 7)}>Неделя</button>
          </div>
          <label>
            Минут{" "}
            <input
              type="number"
              min="1"
              max="1440"
              value={minutes()}
              onChange={(e) => { if (e.currentTarget.validity.valid && +e.currentTarget.value >= 1) setMinutes(+e.currentTarget.value); }}
            />
          </label>
        </section>
        <Show when={data()} fallback={<p class="schedule-loading" role="status">{error() ? "Не удалось загрузить расписание" : "Загрузка расписания…"}</p>}>
          <Show when={moving()}>
            <section class="schedule-moving">
              Перенос с {local(moving().start)} · выберите свободное время
              <button onClick={() => setMoving(null)}>Выйти из переноса</button>
            </section>
          </Show>
          <div class="schedule-legend">
            <span class="legend-lesson">Урок</span><span class="legend-work">Рабочее время</span>
            <span class="legend-free">Свободная запись</span><span class="legend-break">Перерыв</span>
            <span class="legend-completed">Проведено</span><span class="legend-cancelled">Отменено</span>
          </div>
          <Calendar day={day()} days={days()} data={data()} labels={labels} busy={busy()}
            lessonName={l => student ? name(l.teacher) || "Преподаватель" : role === "teacher" ? name(l.student) || "Ученик" : (name(l.student) || "Ученик") + " · " + (name(l.teacher) || "Преподаватель")}
            canMove={canMove} canEditRule={canEditRule} onEditRule={editRule} canCreate={!student && !!t() && !moving()}
            onMove={directMove} onSlot={slot} onLesson={openLesson} onCreate={createWindow}
            onDay={key => changeDay(key, 1)} />
          <Show when={!student && t()}>
            <p class="schedule-hint">Выделите мышью интервал в календаре, чтобы добавить рабочее время или перерыв. Перемещайте уроки и разовые окна за ручку ⠿, меняйте длительность окон за ↕.</p>
          </Show>
          <section class="schedule-panel schedule-lesson-panel" ref={lessonPanel}>
            <div class="schedule-panel-heading"><h2>Занятия</h2>
              <Show when={selected() !== null}><button onClick={() => setSelected(null)}>Все занятия</button></Show>
            </div>
            <For each={data().lessons.filter(l => selected() === null || l.id === selected())} fallback={<p>За этот период занятий нет</p>}>
              {(l) => (
              <div class="schedule-row">
                <b>
                  {local(l.start)} · {(l.finish - l.start) / 60} мин
                </b>{" "}
                {name(l.teacher)} / {name(l.student)} ·{" "}
                {l.status === "scheduled" && l.finish <= Date.now() / 1000
                  ? "Ожидает подтверждения"
                  : labels[l.status]}
                <Show when={l.status === "scheduled"}>
                  {student && (
                    <small>
                      Перенос до{" "}
                      {local(l.start - data().settings.deadline * 60)}
                    </small>
                  )}
                  {canMove(l) && (
                    <button onClick={() => move(l)}>Перенести</button>
                  )}
                  {(!student ||
                    (data().settings.cancel &&
                      l.start > Date.now() / 1000)) && (
                    <button onClick={() => cancel(l)}>Отменить</button>
                  )}
                  {!student && l.finish <= Date.now() / 1000 && (
                    <>
                      <button onClick={() => act("complete", { id: l.id })}>
                        Проведено
                      </button>
                      <button
                        onClick={() =>
                          confirm("Списать за неявку ученика?") &&
                          act("absent", { id: l.id })
                        }
                      >
                        Неявка
                      </button>
                    </>
                  )}
                </Show>
              </div>
            )}
          </For>
          </section>
          <Show when={s()}>
            <section class="schedule-panel">
            <h2>Баланс · {name(s()) || props.profile.full_name}</h2>
            <For each={data().packs} fallback={<p>Уроков пока нет</p>}>
              {(p) => (
                <section>
                  <b>
                    #{p.id} · {p.minutes} мин
                  </b>{" "}
                  Доступно {p.available} · резерв {p.reserved} · использовано{" "}
                  {p.used} · переносы {limit(p.moves)}
                  {admin && (
                    <>
                      <button onClick={() => correction(p, "adjust")}>
                        Корректировка
                      </button>
                      <button onClick={() => correction(p, "moves")}>
                        Лимит
                      </button>
                    </>
                  )}
                </section>
              )}
            </For>
            {admin && (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const f = new FormData(e.currentTarget);
                  void act("grant", {
                    count: +f.get("count"),
                    moves: f.get("moves") === "" ? null : +f.get("moves"),
                  });
                }}
              >
                <label>
                  Уроков <input name="count" type="number" min="1" required />
                </label>
                <label>
                  Переносов{" "}
                  <input
                    name="moves"
                    type="number"
                    min="-1"
                    placeholder={String(data().settings.moves)}
                  />
                </label>
                <button>Начислить по {minutes()} мин</button>
              </form>
            )}
            </section>
          </Show>
          <Show when={s() && t()}>
            <details class="schedule-panel" onToggle={e => setSlotListOpen(e.currentTarget.open)}>
            <summary>Свободное время · список</summary>
            <Show when={slotListOpen()}>
              <section class="slots">
                <For each={data().slots} fallback="Нет свободного времени">
                  {(x) => <button onClick={() => slot(x)}>{local(x)}</button>}
                </For>
              </section>
            </Show>
            </details>
          </Show>
          <Show when={!student && t()}>
            <section class="schedule-panel">
            <h2>Рабочее время</h2>
            <form ref={workForm}
              onSubmit={(e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                void act(f.get("kind"), {
                  weekly: f.has("weekly"),
                  zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                  start: new Date(f.get("start")) / 1000,
                  minutes: +f.get("length"),
                });
              }}
            >
              <select name="kind">
                <option value="work">Работа</option>
                <option value="break">Перерыв</option>
                <option value="series">Серия уроков</option>
              </select>
              <input required name="start" aria-label="Начало интервала" type="datetime-local" value={draftStart()} onInput={e => setDraftStart(e.currentTarget.value)} />
              <label>
                Минут{" "}
                <input
                  required
                  type="number"
                  min="1"
                  max="1440"
                  name="length"
                  value={draftLength()}
                  onInput={e => setDraftLength(+e.currentTarget.value)}
                />
              </label>
              <label>
                <input name="weekly" type="checkbox" /> Еженедельно
              </label>
              <button class="schedule-primary"><IconPlus size={16} /> Добавить</button>
            </form>
            <For each={data().rules}>
              {(r) => (
                <section>
                  {labels[r.kind]} · {local(r.start)} — {local(r.finish)}
                  {r.weekly && (
                    <button
                      onClick={() =>
                        act("exclude", { id: r.id, start: r.start })
                      }
                    >
                      Пропустить дату
                    </button>
                  )}
                  {r.kind === "series" && (
                    <button onClick={() => act("pause", { id: r.id })}>
                      Приостановить
                    </button>
                  )}
                  {r.kind === "paused" && (
                    <button onClick={() => act("resume", { id: r.id })}>
                      Возобновить
                    </button>
                  )}
                  <Show when={canEditRule(r) && (r.kind === "work" || r.kind === "break")}>
                    <button onClick={() => {
                      const start = prompt("Начало (ГГГГ-ММ-ДДTЧЧ:ММ)", inputTime(r.start));
                      if (!start) return;
                      const length = prompt("Длительность, мин", String((r.finish - r.start) / 60));
                      const x = new Date(start).getTime() / 1000;
                      if (length && Number.isInteger(+length) && +length >= 1 && +length <= 1440 && Number.isFinite(x)) editRule(r, x, x + +length * 60);
                    }}>Изменить</button>
                  </Show>
                  <button onClick={() => act("stop", { id: r.id })}>
                    Завершить правило
                  </button>
                </section>
              )}
            </For>
            </section>
          </Show>
          {admin && (
            <>
              <details class="schedule-panel">
                <summary>Правила · {name(s()) || "Вся школа"}</summary>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    void act("policy", {
                      settings: {
                        ...Object.fromEntries(f),
                        cancel: f.has("cancel"),
                        push: f.has("push"),
                        telegram: f.has("telegram"),
                        max: f.has("max"),
                      },
                    });
                  }}
                >
                  <For
                    each={Object.entries({
                      moves: "Переносы (−1 без лимита)",
                      deadline: "Срок переноса, мин",
                      free: "Бесплатная отмена, мин",
                      notice: "Напоминание, мин",
                    })}
                  >
                    {([k, v]) => (
                      <label>
                        {v}{" "}
                        <input
                          required
                          type="number"
                          name={k}
                          value={data().settings[k]}
                        />
                      </label>
                    )}
                  </For>
                  <label>
                    <input
                      name="cancel"
                      type="checkbox"
                      checked={data().settings.cancel}
                    />{" "}
                    Самостоятельная отмена
                  </label>
                  <label>
                    <input
                      name="push"
                      type="checkbox"
                      checked={data().settings.push}
                    />{" "}
                    Web Push
                  </label>
                  <label>
                    <input
                      name="telegram"
                      type="checkbox"
                      checked={data().settings.telegram}
                    />{" "}
                    Telegram
                  </label>
                  <label>
                    <input
                      name="max"
                      type="checkbox"
                      checked={data().settings.max}
                    />{" "}
                    MAX
                  </label>
                  <button>Сохранить</button>
                </form>
              </details>
              <details class="schedule-panel">
                <summary>История</summary>
                <For each={data().history}>
                  {(e) => (
                    <p>
                      {local(e.time)} · {adminName(e.actor)} · {e.reason}{" "}
                      {e.lesson ? " · урок №" + e.lesson : ""}
                    </p>
                  )}
                </For>
              </details>
              <details class="schedule-panel">
                <summary>Администраторы</summary>
                <input
                  placeholder="Имя или #A2"
                  onInput={(e) =>
                    setSearch(e.currentTarget.value.toLowerCase())
                  }
                />
                <For
                  each={school().admins.filter((a) =>
                    search().startsWith("#")
                      ? "#a" + a.number === search()
                      : a.name.toLowerCase().includes(search()),
                  )}
                >
                  {(a) => (
                    <p>
                      {adminName(a.id)}{" "}
                      {a.active && a.id !== props.profile.id && (
                        <button
                          onClick={async () => {
                            try {
                              const chat = await request(
                                "/api/panel/personal-conversations",
                                {
                                  method: "POST",
                                  body: JSON.stringify({ user_id: a.id }),
                                },
                              );
                              location.assign(
                                "/?openConversation=" +
                                  chat.id +
                                  "&type=personal",
                              );
                            } catch (e) {
                              setError(e.message);
                            }
                          }}
                        >
                          Написать
                        </button>
                      )}
                    </p>
                  )}
                </For>
              </details>
            </>
          )}
        </Show>
      </fieldset>
    </section>
  );
}
