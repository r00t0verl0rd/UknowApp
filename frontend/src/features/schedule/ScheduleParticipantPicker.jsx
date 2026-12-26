import { For, createMemo, createSignal } from "solid-js";
import { IconSearch as Search } from "../../shared/components/Icons.jsx";
import { persistentViewValue, savePersistentViewValue } from "../../shared/services/viewSession.js";
import { entryId } from "./calendarDates.js";

const participantOrder = new Intl.Collator("ru", { sensitivity: "base" });
const roles = [["student", "Ученики"], ["teacher", "Учителя"]];

export default function ScheduleParticipantPicker(options) {
  const props = options.config;
  const searchKey = "schedule." + props.viewKey + ".search";
  const [participantSearch, setParticipantSearch] = createSignal(persistentViewValue(props.viewAccountKey, searchKey, ""));
  const participants = createMemo(() => (props.people?.() ?? []).slice().sort((a, b) =>
    participantOrder.compare(a.full_name, b.full_name) || String(a.id).localeCompare(String(b.id))));
  const groups = createMemo(() => {
    const query = participantSearch().trim().toLocaleLowerCase("ru");
    const visible = participants().filter(person => String(person.full_name || "").toLocaleLowerCase("ru").includes(query));
    return roles.map(([role, label]) => ({ role, label, people: visible.filter(person => person.role === role) }))
      .filter(group => group.people.length);
  });
  return (
    <div class="workspace-panel schedule-participant-picker" data-view-anchor={`schedule-participant:${props.viewKey}`}>
      <div class="workspace-control-row schedule-participant-toolbar">
        <label class="search workspace-search ui-toolbar-control">
          <Search aria-hidden="true" />
          <input type="search" aria-label="Поиск участника по имени"
            aria-controls={`schedule-participant-list-${props.viewKey}`}
            placeholder="Поиск по имени" value={participantSearch()}
            onInput={event => {
              const value = event.currentTarget.value;
              setParticipantSearch(value);
              savePersistentViewValue(props.viewAccountKey, searchKey, value);
            }} />
        </label>
        {options.action}
      </div>
      <div class="schedule-participant-body">
        <div id={`schedule-participant-list-${props.viewKey}`} class="schedule-participant-results"
          role="group" aria-label="Список участников">
          <For each={groups()} keyed={group => group.role}>
            {group => (
              <div class="schedule-participant-group" data-role={group().role} role="group" aria-label={group().label}>
                <For each={group().people} keyed={entryId}>
                  {participant => {
                    const selected = () => options.selectedParticipantId() === String(participant().id);
                    const pending = () => options.pendingParticipantId?.() === String(participant().id);
                    return (
                      <button type="button" class={`schedule-participant-option${selected() ? " is-selected" : ""}${pending() ? " is-pending" : ""}`}
                        aria-pressed={String(selected())} aria-busy={pending() ? "true" : undefined} disabled={options.busy()}
                        onClick={() => options.chooseParticipant(participant())}>
                        <span class="schedule-participant-name">{participant().full_name}</span>
                        {selected() && <span class="schedule-participant-check" aria-hidden="true">✓</span>}
                        {pending() && <span class="schedule-participant-pending" aria-hidden="true" />}
                      </button>
                    );
                  }}
                </For>
              </div>
            )}
          </For>
          {groups().length === 0 && (
            <p class="schedule-participant-empty" role="status">
              {participants().length === 0 ? "Участников пока нет." : "Ничего не найдено."}
            </p>
          )}
        </div>
        {options.balance}
      </div>
    </div>
  );
}
