import { For, createMemo, createSignal } from "solid-js";
import { IconBell as Bell, IconClock3 as Clock, IconSun as Sun, IconMoon as Moon,
  IconChevronDown as ChevronDown, IconCheck as Check, IconSearch as Search } from "../../shared/components/Icons.jsx";
import Button from "../../shared/components/Button.jsx";
import DisclosurePanel from "../../shared/components/DisclosurePanel.jsx";
import { timezone, saveTimezone, currentTimezoneClock, timezoneLabel, searchTimezones } from "../../shared/services/timezone.js";
import { viewAccountKey } from "../../shared/services/viewSession.js";
import NotificationPreferences from "../notifications/NotificationPreferences.jsx";
import "../../shared/styles/features/settings.scss";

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
  const filteredZones = createMemo(() => expanded() ? searchTimezones(search(), new Date(currentTimezoneClock())).slice(0, 100) : []);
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
              {zoneContent(() => value)}
              <Check size={16} aria-hidden="true" />
            </button>}</For>
            {!filteredZones().length && <p class="workspace-timezone-empty">Ничего не найдено</p>}
          </div>
        </div>
      </DisclosurePanel>
    </div>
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
            <strong>Push-уведомления</strong>
            <p>На этом устройстве</p>
          </div>
          {props.pushToggle}
        </div>
        <div class="settings-account-heading">
          <h3>Уведомления аккаунта</h3>
          <p>{props.pushEnabled ? "Настройки для всех устройств" : "На этом устройстве push отключены. Настройки сохраняются для других устройств."}</p>
        </div>
        <div class="settings-notification-list" classList={{ "is-device-off": !props.pushEnabled }}><NotificationPreferences /></div>
      </section>
      <div class="settings-personal">
        <TimezoneSettings profile={props.profile} />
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
        </section>
      </div>
    </div>
  </section>;
}
