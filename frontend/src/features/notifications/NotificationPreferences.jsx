import { For, Show, createSignal, createEffect, createMemo } from "solid-js";
import { activeViewAccount, readViewSnapshot, saveViewSnapshot } from "../../shared/services/viewPreferenceSync.js";
import { equalJson } from "../../shared/services/snapshotRows.js";
import { request } from "../../shared/services/api.js";
import Button from "../../shared/components/Button.jsx";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import ToolbarSelect from "../../shared/components/ToolbarSelect.jsx";
import { IconSearch as Search } from "../../shared/components/Icons.jsx";

const labels = {
  chat: "Сообщения в чатах",
  reminder: "Напоминания об уроках",
  booking: "Запись на урок",
  change: "Перенос или отмена урока",
  balance: "Изменение баланса уроков",
};
const descriptions = {
  chat: "Общие и личные чаты",
  balance: "Начисления и корректировки",
};
const bookingDescriptions = {
  student: "Когда вас записали учитель или админ",
  teacher: "Когда ученик записался сам или его записал админ",
  admin: "Действия участников и других админов",
};
const changeDescriptions = {
  student: "Когда ваш урок изменили учитель или админ",
  teacher: "Когда урок изменили ученик или админ",
  admin: "Действия участников и других админов",
};
const minutes = [5, 10, 15, 20, 30, 45, 60, 120, 180, 240, 300, 360, 720, 1440];
function reminderLabel(minute) {
  if (minute < 120) return `За ${minute} мин.`;
  const hours = minute / 60;
  const unit = [2, 3, 4].includes(hours % 10) && ![12, 13, 14].includes(hours % 100) ? "часа" : "часов";
  return `За ${hours} ${unit}`;
}
const endpoint = "/api/push/preferences";
const pendingWrites = new Map();

function ParticipantFilter(props) {
  const [query, setQuery] = createSignal("");
  const filtered = createMemo(() => props.people.filter(person =>
    person.full_name.toLocaleLowerCase("ru").includes(query().trim().toLocaleLowerCase("ru"))));
  const selected = () => props.value.participant_ids;
  const choose = id => {
    const ids = selected() || [];
    props.save({ participant_ids: ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id] });
  };
  return <div class="workspace-notification-options">
    <ToolbarSelect aria-label={"Участники: " + props.label} disabled={props.busy}
      value={selected() === null ? "all" : "selected"} onChange={event => {
        props.save({ participant_ids: event.currentTarget.value === "all" ? null : [] });
      }}>
      <option value="all">Все участники</option>
      <option value="selected">Выбранные участники ({selected()?.length || 0})</option>
    </ToolbarSelect>
    <DisclosurePanel open={selected() !== null} instant>
      <div class="workspace-timezone-choices">
        <p class="notification-filter-hint" role="status">{selected()?.length
          ? "Пуши об уроках с любым из выбранных участников."
          : "Нет участников — нет пушей."}</p>
        <label class="search workspace-search ui-toolbar-control">
          <Search aria-hidden="true" />
          <input type="search" disabled={props.busy} value={query()} onInput={event => setQuery(event.currentTarget.value)}
            placeholder="Имя участника" aria-label={"Поиск: " + props.label} />
        </label>
        <div class="workspace-timezone-results" role="group" aria-label={"Выбор участников: " + props.label}>
          <For each={selected() !== null ? filtered() : []}>{person => <label class="workspace-notification-person">
            <input type="checkbox" checked={selected()?.includes(person.id) || false}
              disabled={props.busy} onChange={() => choose(person.id)} />
            <span>{person.full_name}<small>{person.role === "teacher" ? "Преподаватель" : "Ученик"}</small></span>
          </label>}</For>
          <Show when={!filtered().length}><p class="workspace-timezone-empty">Ничего не найдено</p></Show>
        </div>
      </div>
    </DisclosurePanel>
  </div>;
}

