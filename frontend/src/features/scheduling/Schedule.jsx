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
const policyFields = [
  { key: "moves", title: "Переносы на абонемент", hint: "Сколько переносов разрешено", options: [[-1, "Без ограничений"], [0, "Без переносов"], [1, "1 перенос"], [2, "2 переноса"], [3, "3 переноса"], [4, "4 переноса"], [5, "5 переносов"], [10, "10 переносов"]] },
  { key: "deadline", title: "Перенос занятия", hint: "Не позднее чем до начала урока", options: [[0, "Без ограничения"], [30, "За 30 минут"], [60, "За 1 час"], [120, "За 2 часа"], [180, "За 3 часа"], [360, "За 6 часов"], [720, "За 12 часов"], [1440, "За 24 часа"]] },
  { key: "free", title: "Бесплатная отмена", hint: "Без списания урока", options: [[0, "До начала урока"], [60, "За 1 час"], [120, "За 2 часа"], [180, "За 3 часа"], [360, "За 6 часов"], [720, "За 12 часов"], [1440, "За 24 часа"]] },
  { key: "notice", title: "Напоминание", hint: "За сколько времени отправлять", options: [[0, "Без напоминания"], [5, "За 5 минут"], [10, "За 10 минут"], [15, "За 15 минут"], [20, "За 20 минут"], [30, "За 30 минут"], [60, "За 1 час"], [120, "За 2 часа"]] },
];
const initials = (value) => (value || "U").trim().split(/\s+/).slice(0, 2).map(part => part[0]?.toUpperCase()).join("");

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
  const [managementTab, setManagementTab] = createSignal("calendar");
  const [grantOpen, setGrantOpen] = createSignal(false);
  const [editingPack, setEditingPack] = createSignal(null);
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
          if (admin) {
            setManagementTab(kind === "student" && id ? "balance" : "calendar");
            setDraftStart("");
            setDraftLength(50);
            setGrantOpen(false);
            setEditingPack(null);
          }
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
    if (admin) setManagementTab("calendar");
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
    if (admin) setManagementTab("lessons");
    requestAnimationFrame(() => lessonPanel?.scrollIntoView({ block: "nearest" }));
  }
  function createWindow(start, length) {
    setDraftStart(inputTime(start));
    setDraftLength(length);
    if (admin) setManagementTab("work");
    requestAnimationFrame(() => workForm?.scrollIntoView({ block: "center" }));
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
    setEditingPack({ id: p.id, action, value: action === "moves" ? p.moves : 0 });
  }
  function saveCorrection(event) {
    event.preventDefault();
    const edit = editingPack();
    if (!edit) return;
    const values = new FormData(event.currentTarget);
    const value = Number(values.get("value"));
    const reason = String(values.get("reason") || "").trim();
    if (!reason || !Number.isInteger(value) || (edit.action === "moves" && value < -1)) return;
    setEditingPack(null);
    void act(edit.action, {
      id: edit.id,
      reason,
      [edit.action === "moves" ? "moves" : "count"]: value,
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
        <div class="schedule-people">
          {role !== "teacher" && <label class="teacher-picker"><span>Преподаватель</span>{picker("teacher", t, setT)}</label>}
          {!student && <label class="student-picker"><span>Ученик</span>{picker("student", s, setS)}</label>}
        </div>
        <Show when={data()} fallback={<p class="schedule-loading" role="status">{error() ? "Не удалось загрузить расписание" : "Загрузка расписания…"}</p>}>
          <Show when={admin}>
            <section class={["schedule-person-card", { "role-student": !!s(), "role-teacher": !s() && !!t(), "role-admin": !s() && !t() }]}>
              <div class="schedule-person-details">
                <span class="schedule-person-avatar" aria-hidden="true">{initials(s() ? name(s()) : t() ? name(t()) : "Школа")}</span>
                <div class="schedule-person-text">
                  <small>{s() ? "Ученик" : t() ? "Преподаватель" : "Администрирование"}</small>
                  <h2>{s() ? name(s()) || "Ученик" : t() ? name(t()) || "Преподаватель" : "Вся школа"}</h2>
                  <Show when={s()}>
                    <p>Доступно уроков: <b>{data().packs.reduce((total, pack) => total + pack.available, 0)}</b> · в резерве: {data().packs.reduce((total, pack) => total + pack.reserved, 0)}</p>
                  </Show>
                  <Show when={!s() && !t()}><p>Выберите преподавателя для настройки рабочих часов или ученика для управления абонементом.</p></Show>
                </div>
              </div>
              <nav class="schedule-management-tabs" aria-label="Разделы расписания">
                <button type="button" aria-pressed={managementTab() === "calendar"} onClick={() => setManagementTab("calendar")}>Календарь</button>
                <button type="button" aria-pressed={managementTab() === "lessons"} onClick={() => setManagementTab("lessons")}>Занятия</button>
                <Show when={t()}>
                <button type="button" aria-pressed={managementTab() === "work"} onClick={() => setManagementTab("work")}>Рабочее время</button>
                </Show>
                <Show when={s()}><button type="button" aria-pressed={managementTab() === "balance"} onClick={() => setManagementTab("balance")}>Баланс и абонементы</button></Show>
                <button type="button" aria-pressed={managementTab() === "policy"} onClick={() => setManagementTab("policy")}>{s() ? "Правила ученика" : "Правила школы"}</button>
                <button type="button" aria-pressed={managementTab() === "history"} onClick={() => setManagementTab("history")}>История</button>
              </nav>
            </section>
          </Show>
          <Show when={admin && !!s() && managementTab() === "balance"}>
            <section class="schedule-panel schedule-balance">
              <div class="schedule-panel-heading">
                <div><h2>Абонементы</h2><small>Управление балансом · {name(s())}</small></div>
                <button type="button" class="schedule-primary" onClick={() => setGrantOpen(!grantOpen())}><IconPlus size={16}/> Начислить уроки</button>
              </div>
              <div class="schedule-pack-grid">
                <For each={data().packs} fallback={<p>Абонементов пока нет. Начислите первые уроки.</p>}>
                  {(p) => <article class="schedule-pack-card">
                    <div class="schedule-pack-header"><b>Абонемент №{p.id}</b><small>{p.minutes} мин / урок</small></div>
                    <div class="schedule-pack-value"><strong>{p.available}</strong><span>доступно уроков</span></div>
                    <div class="schedule-pack-metrics"><span>В резерве: <b>{p.reserved}</b></span><span>Проведено: <b>{p.used}</b></span><span>Переносы: <b>{limit(p.moves)}</b></span></div>
                    <div class="schedule-pack-actions">
                      <button type="button" onClick={() => correction(p, "adjust")}>Изменить остаток</button>
                      <button type="button" onClick={() => correction(p, "moves")}>Лимит переносов</button>
                    </div>
                    <Show when={editingPack()?.id === p.id}>
                      <form class="schedule-inline-form" onSubmit={saveCorrection}>
                        <label>{editingPack().action === "moves" ? "Новый лимит (−1 — без ограничений)" : "Добавить или списать уроки (+/−)"}
                          <input name="value" type="number" step="1" min={editingPack().action === "moves" ? "-1" : undefined} value={editingPack().value} required/>
                        </label>
                        <label>Причина изменения<input name="reason" type="text" placeholder="Например, перерасчёт" required/></label>
                        <div class="schedule-inline-actions"><button type="submit" class="schedule-primary">Сохранить</button><button type="button" onClick={() => setEditingPack(null)}>Отмена</button></div>
                      </form>
                    </Show>
                  </article>}
                </For>
              </div>
              <Show when={grantOpen()}>
                <form class="schedule-grant-form" onSubmit={(event) => {
                  event.preventDefault();
                  const fields = new FormData(event.currentTarget);
                  void act("grant", {
                    count: +fields.get("count"),
                    moves: fields.get("moves") === "" ? null : +fields.get("moves"),
                  });
                  setGrantOpen(false);
                }}>
                  <h3>Начисление уроков</h3>
                  <label>Количество уроков <input name="count" type="number" min="1" step="1" required/></label>
                  <label>Лимит переносов
                    <select name="moves" defaultValue="">
                      <option value="">По правилам ученика</option>
                      <option value="-1">Без ограничений</option>
                      <option value="0">Без переносов</option>
                      <option value="1">1 перенос</option>
                      <option value="2">2 переноса</option>
                      <option value="3">3 переноса</option>
                      <option value="4">4 переноса</option>
                    </select>
                  </label>
                  <div class="schedule-inline-actions"><button type="submit" class="schedule-primary">Начислить · {minutes()} мин</button><button type="button" onClick={() => setGrantOpen(false)}>Отмена</button></div>
                </form>
              </Show>
            </section>
          </Show>
          <Show when={admin && managementTab() === "policy"}>
            <section class="schedule-panel schedule-policy-panel">
              <div class="schedule-panel-heading"><div><h2>{s() ? "Правила ученика" : "Правила школы"}</h2></div></div>
              <form onSubmit={(event) => {
                event.preventDefault();
                const fields = new FormData(event.currentTarget);
                void act("policy", { settings: {
                  ...Object.fromEntries(fields),
                  cancel: fields.has("cancel"), push: fields.has("push"),
                  telegram: fields.has("telegram"), max: fields.has("max"),
                } });
              }}>
                <div class="schedule-policy-grid">
                  <For each={policyFields}>
                    {(field) => <label class="schedule-policy-field">
                      <span><b>{field.title}</b><small>{field.hint}</small></span>
                      <select name={field.key} value={String(data().settings[field.key] ?? field.options[0][0])}>
                        <For each={field.options}>{([value, text]) => <option value={value}>{text}</option>}</For>
                        <Show when={!field.options.some(([value]) => value === Number(data().settings[field.key]))}>
                          <option value={data().settings[field.key]}>Текущее значение: {data().settings[field.key]} мин</option>
                        </Show>
                      </select>
                    </label>}
                  </For>
                </div>
                <div class="schedule-policy-switches">
                  <label><input name="cancel" type="checkbox" checked={data().settings.cancel}/> Самостоятельная отмена</label>
                  <label><input name="push" type="checkbox" checked={data().settings.push}/> Web Push</label>
                  <label><input name="telegram" type="checkbox" checked={data().settings.telegram}/> Telegram</label>
                  <label><input name="max" type="checkbox" checked={data().settings.max}/> MAX</label>
                </div>
                <button type="submit" class="schedule-primary">Сохранить правила</button>
              </form>
            </section>
          </Show>
          <Show when={!admin || ["calendar", "lessons", "work", "history"].includes(managementTab())}>
        <section class="schedule-toolbar">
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
          <Show when={!admin || (managementTab() === "calendar" && s() && t())}>
          <label>
            Длительность, мин{" "}
            <input
              type="number"
              min="1"
              max="1440"
              value={minutes()}
              onChange={(e) => { if (e.currentTarget.validity.valid && +e.currentTarget.value >= 1) setMinutes(+e.currentTarget.value); }}
            />
          </label>
          </Show>
        </section>
          </Show>
          <Show when={!admin || managementTab() === "calendar"}>
          <Show when={moving()}>
            <section class="schedule-moving">
              Перенос с {local(moving().start)} · выберите свободное время
              <button onClick={() => setMoving(null)}>Выйти из переноса</button>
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
          </Show>
          <Show when={!admin || managementTab() === "lessons"}>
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
          <Show when={s() && !admin}>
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
          </Show>
          <Show when={!admin || managementTab() === "work"}>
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
          </Show>
          {admin && managementTab() === "history" && (
            <>
              <details open class="schedule-panel">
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
