import { For, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import { IconBell as Bell, IconClock3 as Clock, IconSun as Sun, IconMoon as Moon,
  IconChevronDown as ChevronDown, IconCheck as Check, IconSearch as Search } from "../../shared/components/Icons.jsx";
import { normalizeMix } from "../../shared/state/settings/themeMixer.js";
import Button from "../../shared/components/Button.jsx";
import ToolbarSelect from "../../shared/components/ToolbarSelect.jsx";
import { request } from "../../shared/services/api.js";
import { noticeOptions } from "../schedule/changeNotice.js";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import { timezone, saveTimezone, currentTimezoneClock, timezoneLabel, timezoneSummary, searchTimezones, timezoneCatalogReady, timezoneCatalogFailed, loadTimezoneCatalog } from "../../shared/services/timezone.js";
import { viewAccountKey } from "../../shared/services/viewSession.js";
import NotificationPreferences from "../notifications/NotificationPreferences.jsx";
import "../../shared/styles/features/settings.scss";

// Range inputs keep a dirty DOM value after interaction. Synchronize the
// property when the selected theme changes, including after a preview.
function MixerRange(props) {
  let input;
  createEffect(() => props.value, value => {
    if (input && input.value !== String(value)) input.value = String(value);
  });
  return <input ref={element => { input = element; }} id={props.id} type="range"
    min={props.min} max={props.max} step="1" value={props.value}
    onInput={event => props.onInput(Number(event.currentTarget.value))} />;
}

const mixerPresets = [
  ["Классика", { hue: 0, variation: 0, relax: 0 }],
  ["Пастель", { hue: 0, variation: 12, relax: 45 }],
  ["Цветной", { hue: 25, variation: 35, relax: 0 }],
  ["Монохром", { hue: 0, variation: 0, relax: 100 }],
];

function ThemeMixer(props) {
  const [comparing, setComparing] = createSignal(false);
  const [draft, setDraft] = createSignal(normalizeMix(props.mix));
  let frame;
  const cancel = () => { if (frame != null) cancelAnimationFrame(frame); frame = undefined; };
  createEffect(() => [props.theme, props.mix], ([, mix]) => {
    cancel();
    setComparing(false);
    setDraft(normalizeMix(mix));
  });
  onCleanup(() => { cancel(); props.restoreMix(); });
  const preview = patch => {
    setComparing(false);
    setDraft(previous => ({ ...previous, ...patch }));
    if (frame == null) frame = requestAnimationFrame(() => {
      frame = undefined;
      props.previewMix(draft());
    });
  };
  const compare = () => {
    cancel();
    const next = !comparing();
    setComparing(next);
    props.previewMix(next ? normalizeMix(0) : draft());
  };
  const save = value => {
    cancel();
    setComparing(false);
    props.applyMix(value);
    setDraft(normalizeMix(value));
  };
  const changed = () => ["hue", "variation", "relax", "seed"].some(key => draft()[key] !== props.mix[key]);
  return <div class="theme-mixer">
    <strong>Микшер темы</strong>
    <div class="theme-mixer-scenes" aria-label="Предпросмотр оформления">
      <div class="theme-mixer-chat">
        <small>Чаты</small>
        <span data-role="student">Здравствуйте!</span>
        <span data-role="teacher">Добрый день!</span>
      </div>
      <div class="theme-mixer-calendar">
        <small>Расписание</small>
        <div><span data-counter="open">09:00</span><span data-counter="active">10:00</span><span data-counter="past">11:00</span></div>
      </div>
    </div>
    <div class="theme-mixer-presets" role="group" aria-label="Готовые варианты">
      <For each={mixerPresets}>{([label, preset]) =>
        <Button aria-pressed={String(!comparing() && Object.entries(preset).every(([key, value]) => draft()[key] === value))}
          onClick={() => preview({ ...preset, seed: 1 })}>{label}</Button>
      }</For>
    </div>
    <Button aria-pressed={String(comparing())} onClick={compare}>
      {comparing() ? "Вернуться к предпросмотру" : "Сравнить с исходной"}
    </Button>
    <label class="theme-mixer-label" for="theme-mixer-range">Сдвиг оттенков</label>
    <MixerRange id="theme-mixer-range" min={-180} max={180} value={draft().hue}
      onInput={hue => preview({ hue })} />
    <label class="theme-mixer-label" for="theme-mixer-variation">Разнообразие</label>
    <MixerRange id="theme-mixer-variation" min={0} max={100} value={draft().variation}
      onInput={variation => preview({ variation })} />
    <label class="theme-mixer-label" for="theme-mixer-relax">Яркость и релакс</label>
    <MixerRange id="theme-mixer-relax" min={-100} max={100} value={draft().relax}
      onInput={relax => preview({ relax })} />
    <Button onClick={() => save(draft())} disabled={!changed()}>Применить тему</Button>
    <Button onClick={() => save(0)} disabled={!draft().hue && !draft().variation && !draft().relax && !props.mix.hue && !props.mix.variation && !props.mix.relax}>Сбросить по умолчанию</Button>
  </div>;
}

function SectionHeading(props) {
  const Icon = props.icon;
  return <header class="settings-section-heading">
    <span class="settings-section-icon"><Icon size={20} aria-hidden="true" /></span>
    <div>
      <h2 id={props.id}>{props.title}</h2>
      {props.description && <p>{props.description}</p>}
    </div>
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
  return <section class="settings-section" aria-labelledby="workspace-timezone-label">
    <SectionHeading id="workspace-timezone-label" title="Часовой пояс" icon={Clock} />
    <div class="workspace-timezone-control">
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
    </div>
  </section>;
}

function ScheduleSettings() {
  const [hours, setHours] = createSignal(null);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const [saved, setSaved] = createSignal(false);
  const [loadVersion, setLoadVersion] = createSignal(0);
  createEffect(() => loadVersion(), () => {
    const controller = new AbortController();
    setError("");
    request("/api/schedule/settings", { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setHours(data.change_notice_hours);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  });
  async function save(event) {
    const select = event.currentTarget;
    const value = Number(select.value);
    if (busy() || value === hours()) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const data = await request("/api/schedule/settings", {
        method: "PUT", body: JSON.stringify({ change_notice_hours: value }),
      });
      setHours(data.change_notice_hours);
      setSaved(true);
    } catch (err) {
      select.value = String(hours());
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }
  return <section class="settings-section settings-schedule" aria-labelledby="settings-schedule-title">
    <SectionHeading id="settings-schedule-title" title="Расписание" icon={Clock} />
    <div class="settings-device-copy">
      <strong id="schedule-change-notice-label">Лимит отмены и переноса урока</strong>
      <p>Минимальное время до начала урока для учеников и учителей. Для администратора лимит не действует.</p>
    </div>
    <ToolbarSelect aria-labelledby="schedule-change-notice-label" disabled={hours() === null || busy()}
        value={hours() === null ? "" : String(hours())} onChange={save}>
        {hours() === null && <option value="">Загрузка…</option>}
        <For each={noticeOptions}>{option => <option value={String(option.value)}>{option.label}</option>}</For>
    </ToolbarSelect>
    {error() && <p role="alert">{error()} {hours() === null && <Button onClick={() => setLoadVersion(v => v + 1)}>Повторить</Button>}</p>}
    {saved() && <p role="status">Настройка сохранена</p>}
  </section>;
}

export default function SettingsPage(props) {
  return <section class="settings-page" aria-labelledby="settings-page-title">
    <header class="settings-page-header">
      <h1 id="settings-page-title">Настройки</h1>
    </header>
    <div class="settings-layout">
      <section class="settings-section settings-notifications" aria-labelledby="settings-notifications-title">
        <SectionHeading id="settings-notifications-title" title="Уведомления" icon={Bell} />
        <div class="settings-device">
          <div class="settings-device-copy">
            <strong>Пуши на этом устройстве</strong>
            <p role="status">{props.pushBusy ? "Проверяем уведомления…"
              : props.pushState?.enabled ? "Уведомления включены"
                : props.pushState?.reason || "Выключены. Включите, чтобы получать пуши здесь."}</p>
          </div>
          {props.pushToggle}
        </div>
        <NotificationPreferences role={props.profile?.role} deviceEnabled={Boolean(props.pushState?.enabled)}
          deviceBusy={props.pushBusy} />
      </section>
      <div class="settings-personal">
        <TimezoneSettings profile={props.profile} />
        {props.profile?.role === "admin" && <ScheduleSettings />}
        <section class="settings-section" aria-labelledby="settings-appearance-title">
          <SectionHeading id="settings-appearance-title" title="Оформление" icon={Sun} />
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
          <ThemeMixer theme={props.theme} mix={props.themeMix} applyMix={props.applyMix} previewMix={props.previewMix} restoreMix={props.restoreMix} />
        </section>
      </div>
    </div>
  </section>;
}
