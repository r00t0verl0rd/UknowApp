import { stableRows } from "../../services/snapshotRows.js";
import { subscribePanelInvalidation } from "../../services/panelInvalidation.js";
import { createSignal, createEffect } from "solid-js";
import { activateViewPreferences } from "../../services/viewPreferenceSync.js";
import { viewAccountKey } from "../../services/viewSession.js";
import { workspaceFor } from "../../../workspaces/workspaceRegistry.js";
import { request } from "../../services/api.js";
import { getAdminBootstrap, getCurrentProfile } from "../../services/panelApi.js";
import { mergeInboxSnapshot } from "../../services/inboxState.js";
export function createPanelDataState(options) {
  let refreshRevision = 0;
  let refreshTask = null;
  let profileLoad = null;
  let retryTimer = null;
  const inboxRowRevision = new Map();
  const [inboxLoading, setInboxLoading] = createSignal(false);
  const [adminDataLoading, setAdminDataLoading] = createSignal(false);
  function closeWorkspace() {
    // После восстановления БД сессия может завершиться; сохраняем диалог статуса.
    if (options.restoreFlow?.suppressUnexpectedLogout()) return;
    localStorage.removeItem("uknowapp-auth");
    sessionStorage.removeItem("uknowapp-auth");
    options.setProfile(null);
    options.setAuth("");
    window.location.reload();
  }
  function loadProfile() {
    const auth = options.auth;
    if (profileLoad && profileLoad.auth === auth) return profileLoad.task;
    const task = getCurrentProfile(request).finally(() => {
      if (profileLoad?.task === task) profileLoad = null;
    });
    profileLoad = { auth, task };
    return task;
  }
  async function verifySession() {
    const profile = options.profile;
    if (!profile) return;
    try {
      const current = await loadProfile();
      if (profile !== options.profile) return;
      if (current.id === profile.id && current.role === profile.role &&
          JSON.stringify(current.permissions) === JSON.stringify(profile.permissions)) {
        if (current.max_attachment_bytes !== profile.max_attachment_bytes ||
            current.full_name !== profile.full_name) options.setProfile(current);
        return;
      }
    } catch (error) {
      if (profile !== options.profile) return;
      if (error.status !== 401 && error.status !== 403) return;
    }
    closeWorkspace();
  }
  const refresh = () => {
    if (!options.auth) return Promise.resolve();
    if (refreshTask) return refreshTask;
    if (retryTimer !== null) {
      window.clearTimeout(retryTimer);
      retryTimer = null;
    }
    const task = (async () => {
      const revision = ++refreshRevision;
      const revisionsAtStart = new Map(inboxRowRevision);
      let who;
      try {
        who = await loadProfile();
        if (revision !== refreshRevision) return;
        if (!workspaceFor(who)) throw new Error("Не удалось подтвердить права доступа");
        if (options.profile && (options.profile.id !== who.id || options.profile.role !== who.role)) {
          if (options.restoreFlow?.suppressUnexpectedLogout()) return;
          options.setProfile(null);
          window.location.reload();
          return;
        }
        // Fetch only the verified role's code while preferences are in flight.
        // Mounting and data access still wait for account restoration.
        if (!options.profile) {
          const workspace = who.role === "admin" ? import("../../../workspaces/AdminWorkspace.jsx")
            : who.role === "teacher" ? import("../../../workspaces/TeacherWorkspace.jsx")
            : who.role === "student" ? import("../../../workspaces/StudentWorkspace.jsx") : null;
          workspace?.catch(() => {});
        }
        await activateViewPreferences(viewAccountKey(who));
        if (revision !== refreshRevision || !options.auth) return;
        options.setProfile(who);
        setInboxLoading(true);
        setAdminDataLoading(who.permissions.includes("users.manage"));
      } catch (error) {
        if (revision !== refreshRevision) return;
        if (options.restoreFlow?.suppressUnexpectedLogout()) return;
        if (error.status !== 401 && error.status !== 403) {
          retryTimer = window.setTimeout(() => {
            retryTimer = null;
            void refresh();
          }, 2000);
          return;
        }
        options.setError(error.message);
        closeWorkspace();
        return;
      }
      const conversationsResult = request("/api/panel/conversations").catch(() => null);
      const personalResult = request("/api/panel/personal-conversations").catch(() => null);
      const applyInbox = (task, setter, kind) =>
        task
          .then((rows) => {
            if (!Array.isArray(rows) || revision !== refreshRevision) return;
            const changedIds = new Set(
              [...inboxRowRevision]
                .filter(([key, value]) =>
                  key.startsWith(kind + ":") && value > (revisionsAtStart.get(key) || 0),
                )
                .map(([key]) => Number(key.slice(kind.length + 1))),
            );
            setter((current) => mergeInboxSnapshot(rows, current, changedIds));
          });
      const inboxTask = Promise.allSettled([
        applyInbox(conversationsResult, options.setChats, "conversation"),
        applyInbox(personalResult, options.setPersonalChats, "personal"),
      ]).finally(() => {
        if (revision === refreshRevision) setInboxLoading(false);
      });
      const adminTask =
        who.permissions.includes("users.manage")
          ? getAdminBootstrap(request)
              .then(([people, summary]) => {
                if (revision !== refreshRevision) return;
                options.setUsers(people);
                options.setOverview(summary);
              })
              .finally(() => {
                if (revision === refreshRevision) setAdminDataLoading(false);
              })
          : Promise.resolve();
      if (!who.permissions.includes("users.manage")) {
        options.setUsers([]);
        options.setOverview(null);
        if (who.role !== "teacher") {
          options.setSelectedChat(null);
          options.setMessages([]);
        }
      }

      // Ошибка необязательной загрузки не блокирует кабинет.
      await Promise.allSettled([inboxTask, adminTask]);
    })().finally(() => {
      if (refreshTask === task) refreshTask = null;
    });
    refreshTask = task;
    return task;
  };
  createEffect(
    () => [options.auth],
    () => {
      if (!options.auth) {
        refreshRevision += 1;
        refreshTask = null;
        profileLoad = null;
        if (retryTimer) window.clearTimeout(retryTimer);
        retryTimer = null;
        setInboxLoading(false);
        setAdminDataLoading(false);
      } else {
        void refresh();
      }
    },
  );
  createEffect(
    () => Boolean(options.auth && options.page === "users" &&
      options.profile?.permissions?.includes("users.manage")),
    (canManageUsers) => {
      if (!canManageUsers) return;
      let active = true;
      let task = null;
      let pending = false;
      const updateUsers = () => {
        // The account bootstrap already fetches the directory. Avoid
        // competing with it for a second identical users request.
        if (!active || document.hidden) return;
        if (task || refreshTask) {
          if (!pending) {
            pending = true;
            void (task || refreshTask).then(() => {
              pending = false;
              updateUsers();
            });
          }
          return;
        }
        const revision = refreshRevision;
        task = request("/api/admin/users")
          .then((users) => {
            if (active && revision === refreshRevision && Array.isArray(users)) options.setUsers(previous => stableRows(previous, users));
          })
          .catch(() => {})
          .finally(() => { task = null; });
      };
      if (!refreshTask) updateUsers();
      const subscription = subscribePanelInvalidation("directory_changed", updateUsers, 8000);
      return () => {
        active = false;
        subscription.dispose();
      };
    },
  );
  return {
    request,
    refresh,
    inboxRowRevision,
    verifySession,
    get inboxLoading() {
      return inboxLoading();
    },
    get adminDataLoading() {
      return adminDataLoading();
    },
  };
}
