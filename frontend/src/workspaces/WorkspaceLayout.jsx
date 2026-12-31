import { For, Show, createMemo, createSignal, createEffect, lazy } from "solid-js";
import { dynamic } from "@solidjs/web";
import { IconLogOut as LogOut, IconInfo as Info, IconSettings as Settings } from "../shared/components/Icons.jsx";
import ConfirmDialog from "../shared/components/ConfirmDialog.jsx";
import IconButton from "../shared/components/IconButton.jsx";
import PanelResizer from "../shared/components/PanelResizer.jsx";
import FitText from "../shared/components/FitText.jsx";
import { viewAccountKey, installViewRestoration } from "../shared/services/viewSession.js";

const SettingsPage = lazy(() => import("../features/settings/SettingsPage.jsx"));

// Begin loading the requested module during the press, before click navigation.
function preparePage(page) {
  switch (page) {
    case "settings": return import("../features/settings/SettingsPage.jsx");
    case "schedule": return import("../features/schedule/ParticipantSchedule.jsx");
    case "chats": return import("./ChatsView.jsx");
    case "users":
    case "graph": return import("../features/users/index.js");
    case "additional": return import("../features/administration/index.js");
  }
}

// Одна разметка и один источник состояния для всех пунктов меню.
function SidebarControl(options) {
  const Icon = dynamic(() => options.icon);
  return (
    <button
      type="button"
      class={["ui-menu-control", options.class ?? ""].filter(Boolean).join(" ")}
      aria-current={(options.current ?? false) ? "page" : undefined}
      onPointerDown={event => {
        if (event.isPrimary && event.button === 0 && !options.current) {
          preparePage(options.page)?.catch(() => {});
        }
      }}
      onClick={options.onClick}
    >
      <Icon size={18} aria-hidden="true" />
      {options.children}
    </button>
  );
}
export default function WorkspaceLayout(options) {
  const additionalItem = createMemo(() =>
    options.role === "admin" ? options.navigation.find((item) => item.page === "additional") : null);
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
  return (
    <div ref={shellRef} class="shell workspace-shell" data-workspace-page={options.page}>
      <aside ref={sidebarRef} class="sidebar">
        <div class="brand">
          <img src="/logo-main.svg" alt="" />
          <span>
            <FitText text="UknowSchool">Uknow<span class="brand-accent">School</span></FitText>
          </span>
        </div>
        <nav aria-label="Основная навигация">
          <For each={options.navigation.filter((item) => item.page !== "additional")} keyed={item => item.page}>
            {(item) => (
              <SidebarControl
                icon={item().icon}
                current={options.page === item().page}
                page={item().page === "graph" && options.role !== "admin" ? undefined : item().page} onClick={() => navigate(item().page)}
              >
                {item().label}
              </SidebarControl>
            )}
          </For>
        </nav>
        <div class="sidebar-bottom">
          <SidebarControl page="settings" icon={Settings} class="desktop-sidebar-settings" current={options.page === "settings"} onClick={() => navigate("settings")}>
            Настройки
          </SidebarControl>
          {additionalItem() && (
            <SidebarControl
              icon={Info}
              class="desktop-admin-extra"
              current={options.page === additionalItem().page}
              page="additional" onClick={() => navigate(additionalItem().page)}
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
            <IconButton title="Настройки" aria-label="Настройки" aria-current={options.page === "settings" ? "page" : undefined} onClick={() => navigate("settings")}>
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
          <Show when={options.page === "settings"} fallback={options.children}>
            <SettingsPage profile={options.profile} theme={options.theme} themeMix={options.themeMix} applyMix={options.applyMix} previewMix={options.previewMix} restoreMix={options.restoreMix}
              toggleTheme={options.toggleTheme} pushToggle={options.pushToggle} pushState={options.pushState} pushBusy={options.pushBusy}
              participants={options.participants} participantsLoading={options.participantsLoading} />
          </Show>
        </div>
      </main>
      {showSignOutConfirm() && (
        <ConfirmDialog
          title="Выйти из аккаунта?"
          titleId="sign-out-title"
          dismissible={false}
          busy={signingOut()}
          tone="primary"
          cancelLabel="Нет"
          confirmLabel="Да"
          busyLabel="Выходим…"
          onClose={() => setShowSignOutConfirm(false)}
          onConfirm={confirmSignOut}
        />
      )}
    </div>
  );
}
