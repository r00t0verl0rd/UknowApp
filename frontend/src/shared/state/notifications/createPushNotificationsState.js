import { createSignal, createEffect } from "solid-js";
import {
  disablePushNotifications,
  enablePushNotifications,
  getPushNotificationState,
  syncPushNotifications,
} from "../../../features/notifications/pushNotifications.js";
const INITIAL_STATE = {
  supported: false,
  enabled: false,
  permission: "default",
  reason: "Пуши выключены",
};
export function createPushNotificationsState(options) {
  const [pushState, setPushState] = createSignal(INITIAL_STATE);
  const [pushBusy, setPushBusy] = createSignal(false);
  let synchronizing = false;
  createEffect(
    () => [options.auth],
    () => {
      if (!options.auth) {
        setPushState({
          ...INITIAL_STATE,
          reason: "Войдите в приложение",
        });
        return undefined;
      }
      let active = true;
      let lastAttempt = 0;
      let pending = false;
      let retryTimer;
      const synchronize = async (force = false) => {
        if (!active || !options.auth || (!force && Date.now() - lastAttempt < 30000)) return;
        if (pushBusy() || synchronizing) {
          if (force && !pending) {
            pending = true;
            retryTimer = setTimeout(() => { pending = false; void synchronize(true); }, 2000);
          }
          return;
        }
        pending = false;
        lastAttempt = Date.now();
        synchronizing = true;
        try {
          await syncPushNotifications();
        } catch {
          // Подписка считается активной только после ответа Core.
        } finally {
          try {
            const state = await getPushNotificationState();
            if (active && !pushBusy()) setPushState(state);
          } catch {
            if (active && !pushBusy()) setPushState({ ...INITIAL_STATE, reason: "Не удалось проверить подписку" });
          }
          if (active) synchronizing = false;
        }
      };
      const onVisible = () => {
        if (document.visibilityState === "visible") void synchronize();
      };
      const onOnline = () => { void synchronize(true); };
      document.addEventListener("visibilitychange", onVisible);
      window.addEventListener("pageshow", onVisible);
      window.addEventListener("online", onOnline);
      window.addEventListener("focus", onVisible);
      const onSubscriptionChanged = event => {
        if (event.data?.type === "UKNOW_PUSH_SUBSCRIPTION_CHANGED") void synchronize(true);
      };
      navigator.serviceWorker?.addEventListener("message", onSubscriptionChanged);
      // Also repair silent rotations/registry outages in browsers that do not
      // implement pushsubscriptionchange. Never prompt; only while visible.
      const interval = setInterval(onVisible, 120000);
      let permissionStatus;
      const onPermissionChange = () => { void synchronize(true); };
      navigator.permissions?.query({ name: "notifications" }).then(status => {
        if (!active) return;
        permissionStatus = status;
        status.addEventListener("change", onPermissionChange);
        
      }).catch(() => {});
      void synchronize(true);
      return () => {
        active = false;
        synchronizing = false;
        setPushBusy(false);
        document.removeEventListener("visibilitychange", onVisible);
        window.removeEventListener("pageshow", onVisible);
        window.removeEventListener("online", onOnline);
        window.removeEventListener("focus", onVisible);
        navigator.serviceWorker?.removeEventListener("message", onSubscriptionChanged);
        clearInterval(interval);
        clearTimeout(retryTimer);
        permissionStatus?.removeEventListener("change", onPermissionChange);
      };
    },
  );
  createEffect(
    () => [],
    () => {
      const respondToPush = (event) => {
        if (event.data?.type !== "UKNOW_CHECK_ACTIVE_CHAT" || !event.ports?.[0]) return;
        const chat = options.activeChat;
        event.ports[0].postMessage({
          active:
            Number(chat?.id) === Number(event.data.conversationId) &&
            (chat?.type === "personal" ? "personal" : "conversation") ===
              event.data.conversationType,
        });
      };
      navigator.serviceWorker?.addEventListener("message", respondToPush);
      return () => navigator.serviceWorker?.removeEventListener("message", respondToPush);
    },
  );
  let requestedEnabled;
  const togglePushNotifications = async () => {
    if (!pushState().supported) {
      options.notify(pushState().reason, { kind: "info" });
      return;
    }
    if (pushState().permission === "denied") {
      options.notify("Уведомления отключены в настройках устройства. Разрешите их для UknowSchool и попробуйте снова.", { kind: "info" });
      return;
    }
    requestedEnabled = !pushState().enabled;
    setPushState(current => ({ ...current, enabled: requestedEnabled }));
    if (pushBusy()) return;
    setPushBusy(true);
    try {
      while (synchronizing) await new Promise(resolve => setTimeout(resolve, 50));
      while (requestedEnabled !== undefined) {
      const target = requestedEnabled;
      requestedEnabled = undefined;
      if (!target) {
        await disablePushNotifications();

      } else {
        await enablePushNotifications();

      }
      const state = await getPushNotificationState();
      if (requestedEnabled === undefined) setPushState(state);
      }
    } catch (error) {
      requestedEnabled = undefined;
      options.setError(error.message || "Пока не получилось изменить настройки уведомлений. Попробуйте ещё раз.");
      try {
        setPushState(await getPushNotificationState());
      } catch {
        /* Сохраняем последнее известное состояние. */
      }
    } finally {
      setPushBusy(false);
    }
  };
  const pushButtonTitle = () =>
    !pushState().supported
      ? "Как включить уведомления"
      : pushState().permission === "denied"
        ? "Уведомления отключены в настройках браузера"
        : pushState().enabled
          ? "Отключить push-уведомления"
          : pushState().reason.startsWith("Уведомления сброшены")
            ? pushState().reason
            : "Включить push-уведомления";
  return {
    get pushState() {
      return pushState();
    },
    get pushBusy() {
      return pushBusy();
    },
    togglePushNotifications,
    get pushButtonTitle() {
      return pushButtonTitle();
    },
    setPushState,
    setPushBusy,
  };
}
