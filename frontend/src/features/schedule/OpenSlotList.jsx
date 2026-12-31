import { createMemo, For, Show } from "solid-js";
import { formatZoned } from "../../shared/services/timezone.js";
import { calendarDateKey, weekDays } from "./calendarDates.js";

export default function OpenSlotList(props) {
  const openSlotDays = createMemo(() => {
    const days = new Map();
    const today = calendarDateKey(new Date());
    let lastMonth;
    for (const slot of props.slots) {
      const key = calendarDateKey(slot.starts_at);
      if (!days.has(key)) {
        const date = new Date(key + "T00:00:00Z");
        const weekday = date.getUTCDay();
        const month = key.slice(0, 7);
        days.set(key, {
          key, shortLabel: `${weekDays[weekday]} ${date.getUTCDate()}`,
          label: formatZoned(slot.starts_at, {
            weekday: "long", day: "numeric", month: "long",
            ...(key.slice(0, 4) !== today.slice(0, 4) ? { year: "numeric" } : {}),
          }),
          monthLabel: month !== lastMonth ? formatZoned(slot.starts_at, { month: "long", year: "numeric" }) : "",
          isWeekend: weekday === 0 || weekday === 6,
          isToday: key === today, slots: [],
        });
        lastMonth = month;
      }
      days.get(key).slots.push({ slot, time: formatZoned(slot.starts_at, { hour: "2-digit", minute: "2-digit" }) });
    }
    return [...days.values()];
  });
  const multipleTeachers = createMemo(() => props.showTeachers && new Set(props.slots.map(slot => slot.teacher_id)).size > 1);
  return (
    <div class={["schedule-open-slots", { "has-teachers": multipleTeachers() }]}>
      <For each={openSlotDays()} fallback={<p class="schedule-open-slots-hint">Нет свободных слотов</p>}>
        {day => <section class="schedule-open-slot-day" aria-label={day.label}>
          <Show when={day.monthLabel}><span class="schedule-open-slot-month">{day.monthLabel}</span></Show>
          <h3 class={["schedule-open-slot-date", { "is-weekend": day.isWeekend }]}
            aria-current={day.isToday ? "date" : undefined} aria-label={day.label}>{day.shortLabel}</h3>
          <ul>
            <For each={day.slots}>
              {({ slot, time }) => <li><button type="button" class="schedule-open-slot"
                aria-label={day.label + " " + time + (slot.teacher_name ? " · " + slot.teacher_name : "")}
                aria-pressed={props.isSelected ? String(props.isSelected(slot)) : undefined}
                disabled={!props.canSelect(slot)} onClick={() => props.onSelect(slot)}>
                <time datetime={slot.starts_at}><strong>{time}</strong></time>
                <Show when={multipleTeachers() && slot.teacher_name}>
                  <span class="schedule-open-slot-teacher">{slot.teacher_name}</span>
                </Show>
              </button></li>}
            </For>
          </ul>
        </section>}
      </For>
    </div>
  );
}
