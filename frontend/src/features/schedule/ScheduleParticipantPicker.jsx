import { For, createMemo, createSignal, createEffect } from "solid-js";
import { IconSearch as Search } from "../../shared/components/Icons.jsx";
import { persistentViewValue, savePersistentViewValue } from "../../shared/services/viewSession.js";
import { entryId } from "./calendarDates.js";
import FitText from "../../shared/components/FitText.jsx";

const participantOrder = new Intl.Collator("ru", { sensitivity: "base" });
const roles = [["student", "Ученики"], ["teacher", "Учителя"]];

export default function ScheduleParticipantPicker(options) {
  const props = options.config;
  const searchKey = "schedule." + props.viewKey + ".search";
  const [participantSearch, setParticipantSearch] = createSignal(persistentViewValue(props.viewAccountKey, searchKey, ""));
  const participants = createMemo(() => (props.people?.() ?? []).slice().sort((a, b) =>
    participantOrder.compare(a.full_name, b.full_name) || String(a.id).localeCompare(String(b.id))));
  const directory = createMemo(() => participants().map(person => ({
    person, name: person.full_name.toLocaleLowerCase("ru"),
  })));
  let results;
  createEffect(() => options.participantJump?.(), jump => {
    if (!jump) return;
    setParticipantSearch("");
    savePersistentViewValue(props.viewAccountKey, searchKey, "");
    requestAnimationFrame(() => {
      const button = [...(results?.querySelectorAll("[data-participant-id]") ?? [])]
        .find(element => element.dataset.participantId === jump.id);
      if (button) {
        const rect = button.getBoundingClientRect();
        const bounds = results.getBoundingClientRect();
        results.scrollTop += rect.top - bounds.top - (results.clientHeight - rect.height) / 2;
      }
    });
  });
  const groups = createMemo(() => {
    const query = participantSearch().trim().toLocaleLowerCase("ru");
    const grouped = { student: [], teacher: [] };
    for (const { person, name } of directory()) {
      if (!query || name.includes(query)) grouped[person.role]?.push(person);
    }
    return roles.map(([role, label]) => ({ role, label, people: grouped[role] }))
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
      <div class={`schedule-participant-body${options.balanceOpen?.() ? " is-balance-open" : ""}`}>
        <div id={`schedule-participant-list-${props.viewKey}`} class="schedule-participant-results" ref={element => { results = element; }}
          role="group" aria-label="Список участников">
          <For each={groups()} keyed={group => group.role}>
            {group => (
              <div class="schedule-participant-group" data-role={group().role} role="group" aria-label={group().label}>
                <For each={group().people} keyed={entryId}>
                  {participant => {
                    const selected = () => options.selectedParticipantId() === String(participant().id);
                    const pending = () => options.pendingParticipantId?.() === String(participant().id);
                    return (
                      <button type="button" data-participant-id={String(participant().id)} class={`schedule-participant-option${selected() ? " is-selected" : ""}`}
                        aria-pressed={String(selected())} aria-busy={pending() ? "true" : undefined}
                        onClick={() => options.chooseParticipant(participant())}>
                        <span class="schedule-participant-name"><FitText deferOffscreen text={participant().full_name}>{participant().full_name}</FitText></span>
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
