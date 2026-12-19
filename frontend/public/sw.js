async function isConversationVisible(payload) {
  if (!payload.conversation_id) return false;
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of windows) {
    if (client.visibilityState !== "visible") continue;
    const channel = new MessageChannel();
    const active = await new Promise(resolve => {
      const timeout = setTimeout(() => resolve(false), 250);
      channel.port1.onmessage = event => {
        clearTimeout(timeout);
        resolve(Boolean(event.data?.active));
      };
      client.postMessage({
        type: "UKNOW_CHECK_ACTIVE_CHAT",
        conversationId: payload.conversation_id,
        conversationType: payload.conversation_type || "conversation",
      }, [channel.port2]);
    });
    if (active) return true;
  }
  return false;
}

self.addEventListener("push", event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  event.waitUntil((async () => {
    const collection = { personal: "personal-conversations", conversation: "conversations" }[payload.conversation_type];
    if (!collection || !Number.isSafeInteger(payload.conversation_id)) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    let access;
    try {
      access = await fetch(`/api/panel/${collection}/${payload.conversation_id}/summary`, {
        credentials: "same-origin", cache: "no-store", signal: controller.signal,
      });
    } catch {
      console.warn("UknowSchool push: access check unavailable");
    } finally {
      clearTimeout(timeout);
    }
    const verified = access?.ok && access.headers.get("content-type")?.includes("application/json");
    if (!verified) {
      // Never disclose sender, chat ID or message content without verified access.
      if (access && access.status < 500 && access.status !== 429) {
        console.warn("UknowSchool push: access not verified", access.status);
        return;
      }
      await self.registration.showNotification("UknowSchool", {
        body: "Откройте приложение, чтобы проверить новые сообщения.",
        icon: "/logo-big.png", badge: "/logo-192.png",
        tag: "uknowapp-generic", data: { url: "/" },
      });
      return;
    }
    if (await isConversationVisible(payload)) return;
    // iOS самостоятельно добавляет «from UknowSchool». Пустой заголовок или
    // название приложения создают лишнее повторение, поэтому используем
    // нейтральный заголовок и показываем имя отправителя только в тексте.
    const title = typeof payload.title === "string" && payload.title.trim() &&
      !["UknowSchool", "UknowApp"].includes(payload.title.trim())
      ? payload.title.trim()
      : "Сообщение";
    const body = typeof payload.body === "string" ? payload.body.trim() : "";
    await self.registration.showNotification(title, {
      ...(body ? { body } : {}),
      icon: "/logo-big.png",
      badge: "/logo-192.png",
      tag: payload.tag || "uknowapp-message",
      data: { url: payload.url || "/" },
      renotify: true,
    });
  })());
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const requested = new URL(event.notification.data?.url || "/", self.location.origin);
  const target = requested.origin === self.location.origin
    ? requested.href : new URL("/", self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const appWindows = windows.filter(client => new URL(client.url).origin === self.location.origin);
    // Переходим в нужный диалог и при уже открытом PWA, и при холодном запуске.
    const client = appWindows.find(window => window.focused) || appWindows[0];
    if (client) {
      try {
        const opened = await client.navigate(target);
        if (opened) return opened.focus();
      } catch {
        // Если фоновой вкладкой нельзя управлять, откроем ссылку отдельно.
      }
    }
    return self.clients.openWindow(target);
  })());
});