export default function NotificationPreferences(props) {
  const account = () => props.account;
  const [data, setData] = createSignal(readViewSnapshot(account(), endpoint));
  const [ready, setReady] = createSignal(false);
  let session;
  const [error, setError] = createSignal("");
  const [retry, setRetry] = createSignal(0);
  createEffect(() => [account(), retry()], ([key]) => {
    setReady(false);
    setData(readViewSnapshot(key, endpoint));
    const controller = new AbortController();
    const current = { key, active: true, revisions: new Map(), confirmed: null };
    session = current;
    setError("");
    Promise.resolve(pendingWrites.get(key)).then(() => {
      if (!current.active) return null;
      return request(endpoint, { signal: controller.signal });
    }).then(value => {
      if (controller.signal.aborted) return;
      if (!value?.categories || !Array.isArray(value.participants)) {
        throw new Error("Некорректные настройки уведомлений");
      }
      current.confirmed = value;
      setData(previous => equalJson(previous, value) ? previous : value);
      saveViewSnapshot(key, endpoint, { ...value, participants: [] });
      setReady(true);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => {
      current.active = false;
      controller.abort();
    };
  });
  const incomingDisabled = () => !ready() || !props.deviceEnabled;
  const settingFor = (source, category) => category === "lesson_recipients"
    ? { recipients: source.recipients } : source.categories[category];
  const withSetting = (source, category, value) => category === "lesson_recipients"
    ? { ...source, recipients: value.recipients }
    : { ...source, categories: { ...source.categories, [category]: value } };
  const save = (category, patch) => {
    const outgoing = category === "lesson_recipients";
    if (!ready() || !data() || (!outgoing && incomingDisabled())) return;
    const current = session;
    const { key } = current;
    const previous = settingFor(data(), category);
    const next = { ...previous, ...patch };
    if (equalJson(previous, next)) return;
    const revision = (current.revisions.get(category) || 0) + 1;
    current.revisions.set(category, revision);
    const latest = () => current.active && current.revisions.get(category) === revision;
    const update = value => setData(source => equalJson(settingFor(source, category), value)
      ? source : withSetting(source, category, value));
    setError("");
    update(next);

    // Keep edits interactive while serializing server writes in user order.
    const task = Promise.resolve(pendingWrites.get(key)).then(async () => {
      if (current.active ? account() !== key : activeViewAccount() !== key) return;
      try {
        const value = await request(endpoint + "/" + category, {
          method: "PUT", body: JSON.stringify(next),
        });
        current.confirmed = withSetting(current.confirmed, category, value);
        saveViewSnapshot(key, endpoint, { ...current.confirmed, participants: [] });
        if (latest()) update(value);
      } catch (err) {
        if (latest()) {
          update(settingFor(current.confirmed, category));
          setError(err.message);
        }
      }
    });
    pendingWrites.set(key, task);
    void task.finally(() => {
      if (pendingWrites.get(key) === task) pendingWrites.delete(key);
    });
  };
  return <>
    <Show when={data()} fallback={<p role="status">{error() ? "Не удалось загрузить уведомления." : "Загрузка уведомлений…"}</p>}>
      <Show when={data().recipients}>
        <div class="workspace-settings-row settings-outgoing">
          <div class="settings-device-copy">
            <strong id="lesson-recipients">Кому отправлять пуши</strong>
            <p>При записи, переносе и отмене. У получателей должны быть включены пуши этой категории.</p>
          </div>
          <ToolbarSelect aria-labelledby="lesson-recipients" disabled={!ready()} value={data().recipients}
            onChange={event => save("lesson_recipients", { recipients: event.currentTarget.value })}>
            <option value="student">Ученику</option>
            <option value="teacher">Учителю</option>
            <option value="both">Обоим</option>
          </ToolbarSelect>
        </div>
      </Show>
      <div class="settings-notification-list" role="group" aria-label="Входящие уведомления">
        <h3 class="settings-zone-label">Входящие пуши</h3>
        <For each={Object.keys(labels).filter(category => Object.hasOwn(data().categories, category))}>{category => {
          const value = () => data().categories[category];
          const enabled = () => props.deviceEnabled && value().enabled;
          const description = () => category === "booking" ? bookingDescriptions[props.role]
            : category === "change" ? changeDescriptions[props.role] : descriptions[category];
          return <div class="workspace-settings-row">
            <div class="settings-device-copy">
              <strong>{labels[category]}</strong>
              <Show when={description()}><p>{description()}</p></Show>
            </div>
            <Button class="push-toggle" aria-label={labels[category]} aria-pressed={String(Boolean(enabled()))}
              disabled={incomingDisabled()} onClick={() => save(category, { enabled: !value().enabled })}>
              {enabled() ? "Включено" : "Выключено"}
            </Button>
            <Show when={Object.hasOwn(value(), "minutes")}>
              <div class="workspace-notification-options">
                <DisclosurePanel open={enabled()} instant>
                  <ToolbarSelect aria-label="За сколько напоминать" disabled={incomingDisabled() || !enabled()}
                    value={String(value().minutes)} onChange={event => save(category, { minutes: Number(event.currentTarget.value) })}>
                    <For each={minutes}>{minute => <option value={minute}>{reminderLabel(minute)}</option>}</For>
                  </ToolbarSelect>
                </DisclosurePanel>
              </div>
            </Show>
            <Show when={Object.hasOwn(value(), "participant_ids")}>
              <div class="workspace-notification-options">
                <DisclosurePanel open={enabled()} instant>
                  <ParticipantFilter label={labels[category]} people={data().participants} value={value()} busy={incomingDisabled() || !enabled()}
                    save={patch => save(category, patch)} />
                </DisclosurePanel>
              </div>
            </Show>
          </div>;
        }}</For>
      </div>
    </Show>
    <Show when={error()}><p role="alert">{error()} <Button size="small" onClick={() => setRetry(value => value + 1)}>Обновить</Button></p></Show>
  </>;
}
