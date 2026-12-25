import { dynamic } from "@solidjs/web";
import { createMemo, createSignal, createEffect, lazy, Show } from "solid-js";
import {
  createAuthState,
  createDirectoryState,
  createSettingsState,
  createUiState,
} from "../shared/state/index.js";
import { createChatState } from "../features/conversations/state/createChatState.js";
import { createPersonalChatState } from "../features/conversations/state/createPersonalChatState.js";
import { createConversationSync } from "../features/conversations/state/createConversationSync.js";
import AppToast from "../shared/components/AppToast.jsx";
import { installViewportEnvironment } from "../shared/services/viewportEnvironment.js";
import { viewAccountKey, readViewState, saveViewPreferences, persistentViewValue, savePersistentViewValue } from "../shared/services/viewSession.js";
import { readUserSortPreference, saveUserSortPreference } from "../shared/services/userSortPreference.js";
import Button from "../shared/components/Button.jsx";
import LoginPage from "./authentication/LoginPage.jsx";
import { createPushNotificationsState } from "../shared/state/notifications/createPushNotificationsState.js";
import { createAuthController } from "../shared/state/authentication/createAuthController.js";
import { createPanelDataState } from "../shared/state/app/createPanelDataState.js";
import { workspaceFor, workspaceIcons } from "../workspaces/workspaceRegistry.js";
import WorkspaceLayout from "../workspaces/WorkspaceLayout.jsx";

import { createRestoreFlow } from "../shared/state/administration/createRestoreFlow.js";
const RestoreFlowDialog = lazy(() => import("../features/administration/RestoreFlowDialog.jsx"));

