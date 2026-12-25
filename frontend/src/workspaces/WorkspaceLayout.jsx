import { For } from "solid-js";
import { timezone, saveTimezone, activeTimezone, currentTimezoneClock, timezoneLabel, searchTimezones } from "../shared/services/timezone.js";
import { dynamic } from "@solidjs/web";
import { createSignal, createEffect, createMemo } from "solid-js";
import {
  IconLogOut as LogOut,
  IconMoon as Moon,
  IconSun as Sun,
  IconInfo as Info,
  IconSettings as Settings,
  IconX as X,
} from "../shared/components/Icons.jsx";
import Button from "../shared/components/Button.jsx";
import Modal from "../shared/components/Modal.jsx";
import ConfirmDialog from "../shared/components/ConfirmDialog.jsx";
import IconButton from "../shared/components/IconButton.jsx";
import PanelResizer from "../shared/components/PanelResizer.jsx";
import { viewAccountKey, installViewRestoration } from "../shared/services/viewSession.js";

// Одна разметка и один источник состояния для всех пунктов меню.
function SidebarControl(options) {
  const Icon = dynamic(() => options.icon);
  return (
    <button
      type="button"
      class={["ui-menu-control", options.class ?? ""].filter(Boolean).join(" ")}
      aria-current={(options.current ?? false) ? "page" : undefined}
      onClick={options.onClick}
    >
      <Icon size={18} aria-hidden="true" />
      {options.children}
    </button>
  );
}
export default function WorkspaceLayout(options) {
  const additionalItem = () =>
    options.role === "admin" ? options.navigation.find((item) => item.page === "additional") : null;
  const [showSettings, setShowSettings] = createSignal(false);
  const [timezoneSearch, setTimezoneSearch] = createSignal("");
  const [showTimezoneChoices, setShowTimezoneChoices] = createSignal(false);
  const filteredZones = createMemo(() => searchTimezones(timezoneSearch(), new Date(currentTimezoneClock())).slice(0, 100));
  const chooseTimezone = value => {
    saveTimezone(viewAccountKey(options.profile), value);
    setShowTimezoneChoices(false);
    setTimezoneSearch("");
  };
  const [showSignOutConfirm, setShowSignOutConfirm] = createSignal(false);
  const [signingOut, setSigningOut] = createSignal(false);
  let sidebarRef = null;
  let shellRef = null;
  let viewMemory = null;
// Единое управление прокруткой и её восстановлением во всех разделах.
  createEffect(
    () => [viewAccountKey(options.profile)],
    ([id]) => {
      viewMemory?.dispose();
      viewMemory = id == null ? null : installViewRestoration({
        root: shellRef, userId: id, page: options.page,
      });
      return () => {
        viewMemory?.dispose();
        viewMemory = null;
      };
    },
  );
  createEffect(
    () => [options.page],
    ([page]) => viewMemory?.changePage(page),
  );
  const navigate = page => {
    viewMemory?.capture();
    // Меняем область сохранения до следующего действия навигации.
    viewMemory?.changePage(page);
    options.setPage(page);
  };

  // ResizeObserver уже сообщает высоту: не пересчитываем разметку на каждом
  // window.resize и не обновляем отступ, когда ширина меняется без переноса меню.
  createEffect(
    () => [],
    () => {
      const sidebar = sidebarRef;
      const shell = shellRef;
      if (!sidebar || !shell) return undefined;
      const mobile = window.matchMedia("(max-width: 1024px)");
      let previousHeight = -1;
      const syncSidebarHeight = (entry) => {
        if (!mobile.matches) return;
        const box = entry?.borderBoxSize;
        const measuredHeight = (Array.isArray(box) ? box[0]?.blockSize : box?.blockSize)
          ?? sidebar.getBoundingClientRect().height;
        const height = Math.ceil(measuredHeight);
        if (height > 0 && height !== previousHeight) {
          shell.style.setProperty("--workspace-sidebar-height", `${height}px`);
          previousHeight = height;
        }
      };
      const observer = typeof ResizeObserver === "function"
        ? new ResizeObserver(([entry]) => syncSidebarHeight(entry))
        : null;
      const onBreakpointChange = () => {
        if (mobile.matches) {
          observer?.observe(sidebar);
          syncSidebarHeight();
        } else {
          // На десктопе наблюдение не нужно: sidebar меняет ширину на каждом пикселе.
          observer?.unobserve(sidebar);
        }
      };
      mobile.addEventListener("change", onBreakpointChange);
      if (!observer) window.addEventListener("resize", onBreakpointChange);
      onBreakpointChange();
      return () => {
        observer?.disconnect();
        mobile.removeEventListener("change", onBreakpointChange);
        if (!observer) window.removeEventListener("resize", onBreakpointChange);
        shell.style.removeProperty("--workspace-sidebar-height");
      };
    },
  );
  const confirmSignOut = async () => {
    if (signingOut()) return;
    setSigningOut(true);
    await options.signOut();
  };
  const themeToggle = () => (
    <Button
      class="theme-toggle"
      onClick={options.toggleTheme}
      title={options.theme === "dark-soft" ? "Светлая тема" : "Тёмная soft-тема"}
      aria-label={options.theme === "dark-soft" ? "Включить светлую тему" : "Включить тёмную soft-тему"}
    >
      {options.theme === "dark-soft" ? <Sun size={17} /> : <Moon size={17} />}
      {options.theme === "dark-soft" ? "Тёмная" : "Светлая"}
    </Button>
  );
  return (
    <div ref={shellRef} class="shell workspace-shell" data-workspace-page={options.page}>
      <aside ref={sidebarRef} class="sidebar">
        <div class="brand">
          <img src="/logo-main.svg" alt="" />
          <span>
            Uknow<span>School</span>
          </span>
        </div>
        <nav aria-label="Основная навигация">
          <For each={options.navigation.filter((item) => item.page !== "additional")}>
            {(item) => (
              <SidebarControl
                icon={item.icon}
                current={options.page === item.page}
                onClick={() => navigate(item.page)}
              >
                {item.label}
              </SidebarControl>
            )}
          </For>
        </nav>
        <div class="sidebar-bottom">
          <SidebarControl icon={Settings} class="desktop-sidebar-settings" onClick={() => setShowSettings(true)}>
            Настройки
          </SidebarControl>
          {additionalItem() && (
            <SidebarControl
              icon={Info}
              class="desktop-admin-extra"
              current={options.page === additionalItem().page}
              onClick={() => navigate(additionalItem().page)}
            >
              {additionalItem().label}
            </SidebarControl>
          )}
          <SidebarControl
            icon={LogOut}
            class="desktop-sidebar-logout"
            onClick={() => setShowSignOutConfirm(true)}
          >
            Выход
          </SidebarControl>
          <div class="mobile-quick-actions">
            <IconButton title="Настройки" aria-label="Настройки" onClick={() => setShowSettings(true)}>
              <Settings />
            </IconButton>
            <IconButton onClick={() => setShowSignOutConfirm(true)} title="Выйти" aria-label="Выйти">
              <LogOut />
            </IconButton>
          </div>
        </div>
      </aside>
      <PanelResizer name="sidebar" label="Ширина навигации" property="--workspace-sidebar-width"
        container=".workspace-shell" measure=".sidebar" min={200} max={420} fraction={0.35} fallback={260} />
      <main class="content">
        <div
          tabIndex={0}
          class={"workspace-content" + (options.page === "additional" ? " page-additional" : "")}
        >
          {options.children}
        </div>
      </main>
      {showSettings() && (
        <Modal class="workspace-settings-dialog" labelledBy="workspace-settings-title" closeOnBackdrop onClose={() => setShowSettings(false)}>
          <div class="modal-head">
            <h2 id="workspace-settings-title">Настройки</h2>
            <IconButton aria-label="Закрыть" onClick={() => setShowSettings(false)}><X /></IconButton>
          </div>
          <div class="workspace-settings">
            <div class="workspace-settings-row"><span>Уведомления</span>{options.pushToggle}</div>
            <div class="workspace-settings-row"><span>Тема оформления</span>{themeToggle()}</div>
            <div class="workspace-settings-row workspace-settings-timezone">
              <label for="workspace-timezone-search">Часовой пояс</label>
              <div class="workspace-timezone-control">
                <button type="button" class="workspace-timezone-trigger" aria-expanded={String(showTimezoneChoices())}
                  aria-controls="workspace-timezone-choices" onClick={() => setShowTimezoneChoices(value => !value)}>
                  {timezoneLabel(timezone(), new Date(currentTimezoneClock()))}
                  <span>{timezone() === "auto" ? "Определён автоматически" : activeTimezone()}</span>
                </button>
                {showTimezoneChoices() && <div class="workspace-timezone-choices" id="workspace-timezone-choices">
                  <input id="workspace-timezone-search" type="search" value={timezoneSearch()}
                    onInput={event => setTimezoneSearch(event.currentTarget.value)}
                    placeholder="Город или UTC, например Томск, Алматы, +7" aria-label="Поиск часового пояса" />
                  <div class="workspace-timezone-results" role="listbox" aria-label="Часовые пояса">
                    <button type="button" class="workspace-timezone-choice" role="option"
                      aria-selected={String(timezone() === "auto")} onClick={() => chooseTimezone("auto")}>
                      Автоматически — {timezoneLabel("auto", new Date(currentTimezoneClock()))}
                    </button>
                    <For each={filteredZones()}>{value => <button type="button" role="option"
                      class="workspace-timezone-choice" aria-selected={String(timezone() === value)}
                      onClick={() => chooseTimezone(value)}>
                      {timezoneLabel(value, new Date(currentTimezoneClock()))}
                    </button>}</For>
                    {!filteredZones().length && <p class="workspace-timezone-empty">Ничего не найдено</p>}
                  </div>
                </div>}
              </div>
            </div>
          </div>
        </Modal>
      )}
      {showSignOutConfirm() && (
        <ConfirmDialog
          eyebrow="ЗАВЕРШЕНИЕ СЕАНСА"
          title="Выйти из аккаунта?"
          titleId="sign-out-title"
          describedBy="sign-out-description"
          dismissible={false}
          busy={signingOut()}
          tone="primary"
          cancelLabel="Нет"
          confirmLabel="Да"
          busyLabel="Выходим…"
          onClose={() => setShowSignOutConfirm(false)}
          onConfirm={confirmSignOut}
        >
          Вы действительно хотите выйти из аккаунта?
        </ConfirmDialog>
      )}
    </div>
  );
}
