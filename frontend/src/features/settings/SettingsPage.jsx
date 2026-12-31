import { For, Repeat, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { IconBell as Bell, IconClock3 as Clock, IconSun as Sun, IconMoon as Moon,
  IconChevronDown as ChevronDown, IconCheck as Check, IconSearch as Search } from "../../shared/components/Icons.jsx";
import { normalizeMix } from "../../shared/state/settings/themeMixer.js";
import Button from "../../shared/components/Button.jsx";
import ToolbarSelect from "../../shared/components/ToolbarSelect.jsx";
import { request } from "../../shared/services/api.js";
import { subscribeScheduleUpdates } from "../schedule/scheduleEvents.js";
import { noticeOptions } from "../schedule/changeNotice.js";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import { timezone, saveTimezone, currentTimezoneClock, timezoneLabel, timezoneSummary, searchTimezones, timezoneCatalogReady, timezoneCatalogFailed, loadTimezoneCatalog } from "../../shared/services/timezone.js";
import { viewAccountKey } from "../../shared/services/viewSession.js";
import NotificationPreferences, { ParticipantFilter } from "../notifications/NotificationPreferences.jsx";
import "../../shared/styles/features/settings.scss";

// Seven-segment numerals for the mixer readout.
const segments = [
  "3,1 13,1 15,3 13,5 3,5 1,3",
  "14,5 16,3 18,5 18,12 16,14 14,12",
  "14,16 16,14 18,16 18,23 16,25 14,23",
  "3,23 13,23 15,25 13,27 3,27 1,25",
  "0,16 2,14 4,16 4,23 2,25 0,23",
  "0,5 2,3 4,5 4,12 2,14 0,12",
  "3,12 13,12 15,14 13,16 3,16 1,14"
];
const digitSegments = {
  "0":"012345", "1":"12", "2":"01643", "3":"01236", "4":"1256",
  "5":"02536", "6":"023456", "7":"012", "8":"0123456", "9":"012356", "-":"6"
};
function DigitalReadout(props) {
  const digits = createMemo(() => String(props.value));
  return <span class="theme-mixer-readout" aria-hidden="true">
    <svg viewBox={`0 0 ${digits().length * 22 - 4} 28`} style={{width:`${(digits().length * 22 - 4) / 28}em`}}>
      <Repeat count={digits().length}>{index =>
        <g transform={`translate(${index * 22} 0)`}>
          <For each={segments}>{(points, segment) =>
            <polygon points={points} class={digitSegments[digits()[index]]?.includes(String(segment())) ? "lit" : ""} />
          }</For>
        </g>
      }</Repeat>
    </svg>
    <small>{props.unit}</small>
  </span>;
}

// Sloped, softly curved faders with pointer and keyboard control.
function MixerRange(props) {
  const fraction = () => (props.value - props.min) / (props.max - props.min);
  const position = t => ({
    x: 16 + 208 * t,
    y: 83 - 62 * t + 8 * Math.sin(2 * Math.PI * t)
  });
  const point = () => position(fraction());
  const path = (end = 1) => Array.from({ length: 65 }, (_, i) => {
    const p = position(end * i / 64);
    return (i ? "L" : "M") + p.x + " " + p.y;
  }).join(" ");
  const set = value => {
    const next = Math.max(props.min, Math.min(props.max, Math.round(value)));
    if (next !== props.value) props.onInput(next);
  };
  let frame = null;
  let pending = null;
  const flushMove = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
    const event = pending;
    pending = null;
    if (event) move(event);
  };
  onCleanup(() => {
    if (frame !== null) cancelAnimationFrame(frame);
    pending = null;
  });
  let activePointer = null;
  const release = event => {
    if (activePointer !== event.pointerId) return;
    flushMove();
    activePointer = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const move = event => {
    const svg = event.currentTarget;
    const matrix = svg.getScreenCTM();
    if (!matrix) return;
    const p = svg.createSVGPoint();
    p.x = event.clientX; p.y = event.clientY;
    const local = p.matrixTransform(matrix.inverse());
    set(props.min + (local.x - 16) / 208 * (props.max - props.min));
  };
  return <div class="theme-mixer-fader">
    <DigitalReadout value={props.value} unit={props.min < 0 ? "°" : "%"} />
    <svg id={props.id} class="theme-mixer-arc" viewBox="0 0 240 112"
      role="slider" tabindex="0" aria-label={props.label} aria-valuemin={props.min}
      aria-valuemax={props.max} aria-valuenow={props.value}
      aria-valuetext={`${props.value}${props.min < 0 ? "°" : "%"}`}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return;
        activePointer = event.pointerId;
        event.currentTarget.focus();
        event.currentTarget.setPointerCapture(event.pointerId);
        move(event);
      }}
      onPointerMove={event => {
        if (activePointer !== event.pointerId) return;
        if (event.pointerType === "mouse" && !(event.buttons & 1)) { release(event); return; }
        pending = { currentTarget:event.currentTarget, clientX:event.clientX, clientY:event.clientY };
        if (frame === null) frame = requestAnimationFrame(flushMove);
      }}
      onPointerUp={release} onPointerCancel={release}
      onLostPointerCapture={release}
      onKeyDown={event => {
        const delta = {ArrowLeft:-1, ArrowDown:-1, ArrowRight:1, ArrowUp:1, PageDown:-10, PageUp:10}[event.key];
        if (delta !== undefined || event.key === "Home" || event.key === "End") {
          event.preventDefault();
          set(event.key === "Home" ? props.min : event.key === "End" ? props.max : props.value + delta);
        }
      }}>
      <g class="theme-mixer-ticks" aria-hidden="true">
        <Repeat count={21}>{index => {
          const t = index / 20;
          const p = position(t);
          return <rect x={p.x - 2} y={p.y + 13} width="4" height={index % 5 === 0 ? 9 : 5}
            rx="1" class={t <= fraction() ? "lit" : ""} transform={`rotate(-16 ${p.x} ${p.y + 13})`} />;
        }}</Repeat>
      </g>
      <path class="theme-mixer-track" d={path()} />
      <path class="theme-mixer-live" d={path(fraction())} />
      <g class="theme-mixer-knob" transform={`translate(${point().x} ${point().y})`}>
        <rect x="-9" y="-11" width="18" height="22" rx="4" />
        <path d="M 0 -6 L 0 6" />
      </g>
    </svg>
    <div class="theme-mixer-fader-caption" aria-hidden="true">
      <span>{props.label}</span>
    </div>
  </div>;
}

