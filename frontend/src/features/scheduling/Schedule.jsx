import { createMemo, createSignal, createEffect, For, Show } from "solid-js";
import Modal from "../../shared/components/Modal.jsx";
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
const date = (d) =>
  new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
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
  const [day, setDay] = createSignal(date(new Date())),
    [days, setDays] = createSignal(7);
  const [minutes, setMinutes] = createSignal(50),
    [data, setData] = createSignal(null);
  const [error, setError] = createSignal(""),
    [moving, setMoving] = createSignal(null),
    [busy, setBusy] = createSignal(false);
  const [search, setSearch] = createSignal("");
  const names = createMemo(() => new Map(school().users.map(u => [u.id, u.name])));
  const admins = createMemo(() => new Map(school().admins.map(a => [a.id, a])));
  const name = (i) => names().get(i);
  const adminName = (i) => {
    const a = admins().get(i);
    return a ? a.name + " #A" + a.number : name(i) || "Система";
  };
  let version = 0;
  function range(n) {
    const d = new Date(day() + "T00:00");
    d.setDate(d.getDate() + n);
    return d;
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
        setData(result);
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
      return subscribePanelEvents((e) => {
        if (JSON.parse(e.data).action === "schedule") void refresh();
      });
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
        aria-label={kind === "teacher" ? "Преподаватель" : "Ученик"}
        onChange={(e) => {
          setMoving(null);
          set(+e.currentTarget.value);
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
    <Modal class="schedule" onClose={props.close}>
      <header>
        <h2>Расписание</h2>
        <button onClick={props.close}>Закрыть</button>
      </header>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <fieldset disabled={busy()}>
        <section>
          {role !== "teacher" && picker("teacher", t, setT)}
          {!student && picker("student", s, setS)}
          <button onClick={() => setDay(date(range(-days())))}>←</button>
          <input
            type="date"
            value={day()}
            onChange={(e) => setDay(e.currentTarget.value)}
          />
          <button onClick={() => setDay(date(range(days())))}>→</button>
          <button onClick={() => setDays(days() === 7 ? 1 : 7)}>
            {days() === 7 ? "Неделя" : "День"}
          </button>
          <label>
            Минут{" "}
            <input
              type="number"
              min="1"
              max="1440"
              value={minutes()}
              onChange={(e) => setMinutes(+e.currentTarget.value)}
            />
          </label>
        </section>
        <Show when={data()}>
          <Show when={s()}>
            <h3>Баланс · {name(s())}</h3>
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
          </Show>
          <Show when={moving()}>
            <section>
              Перенос с {local(moving().start)} · остаток{" "}
              {limit(data().packs.find((p) => p.id === moving().pack)?.moves)} ·
              выберите время ниже
              <button onClick={() => setMoving(null)}>Выйти из переноса</button>
            </section>
          </Show>
          <h3>Занятия</h3>
          <For
            each={data().lessons}
            fallback={<p>За этот период занятий нет</p>}
          >
            {(l) => (
              <section>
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
                  {l.start > Date.now() / 1000 && (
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
              </section>
            )}
          </For>
          <Show when={s() && t()}>
            <h3>Свободное время</h3>
            <section class="slots">
              <For each={data().slots} fallback="Нет свободного времени">
                {(x) => <button onClick={() => slot(x)}>{local(x)}</button>}
              </For>
            </section>
          </Show>
          <Show when={!student && t()}>
            <h3>Рабочее время</h3>
            <form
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
              <input required name="start" type="datetime-local" />
              <label>
                Минут{" "}
                <input
                  required
                  type="number"
                  min="1"
                  max="1440"
                  name="length"
                  value={minutes()}
                />
              </label>
              <label>
                <input name="weekly" type="checkbox" /> Еженедельно
              </label>
              <button>Добавить</button>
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
                  <button onClick={() => act("stop", { id: r.id })}>
                    Завершить правило
                  </button>
                </section>
              )}
            </For>
          </Show>
          {admin && (
            <>
              <details>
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
              <details>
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
              <details>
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
    </Modal>
  );
}
