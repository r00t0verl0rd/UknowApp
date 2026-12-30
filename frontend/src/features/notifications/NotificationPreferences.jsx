import { For, Show, createSignal, createEffect, createMemo } from "solid-js";
import { activeViewAccount, readViewSnapshot, saveViewSnapshot } from "../../shared/services/viewPreferenceSync.js";
import { equalJson } from "../../shared/services/snapshotRows.js";
import { request } from "../../shared/services/api.js";
import Button from "../../shared/components/Button.jsx";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import CountBadge from "../../shared/components/CountBadge.jsx";
import ToolbarSelect from "../../shared/components/ToolbarSelect.jsx";
import { IconSearch as Search } from "../../shared/components/Icons.jsx";

const topics = [
  { title: "Чаты", keys: ["chat"] },
  { title: "Уроки", keys: ["reminder", "booking", "change", "balance"] },
];
const labels = {
  chat: "Сообщения в чатах",
  reminder: "Напоминания об уроках",
  booking: "Запись на урок",
  change: "Перенос или отмена урока",
  balance: "Изменение баланса уроков",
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

const participantRoles = [["student", "Ученики"], ["teacher", "Преподаватели"]];

export function ParticipantFilter(props) {
  const [query, setQuery] = createSignal("");
  const outgoing = () => props.name === "lesson_recipients";
  const audienceLabels = () => outgoing() ? ["Всем участникам", "Только ученикам", "Только учителям", "Выбранным участникам"] : ["Всех участников", "Только учеников", "Только учителей", "Выбранных участников"];
  const groups = createMemo(() => {
    const term = query().trim().toLocaleLowerCase("ru");
    const grouped = { student: [], teacher: [] };
    for (const person of props.people) {
      if (person.full_name.toLocaleLowerCase("ru").includes(term)) grouped[person.role]?.push(person);
    }
    return participantRoles.map(([role, label]) => ({ role, label, people: grouped[role] }))
      .filter(group => group.people.length);
  });
  const selected = () => props.value.participant_ids ?? null;
  const selectedIds = createMemo(() => new Set(selected() || []));
  const selectedCount = () => selected() === null ? undefined : props.people.filter(person => selectedIds().has(person.id)).length;
  const roleIds = role => props.people.filter(person => person.role === role).map(person => person.id);
  const allInRole = role => roleIds(role).every(id => selectedIds().has(id));
  const someInRole = role => roleIds(role).some(id => selectedIds().has(id));
  const toggleRole = role => {
    const ids = new Set(selected() || []);
    const remove = allInRole(role);
    for (const id of roleIds(role)) {
      if (remove) ids.delete(id);
      else ids.add(id);
    }
    props.save({ participant_ids: [...ids] });
  };
  const choose = id => {
    const ids = selected() || [];
    props.save({ participant_ids: ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id] });
  };
  return <div class="workspace-notification-options workspace-participant-filter">
    <ToolbarSelect name={props.name} aria-label={"Участники: " + props.label} disabled={props.busy}
      value={selected() === null ? (props.audience || "all") : "selected"} count={selectedCount()}
      onChange={event => props.onModeChange ? props.onModeChange(event.currentTarget.value) : props.save({ participant_ids: event.currentTarget.value === "all" ? null : [] })}>
      <option value="all">{audienceLabels()[0]}</option>
      <Show when={props.onModeChange}><option value="student">{audienceLabels()[1]}</option><option value="teacher">{audienceLabels()[2]}</option></Show>
      <option value="selected" label={audienceLabels()[3]}>
        {audienceLabels()[3]} <CountBadge value={selectedCount()} label="выбрано" />
      </option>
    </ToolbarSelect>
    <DisclosurePanel open={selected() !== null} instant>
      <div class="workspace-timezone-choices workspace-participant-choices">
        <label class="search workspace-search ui-toolbar-control">
          <Search aria-hidden="true" />
          <input type="search" disabled={props.busy} value={query()} onInput={event => setQuery(event.currentTarget.value)}
            placeholder="Поиск по имени" aria-label={"Поиск: " + props.label} />
        </label>
        <div class="workspace-timezone-results" role="group" aria-label={"Выбор участников: " + props.label}>
          <For each={selected() !== null ? groups() : []} keyed={group => group.role}>{group =>
            <div class="workspace-notification-group" data-role={group().role} role="group" aria-label={group().label}>
              <div class="workspace-notification-group-title">{group().label}</div>
              <label class="ui-checkbox-row">
                <input type="checkbox" aria-label={"Выбрать всех: " + group().label}
                  checked={allInRole(group().role)}
                  prop:indeterminate={someInRole(group().role) && !allInRole(group().role)}
                  disabled={props.busy} onChange={() => toggleRole(group().role)} />
              </label>
              <For each={group().people} keyed={person => person.id}>{person =>
                <label class="ui-checkbox-row">
                  <input type="checkbox" checked={selectedIds().has(person().id)}
                    disabled={props.busy} onChange={() => choose(person().id)} />
                  {person().full_name}
                </label>
              }</For>
            </div>
          }</For>
          <Show when={!groups().length}><p class="workspace-timezone-empty" role="status">Ничего не найдено</p></Show>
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
  const withSetting = (source, category, value) =>
    ({ ...source, categories: { ...source.categories, [category]: value } });
  const save = (category, patch) => {
    if (incomingDisabled() || !data()) return;
    const current = session;
    const { key } = current;
    const keys = category === "lessons" ? ["booking", "change"] : [category];
    const previous = data().categories[keys[0]];
    const next = { ...previous, ...patch };
    if (keys.every(key => equalJson(data().categories[key], next))) return;
    const revision = (current.revisions.get(category) || 0) + 1;
    current.revisions.set(category, revision);
    const latest = () => current.active && current.revisions.get(category) === revision;
    const update = values => setData(source => keys.reduce((result, key) =>
      equalJson(result.categories[key], values[key]) ? result : withSetting(result, key, values[key]), source));
    setError("");
    update(Object.fromEntries(keys.map(key => [key, next])));

    // Keep edits interactive while serializing server writes in user order.
    const task = Promise.resolve(pendingWrites.get(key)).then(async () => {
      if (current.active ? account() !== key : activeViewAccount() !== key) return;
      try {
        const value = await request(endpoint + "/" + category, {
          method: "PUT", body: JSON.stringify(next),
        });
        const values = category === "lessons" ? value : { [category]: value };
        current.confirmed = keys.reduce((result, key) => withSetting(result, key, values[key]), current.confirmed);
        saveViewSnapshot(key, endpoint, { ...current.confirmed, participants: [] });
        if (latest()) update(values);
      } catch (err) {
        if (latest()) {
          update(current.confirmed.categories);
          setError(err.message);
        }
      }
    });
    pendingWrites.set(key, task);
    void task.finally(() => {
      if (pendingWrites.get(key) === task) pendingWrites.delete(key);
    });
  };
  const combined = () => props.role === "admin" &&
    ["booking", "change"].every(key => Object.hasOwn(data()?.categories || {}, key));
  const lessonKeys = ["booking", "change"];
  const lessonEnabled = () => props.deviceEnabled && lessonKeys.some(key => data().categories[key].enabled);
  const lessonAudience = () => {
    const values = lessonKeys.map(key => data().categories[key]);
    const active = values.filter(value => value.enabled);
    const relevant = active.length ? active : values;
    const roles = relevant.map(value => value.audience || "all");
    return roles.every(role => role === roles[0]) ? roles[0] : "all";
  };
  const lessonParticipants = () => {
    const values = lessonKeys.map(key => data().categories[key]);
    const active = values.filter(value => value.enabled);
    const relevant = active.length ? active : values;
    if (relevant.some(value => value.audience && value.audience !== "all")) {
      if (relevant.every(value => value.audience === lessonAudience())) return null;
      if (relevant.some(value => (!value.audience || value.audience === "all") && value.participant_ids == null)) return null;
      if (new Set(relevant.map(value => value.audience).filter(role => role && role !== "all")).size === 2) return null;
      return [...new Set(relevant.flatMap(value => value.audience && value.audience !== "all" ? data().participants.filter(person => person.role === value.audience).map(person => person.id) : value.participant_ids || []))];
    }
    return relevant.some(value => value.participant_ids == null) ? null :
      [...new Set(relevant.flatMap(value => value.participant_ids))];
  };
  const saveLesson = patch => save("lessons", patch);
  return <DisclosurePanel open={props.deviceEnabled}>
    <Show when={data()} fallback={<p role="status">{error() ? "Не удалось загрузить уведомления." : "Загрузка уведомлений…"}</p>}>
      <div class="settings-incoming" role="group" aria-label="Входящие уведомления">
        <For each={topics}>{topic => {
          const categories = createMemo(() => topic.keys.filter(key => Object.hasOwn(data().categories, key) && !(combined() && key === "change")));
          return <Show when={categories().length}>
            <div class="settings-notification-list" data-role={props.role} role="group" aria-label={topic.title}>
              <div class="settings-device-copy">
                <h3 class="settings-zone-label">{topic.title}</h3>
              </div>
              <For each={categories()}>{category => {
                if (combined() && category === "booking") return <div class="workspace-settings-row">
                  <div class="settings-device-copy"><strong>Запись, перенос и отмена уроков</strong></div>
                  <Button class="push-toggle" aria-label="Запись, перенос и отмена уроков" aria-pressed={String(Boolean(lessonEnabled()))}
                    disabled={incomingDisabled()} onClick={() => saveLesson({ enabled: !lessonEnabled(), participant_ids: lessonParticipants(), audience: lessonAudience() })}>
                    {lessonEnabled() ? "Включено" : "Выключено"}
                  </Button>
                  <div class="workspace-notification-options">
                    <DisclosurePanel open={lessonEnabled()} instant>
                      <ParticipantFilter label="Запись, перенос и отмена уроков" people={data().participants}
                        audience={lessonAudience()} onModeChange={mode => saveLesson({ audience: mode === "selected" ? "all" : mode, participant_ids: mode === "selected" ? [] : null, enabled: true })}
                        value={{ participant_ids: lessonParticipants() }} busy={incomingDisabled() || !lessonEnabled()}
                        save={patch => saveLesson({ ...patch, audience: "all", enabled: true })} />
                    </DisclosurePanel>
                  </div>
                </div>;
                const value = () => data().categories[category];
                const enabled = () => props.deviceEnabled && value().enabled;
                return <div class="workspace-settings-row">
                  <div class="settings-device-copy">
                    <strong>{labels[category]}</strong>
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
          </Show>;
        }}</For>
      </div>
    </Show>
    <Show when={error()}><p role="alert">{error()} <Button size="small" onClick={() => setRetry(value => value + 1)}>Обновить</Button></p></Show>
  </DisclosurePanel>;
}