function ThemeMixer(props) {
  const examples = ["Hello!", "Nice!", "Great!", "Cool!", "Bravo!", "Enjoy!", "Smile!", "Ready?"];
  const first = Math.floor(Math.random() * examples.length);
  const second = (first + 1 + Math.floor(Math.random() * (examples.length - 1))) % examples.length;
  const draft = createMemo(() => normalizeMix(props.mix));
  const save = value => props.applyMix(normalizeMix(value));
  const preview = patch => save({ ...draft(), ...patch });
  return <div class="theme-mixer">
    <div class="settings-theme-options" role="group" aria-label="Тема оформления">
      <Button class="theme-toggle settings-theme-option" aria-pressed={String(props.theme === "light")}
        onClick={() => { if (props.theme !== "light") props.toggleTheme(); }}>
        <Sun size={18} aria-hidden="true" /> Светлая
      </Button>
      <Button class="theme-toggle settings-theme-option" aria-pressed={String(props.theme === "dark-soft")}
        onClick={() => { if (props.theme !== "dark-soft") props.toggleTheme(); }}>
        <Moon size={18} aria-hidden="true" /> Тёмная
      </Button>
    </div>
    <div class="theme-mixer-scenes" aria-label="Предпросмотр оформления">
      <div class="theme-mixer-chat" role="group" aria-label="Чаты">
        <span data-role="student">Здравствуйте!</span>
        <span data-role="teacher">Добрый день!</span>
        <span data-role="admin">Здравствуйте, коллеги!</span>
      </div>
      <div class="theme-mixer-calendar" role="group" aria-label="Расписание">
        <div>
          <span data-counter="open">04:20</span>
          <span data-counter="active">13:00</span>
          <span data-counter="past">18:00</span>
          <div class="theme-mixer-pills">
            <span class="ui-lesson-counter" data-counter="queue">{examples[first]}</span>
            <span class="ui-lesson-counter" data-counter="remaining">{examples[second]}</span>
          </div>
        </div>
      </div>
    </div>
    <div class="theme-mixer-controls">
    <MixerRange id="theme-mixer-range" label="Сдвиг" min={-180} max={180} value={draft().hue}
      onInput={hue => preview({ hue })} />
    <MixerRange id="theme-mixer-variation" label="Разброс" min={0} max={100} value={draft().variation}
      onInput={variation => preview({ variation })} />
    </div>
    <Button onClick={() => save(0)} disabled={!draft().hue && !draft().variation && !props.mix.hue && !props.mix.variation}>Сбросить цвета</Button>
  </div>;
}

