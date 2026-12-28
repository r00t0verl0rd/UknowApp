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

// Two independent semicircular sliders with pointer and keyboard support.
function MixerRange(props) {
  const lower = () => props.min === 0;
  const fraction = () => (props.value - props.min) / (props.max - props.min);
  const point = () => {
    const angle = Math.PI * fraction();
    return { x: 120 - 94 * Math.cos(angle), y: 120 + (lower() ? 1 : -1) * 94 * Math.sin(angle) };
  };
  const path = () => lower() ? "M26 120 A94 94 0 0 0 214 120" : "M26 120 A94 94 0 0 1 214 120";
  const set = value => props.onInput(Math.max(props.min, Math.min(props.max, Math.round(value))));
  const move = event => {
    const svg = event.currentTarget;
    const p = svg.createSVGPoint();
    p.x = event.clientX; p.y = event.clientY;
    const local = p.matrixTransform(svg.getScreenCTM().inverse());
    const angle = Math.atan2(Math.max(0, (local.y - 120) * (lower() ? 1 : -1)), 120 - local.x);
    set(props.min + angle / Math.PI * (props.max - props.min));
  };
  return <svg id={props.id} class="theme-mixer-arc" viewBox="0 0 240 240"
    role="slider" tabindex="0" aria-label={props.label} aria-valuemin={props.min}
    aria-valuemax={props.max} aria-valuenow={props.value}
    style={{"width":"100%","min-width":"0","display":"block","justify-self":"center","touch-action":"none","cursor":"pointer","color":"var(--purple)"}}
    onPointerDown={event => { if (event.button !== 0) return; event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); move(event); }}
    onPointerMove={event => { if (event.currentTarget.hasPointerCapture(event.pointerId)) move(event); }}
    onKeyDown={event => {
      const delta = {ArrowLeft:-1, ArrowDown:-1, ArrowRight:1, ArrowUp:1, PageDown:-10, PageUp:10}[event.key];
      if (delta !== undefined || event.key === "Home" || event.key === "End") {
        event.preventDefault();
        set(event.key === "Home" ? props.min : event.key === "End" ? props.max : props.value + delta);
      }
    }}>
    <path d={path()} fill="none" stroke="currentColor" opacity=".22" stroke-width="8" stroke-linecap="round"/>
    <path d={path()} fill="none" stroke="currentColor" stroke-width="8" stroke-linecap="round"
      pathLength="100" stroke-dasharray={fraction() * 100 + " 100"}/>
    <circle cx={point().x} cy={point().y} r="10" fill="currentColor"/>
  </svg>;
}

function ThemeMixer(props) {
  const [draft, setDraft] = createSignal(normalizeMix(props.mix));
  const drafts = new Map();
  let activeTheme = props.theme;
  let frame;
  const cancel = () => { if (frame != null) cancelAnimationFrame(frame); frame = undefined; };
  createEffect(() => [props.theme, props.mix], ([theme, mix]) => {
    cancel();
    activeTheme = theme;
    const value = drafts.get(theme) || normalizeMix(mix);
    setDraft(value);
    props.previewMix(value);
  });
  onCleanup(() => { cancel(); props.restoreMix(); });
  const preview = patch => {
    const value = { ...draft(), ...patch };
    drafts.set(activeTheme, value);
    setDraft(value);
    if (frame == null) frame = requestAnimationFrame(() => {
      frame = undefined;
      props.previewMix(draft());
    });
  };
  const save = value => {
    cancel();
    const normalized = normalizeMix(value);
    drafts.set(activeTheme, normalized);
    props.applyMix(normalized);
    setDraft(normalized);
  };
  const changed = () => ["hue", "variation", "seed"].some(key => draft()[key] !== props.mix[key]);
  return <div class="theme-mixer">
    <strong>микшер темы</strong>
    <div class="theme-mixer-scenes" aria-label="Предпросмотр оформления">
      <div class="theme-mixer-chat">
        <small>Чаты</small>
        <span data-role="student">Здравствуйте!</span>
        <span data-role="teacher">Добрый день!</span>
        <span data-role="admin">Здравствуйте, коллеги!</span>
      </div>
      <div class="theme-mixer-calendar">
        <small>Расписание</small>
        <div><span data-counter="open">09:00</span><span data-counter="active">10:00</span><span data-counter="past">11:00</span></div>
      </div>
    </div>
    <div style={{display:"grid","grid-template-columns":"minmax(0, 1fr) minmax(0, 1fr)",gap:"0",width:"min(100%, 320px)","justify-self":"center","align-items":"center"}}>
    <MixerRange id="theme-mixer-range" label="Сдвиг оттенков" min={-180} max={180} value={draft().hue}
      onInput={hue => preview({ hue })} />
    <MixerRange id="theme-mixer-variation" label="Разнообразие" min={0} max={100} value={draft().variation}
      onInput={variation => preview({ variation })} />
    </div>
    <Button onClick={() => save(draft())} disabled={!changed()}>Применить тему</Button>
    <Button onClick={() => save(0)} disabled={!draft().hue && !draft().variation && !props.mix.hue && !props.mix.variation}>Сбросить по умолчанию</Button>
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
