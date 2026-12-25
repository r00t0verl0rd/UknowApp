import { For, createMemo, createSignal } from "solid-js";
import { IconSearch as Search } from "../../shared/components/Icons.jsx";
import { entryId } from "./calendarDates.js";

const participantOrder = new Intl.Collator("ru", { sensitivity: "base" });

export default function ScheduleParticipantPicker(options) {
  const props = options.config;
  const [participantSearch, setParticipantSearch] = createSignal("");
  const participants = createMemo(() => (props.people?.() ?? []).slice().sort((a, b) =>
    participantOrder.compare(a.full_name, b.full_name) || String(a.id).localeCompare(String(b.id))));
  const searchableParticipants = createMemo(() => participants().map((participant) => ({
    participant,
    name: String(participant.full_name || "").toLocaleLowerCase("ru"),
  })));
  const visibleParticipants = createMemo(() => {
    const query = participantSearch().trim().toLocaleLowerCase("ru");
    if (!query) return participants();
    return searchableParticipants().filter(({ name }) => name.includes(query)).map(({ participant }) => participant);
  });
  return (
    <div class="participant-panel schedule-participant-picker" data-view-anchor={`schedule-participant:${props.viewKey}`}>
      <label class="search">
        <Search aria-hidden="true" />
        <input
          type="search"
          aria-label={`Поиск ${props.roleLabel} по имени`}
          aria-controls={`schedule-participant-list-${props.viewKey}`}
          placeholder="Поиск по имени"
          value={participantSearch()}
          onInput={(event) => setParticipantSearch(event.currentTarget.value)}
        />
      </label>
      <div
        id={`schedule-participant-list-${props.viewKey}`}
        class="schedule-participant-results"
        role="group"
        aria-label={`Список: ${props.roleLabel}`}
      >
        <For each={visibleParticipants()} keyed={entryId}>
          {(participant) => {
            const selected = () => options.selectedParticipantId() === String(participant().id);
            return (
              <button
                type="button"
                class={`schedule-participant-option ${props.role}${selected() ? " is-selected" : ""}`}
                aria-pressed={selected()}
                onClick={() => options.chooseParticipant(participant())}
              >
                <span class="schedule-participant-name">{participant().full_name}</span>
                {selected() && <span class="role-tag success" aria-hidden="true">Выбран</span>}
              </button>
            );
          }}
        </For>
        {visibleParticipants().length === 0 && (
          <p class="schedule-participant-empty" role="status">
            {participants().length === 0 ? "Участников пока нет." : "Ничего не найдено."}
          </p>
        )}
      </div>
    </div>
  );
}