function SectionHeading(props) {
  const Icon = props.icon;
  return <header class="settings-section-heading">
    <span class="settings-section-icon"><Icon size={20} aria-hidden="true" /></span>
    {props.description ? <div class="settings-device-copy">
      <h2 id={props.id}>{props.title}</h2>
      <p>{props.description}</p>
    </div> : <h2 id={props.id}>{props.title}</h2>}
    {props.children}
  </header>;
}

function TimezoneSettings(props) {
  const [search, setSearch] = createSignal("");
  const [expanded, setExpanded] = createSignal(false);
  const filteredZones = createMemo(() => expanded() ? searchTimezones(search(), new Date(currentTimezoneClock())) : []);
  const choose = value => {
    saveTimezone(viewAccountKey(props.profile), value);
    setExpanded(false);
    setSearch("");
  };
  const zoneDetails = value => {
    const label = timezoneLabel(value, new Date(currentTimezoneClock()));
    const match = label.match(/^\(([^)]+)\) (.*) — (.*)$/);
    return match ? { offset: match[1], city: match[2], time: match[3] } : { city: label };
  };
  const zoneContent = (value, automatic = false) => {
    const details = createMemo(() => zoneDetails(value()));
    return <><span class="workspace-timezone-copy">
      <strong>{automatic ? "Автоматически" : details().city}</strong>
      <small>{automatic ? `${details().city} · ${details().offset}` : details().offset}</small>
    </span><span class="workspace-timezone-clock">{details().time}</span></>;
  };
  return <section class="settings-section settings-timezone" aria-labelledby="workspace-timezone-label">
    <SectionHeading id="workspace-timezone-label" title="Часовой пояс" icon={Clock} />
    <button type="button" class="workspace-timezone-trigger" aria-expanded={String(expanded())}
      aria-controls="workspace-timezone-choices" aria-labelledby="workspace-timezone-label workspace-timezone-current"
      onClick={() => setExpanded(value => !value)}>
      <span id="workspace-timezone-current" class="workspace-timezone-current">
        {zoneContent(timezone)}
        <small class="workspace-timezone-mode">{timezone() === "auto" ? "Определён автоматически" : "Выбран вручную"}</small>
      </span>
      <ChevronDown size={18} aria-hidden="true" />
    </button>
    <DisclosurePanel open={expanded()}>
      <div class="workspace-timezone-choices" id="workspace-timezone-choices">
        <label class="search workspace-search ui-toolbar-control">
          <Search aria-hidden="true" />
          <input id="workspace-timezone-search" type="search" value={search()}
            onInput={event => setSearch(event.currentTarget.value)}
            placeholder="Город или UTC (+7)" aria-label="Поиск часового пояса" />
        </label>
        <div class="workspace-timezone-results" role="listbox" aria-label="Часовые пояса">
          <button type="button" class="workspace-timezone-choice" role="option"
            aria-selected={String(timezone() === "auto")} onClick={() => choose("auto")}>
            {zoneContent(() => "auto", true)}
            <Check size={16} aria-hidden="true" />
          </button>
          <For each={filteredZones()}>{value => <button type="button" role="option"
            class="workspace-timezone-choice" aria-selected={String(timezone() === value)}
            onClick={() => choose(value)}>
            <span class="workspace-timezone-copy">
              <strong>{timezoneSummary(value, new Date(currentTimezoneClock())).city}</strong>
              <small>{timezoneSummary(value, new Date(currentTimezoneClock())).offset}</small>
            </span>
            <Check size={16} aria-hidden="true" />
          </button>}</For>
          {!timezoneCatalogReady() && (timezoneCatalogFailed()
            ? <button type="button" class="workspace-timezone-choice" onClick={() => void loadTimezoneCatalog()}>Повторить загрузку</button>
            : <p class="workspace-timezone-empty">Загрузка городов…</p>)}
          {timezoneCatalogReady() && !filteredZones().length && <p class="workspace-timezone-empty">Ничего не найдено</p>}
        </div>
      </div>
    </DisclosurePanel>
  </section>;
}