export default function App() {
  createEffect(() => [], () => installViewportEnvironment());
  const [errors, setErrors] = createSignal([]);
  const [notice, setNotice] = createSignal(null);
  const setError = (message) => {
    if (message) setErrors((current) => (current.includes(message) ? current : [...current, message]));
  };
  const dismissError = () => setErrors((current) => current.slice(1));
  const notify = (message, settings = {}) =>
    setNotice({
      message,
      kind: settings.kind === "info" ? "info" : "success",
    });
  createEffect(
    () => [notice()],
    () => {
      if (!notice()) return;
      const timer = window.setTimeout(() => setNotice(null), 6000);
      return () => window.clearTimeout(timer);
    },
  );
  return (
    <>
      <Application setError={setError} notify={notify} />
      <AppToast
        message={errors()[0] || notice()?.message}
        kind={errors().length ? "error" : notice()?.kind}
        onDismiss={errors().length ? dismissError : undefined}
      />
    </>
  );
}
function Application(options) {
  const authState = createAuthState();
  const restoreFlow = createRestoreFlow({
    get auth() { return authState.auth; },
  });
  createEffect(() => [], () => {
    const onStorage = (event) => {
      if (event.key === "uknowapp-session-change" || event.key === "uknowapp-auth" || event.key === null) {
        if (restoreFlow.suppressUnexpectedLogout()) return;
        authState.setProfile(null);
        window.location.reload();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  });
  const settings = createSettingsState();
  createEffect(() => [viewAccountKey(authState.profile)], ([id]) => {
    if (id) settings.applyTheme(persistentViewValue(id, "appearance.theme", settings.theme));
  });
  const toggleTheme = () => {
    settings.toggleTheme();
    const id = viewAccountKey(authState.profile);
    if (id) savePersistentViewValue(id, "appearance.theme", settings.theme);
  };
  const chatState = createChatState();
  const personalState = createPersonalChatState();
  // Кеш живёт на уровне приложения после входа.
  createEffect(
    () => [authState.auth, authState.profile, chatState.chats, personalState.personalChats],
    ([auth, profile, chats, personalChats]) => {
      const id = viewAccountKey(profile);
      const scope = auth && id != null ? profile.role + ":" + id : null;
      chatState.setSendScope(scope);
      chatState.cache.setScope(scope, [
        ...chats.map(chat => "conversation:" + chat.id),
        ...personalChats.map(chat => "personal:" + chat.id),
      ]);
    },
  );
  const navigation = createUiState();
  const directory = createDirectoryState();
  // После входа восстанавливаем только настройки вида.
  const viewPreferences = [
    ["users.search", () => directory.search, directory.setSearch],
    ["users.sort", () => directory.userSort, directory.setUserSort],
    ["chats.search", () => chatState.chatSearch, chatState.setChatSearch],
    ["chats.filter", () => chatState.chatFilter, chatState.setChatFilter],
    ["chats.messageFilter", () => chatState.messageFilter, chatState.setMessageFilter],
    ["chats.section", () => personalState.chatSection, personalState.setChatSection],
  ];
  let preferencesReadyFor = null;
  createEffect(
    () => [viewAccountKey(authState.profile)],
    ([id]) => {
      preferencesReadyFor = null;
      if (id == null) return;
      const preferences = readViewState(id).preferences || {};
      for (const [name, , setter] of viewPreferences) {
        const sessionValue = preferences[name];
        const saved = name === "users.sort" && authState.profile?.role === "admin"
          ? readUserSortPreference(id, sessionValue ?? "students")
          : sessionValue;
        if (saved !== undefined) setter(saved);
      }
      preferencesReadyFor = id;
    },
  );
  createEffect(
    () => [viewAccountKey(authState.profile), ...viewPreferences.map(([, read]) => read())],
    ([id, ...values]) => {
      if (id == null || preferencesReadyFor !== id) return;
      const patch = Object.fromEntries(viewPreferences.map(([name], i) => [name, values[i]]));
      saveViewPreferences(id, patch);
      if (authState.profile?.role === "admin") saveUserSortPreference(id, patch["users.sort"]);
    },
  );
  // При входе с главной страницы возвращаем последний раздел этого аккаунта.
  let navigationAccount = null;
  createEffect(() => [viewAccountKey(authState.profile)], ([id]) => {
    if (id === navigationAccount) return;
    navigationAccount = id;
    if (!id) return;
    if (window.location.pathname === "/") {
      const saved = persistentViewValue(id, "navigation.page", null);
      if (workspaceFor(authState.profile)?.pages.includes(saved)) navigation.setPage(saved, { replace: true });
    }
  });
  const navigate = (page, options) => {
    navigation.setPage(page, options);
    const id = viewAccountKey(authState.profile);
    if (id && workspaceFor(authState.profile)?.pages.includes(page)) {
      savePersistentViewValue(id, "navigation.page", page);
    }
  };
  createEffect(() => [viewAccountKey(authState.profile), navigation.page], ([id, page]) => {
    if (id && workspaceFor(authState.profile)?.pages.includes(page)) {
      savePersistentViewValue(id, "navigation.page", page);
    }
  });
  const workspace = createMemo(() => workspaceFor(authState.profile));
  const Workspace = dynamic(() => workspace()?.Component);
  const panel = createPanelDataState({
    get auth() {
      return authState.auth;
    },
    get profile() { return authState.profile; },
    get page() { return navigation.page; },
    setAuth: authState.setAuth,
    setProfile: authState.setProfile,
    setError: options.setError,
    setChats: chatState.setChats,
    setPersonalChats: personalState.setPersonalChats,
    setUsers: directory.setUsers,
    setOverview: directory.setOverview,
    setSelectedChat: chatState.setSelectedChat,
    setMessages: chatState.setMessages,
    restoreFlow,
  });
  const workspacePage = () =>
    workspace()?.pages.includes(navigation.page) ? navigation.page : workspace()?.pages[0];
  const inDialogs = () => authState.auth && workspacePage() === "chats";
  // Получение сообщений не меняет их статус прочтения.
  const selectedDialog = () => inDialogs() ? chatState.selectedChat : null;
  const activeChat = () =>
    document.visibilityState === "visible" && document.hasFocus() &&
    chatState.messagesViewportRef.current?.isConnected ? selectedDialog() : null;
  const acknowledgeVisible = createConversationSync({
    cache: chatState.cache,
    get auth() {
      return workspace() && authState.auth;
    },
    get inDialogs() { return inDialogs(); },
    get selectedDialog() { return selectedDialog(); },
    get activeChat() { return activeChat(); },
    get role() {
      return authState.profile?.role;
    },
    get selectedChat() {
      return chatState.selectedChat;
    },
    get messages() {
      return chatState.messages;
    },
    request: panel.request,
    verifySession: panel.verifySession,
    inboxRowRevision: panel.inboxRowRevision,
    setChats: chatState.setChats,
    setPersonalChats: personalState.setPersonalChats,
    setSelectedChat: chatState.setSelectedChat,
    setMessages: chatState.setMessages,
  });
  let handledInitialLink = false;
  createEffect(
    () => [authState.auth, navigation.page, workspace()],
    ([auth, , currentWorkspace]) => {
      if (!auth || !currentWorkspace) return;
      let page = workspacePage();
      if (!handledInitialLink) {
        handledInitialLink = true;
        const id = Number(new URLSearchParams(window.location.search).get("openConversation"));
        if (Number.isSafeInteger(id) && id > 0 && currentWorkspace.pages.includes("chats")) {
          page = "chats";
        }
      }
      navigation.setPage(page, { replace: true });
    },
  );
  const push = createPushNotificationsState({
    get auth() {
      return authState.auth;
    },
    get activeChat() { return activeChat(); },
    notify: options.notify,
    setError: options.setError,
  });
  const session = createAuthController({
    authState,
    setError: options.setError,
    setPushBusy: push.setPushBusy,
    setPushState: push.setPushState,
    setUsers: directory.setUsers,
    setOverview: directory.setOverview,
    setChats: chatState.setChats,
    setPersonalChats: personalState.setPersonalChats,
    setMessages: chatState.setMessages,
    setSelectedChat: chatState.setSelectedChat,
    setDraft: chatState.setDraft,
    setAttachments: chatState.setAttachments,
    notify: options.notify,
  });
  const context = {
    get auth() {
      return authState.auth;
    },
    get profile() {
      return authState.profile;
    },
    get page() {
      return workspacePage();
    },
    setPage: navigate,
    request: panel.request,
    acknowledgeVisible,
    refresh: panel.refresh,
    notify: options.notify,
    setError: options.setError,
    get modal() {
      return navigation.modal;
    },
    setModal: navigation.setModal,
    chatState,
    personalState,
    directory,
    restoreFlow,
    get inboxLoading() {
      return panel.inboxLoading;
    },
    get adminDataLoading() {
      return panel.adminDataLoading;
    },
  };
  const pushToggle = () => (
    <Button
      class="push-toggle"
      onClick={push.togglePushNotifications}
      disabled={push.pushBusy}
      title={push.pushBusy ? "Обновляем настройки уведомлений…" : push.pushButtonTitle}
      aria-label={push.pushButtonTitle}
      aria-pressed={push.pushState.enabled}
    >
      {push.pushState.enabled ? <workspaceIcons.PushOn size={17} /> : <workspaceIcons.PushOff size={17} />}
      {push.pushBusy ? "Обновление…" : push.pushState.enabled ? "Включены" : "Выключены"}
    </Button>
  );
  return (
    <>
    <Show
      when={authState.auth}
      fallback={
        <LoginPage
          theme={settings.theme}
          toggleTheme={toggleTheme}
          signIn={session.signIn}
          restoreRelogin={restoreFlow.needsLogin}
          login={authState.login}
          setLogin={authState.setLogin}
          password={authState.password}
          setPassword={authState.setPassword}
        />
      }
    >
      <Show when={workspace()}>
        <WorkspaceLayout
          role={authState.profile.role}
          profile={authState.profile}
          navigation={workspace().navigation}
          page={workspacePage()}
          setPage={navigate}
          theme={settings.theme}
          toggleTheme={toggleTheme}
          pushToggle={pushToggle()}
          signOut={session.signOut}
        >
          <Workspace context={context} />
        </WorkspaceLayout>
      </Show>
    </Show>
    <Show when={restoreFlow.phase && restoreFlow.phase !== "login"}>
      <RestoreFlowDialog flow={restoreFlow} />
    </Show>
    </>
  );
}