const moveLimits = [["student_move_limit", "Ученик"], ["teacher_move_limit", "Учитель"]];
const moveCounts = [1, 2, 3, 4, 5, 10, 15, 20, 30, 60, 90, 0];

function ScheduleSettings(props) {
  const [policy, setPolicy] = createSignal(null);
  const [error, setError] = createSignal("");
  let pending = Promise.resolve();
  const revisions = new Map();
  const confirmed = new Map();
  const [loadVersion, setLoadVersion] = createSignal(0);
  const saving = new Map();
  let active = true;
  let refreshVersion = 0;
  let controller;
  async function refreshPolicy({ preserveError = false } = {}) {
    const version = ++refreshVersion;
    controller?.abort();
    const currentController = new AbortController();
    controller = currentController;
    try {
      const data = await request("/api/schedule/settings", { signal: currentController.signal });
      if (!active || version !== refreshVersion) return;
      setPolicy(current => {
        const next = { ...data };
        for (const [field, value] of Object.entries(data)) {
          if (saving.has(field)) next[field] = current[field];
          else confirmed.set(field, value);
        }
        return next;
      });
      if (!preserveError) setError("");
    } catch (err) {
      if (active && !currentController.signal.aborted && !policy()) setError(err.message);
    }
  }
  createEffect(() => loadVersion(), () => {
    active = true;
    void refreshPolicy();
    const updates = subscribeScheduleUpdates(refreshPolicy);
    return () => {
      active = false;
      controller?.abort();
      updates.dispose();
    };
  });
  function save(event) {
    const select = event.currentTarget;
    const field = select.name;
    const value = Number(select.value);
    saveField(field, value);
  }
  function saveField(field, value) {
    saveFields({ [field]: value });
  }
  function saveFields(patch) {
    const fields = Object.keys(patch);
    if (!policy() || fields.every(field => JSON.stringify(patch[field]) === JSON.stringify(policy()[field]))) return;
    const versions = new Map(fields.map(field => [field, (revisions.get(field) || 0) + 1]));
    for (const [field, revision] of versions) { revisions.set(field, revision); saving.set(field, revision); }
    setPolicy(current => ({ ...current, ...patch }));
    setError("");
    pending = pending.then(async () => {
      try {
        const data = await request("/api/schedule/settings", { method: "PUT", body: JSON.stringify(patch) });
        for (const [field, revision] of versions) {
          confirmed.set(field, data[field]);
          if (revisions.get(field) === revision) setPolicy(current => ({ ...current, [field]: data[field] }));
        }
      } catch (err) {
        for (const [field, revision] of versions) if (revisions.get(field) === revision) setPolicy(current => ({ ...current, [field]: confirmed.get(field) }));
        setError(err.message);
      } finally {
        for (const [field, revision] of versions) if (saving.get(field) === revision) saving.delete(field);
        if (active && !saving.size) void refreshPolicy({ preserveError: true });
      }
    });
  }
  return <section class="settings-section settings-schedule" aria-labelledby="settings-schedule-title">
    <SectionHeading id="settings-schedule-title" title="Расписание школы" icon={Clock} description="Общие настройки для всей школы" />
    <div class="settings-rule-zone settings-rule-time">
    <div class="settings-device-copy">
      <h3 class="settings-zone-label" id="schedule-change-notice-label">Срок переноса и отмены</h3>
      <p>Минимальное время до начала урока</p>
    </div>
    <div class="settings-move-limits" role="group" aria-labelledby="schedule-change-notice-label">
      <For each={[["student_change_notice_hours", "Ученик"], ["teacher_change_notice_hours", "Учитель"]]}>{([field, label]) =>
        <label>{label}
          <ToolbarSelect name={field} disabled={!policy()} value={String(policy()?.[field] ?? 5)} onChange={save}>
            <For each={noticeOptions}>{option => <option value={String(option.value)}>{option.label}</option>}</For>
          </ToolbarSelect>
        </label>
      }</For>
    </div>
    </div>
    <div class="settings-rule-zone settings-rule-moves">
    <h3 class="settings-zone-label">Переносы и отмены за 30 дней</h3>
    <div class="settings-move-limits">
      <For each={moveLimits}>{([field, label]) =>
        <label>{label}
          <ToolbarSelect name={field} disabled={!policy()} value={String(policy()?.[field] ?? 5)} onChange={save}>
            <For each={moveCounts}>{count => <option value={String(count)}>{count ? `${count} ${[2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100) ? "раза" : "раз"}` : "Без лимита"}</option>}</For>
          </ToolbarSelect>
        </label>
      }</For>
    </div>
    </div>
    <div class="settings-rule-zone settings-rule-recipients">
      <div class="workspace-settings-row settings-recipient-heading">
      <div class="settings-device-copy">
        <h3 id="lesson-recipients-label" class="settings-zone-label">Пуши участникам</h3>
        <p id="lesson-recipients-description">При изменении расписания администратором</p>
      </div>
      <Button class="push-toggle" aria-label="Пуши участникам" aria-pressed={String(policy()?.lesson_push_enabled !== false)}
        disabled={!policy()} onClick={() => saveField("lesson_push_enabled", policy()?.lesson_push_enabled === false)}>
        {policy()?.lesson_push_enabled !== false ? "Включено" : "Выключено"}
      </Button>
      </div>
      <DisclosurePanel open={Boolean(policy()) && policy()?.lesson_push_enabled !== false} instant>
      <div class="settings-recipient-options">
      <ParticipantFilter label="Пуши участникам" name="lesson_recipients"
        audience={policy()?.lesson_recipients === "both" ? "all" : policy()?.lesson_recipients}
        people={(props.participants ?? []).filter(person => !person.archived_at &&
          (person.role === "student" || person.role === "teacher"))}
        value={{ participant_ids: policy()?.lesson_recipient_ids == null ? null :
          policy().lesson_recipient_ids.filter(id => policy().lesson_recipients === "both" ||
            (props.participants ?? []).some(person => person.id === id && person.role === policy().lesson_recipients)) }}
        busy={!policy() || props.participantsLoading}
        onModeChange={mode => {
          if (mode === "selected") saveFields({ lesson_recipients: "both", lesson_recipient_ids: [] });
          else saveFields({ lesson_recipients: mode === "all" ? "both" : mode, lesson_recipient_ids: null });
        }}
        save={patch => saveFields({ lesson_recipients: "both", lesson_recipient_ids: patch.participant_ids })} />
      </div>
      </DisclosurePanel>
    </div>
    {error() && <p role="alert">{error()} {!policy() && <Button onClick={() => setLoadVersion(v => v + 1)}>Повторить</Button>}</p>}
  </section>;
}

export default function SettingsPage(props) {
  return <section class="settings-page">
    <div class="settings-layout">
      <div class="settings-left">
        <section class="settings-section settings-appearance" aria-labelledby="settings-appearance-title">
          <SectionHeading id="settings-appearance-title" title="Микшер темы" icon={Sun} />
          <ThemeMixer toggleTheme={props.toggleTheme} theme={props.theme} mix={props.themeMix} applyMix={props.applyMix} previewMix={props.previewMix} restoreMix={props.restoreMix} />
        </section>
      <section class="settings-section settings-notifications" aria-labelledby="settings-notifications-title">
        <SectionHeading id="settings-notifications-title" title="Уведомления" icon={Bell}>
          {props.pushToggle}
        </SectionHeading>
        {!props.pushState?.enabled && props.pushState?.reason && props.pushState.reason !== "Пуши выключены" && (
          <p class="settings-push-status" role="status">{props.pushState.reason}</p>
        )}
        <NotificationPreferences account={viewAccountKey(props.profile)} role={props.profile?.role}
          deviceEnabled={Boolean(props.pushState?.enabled)} />
      </section>
      </div>
      <div class="settings-personal">
        <TimezoneSettings profile={props.profile} />
        {props.profile?.role === "admin" && <ScheduleSettings participants={props.participants} participantsLoading={props.participantsLoading} />}

      </div>
    </div>
  </section>;
}
