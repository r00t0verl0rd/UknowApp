// This stateless worker has no cached application assets; activate fixes
// immediately instead of waiting for every installed PWA window to close.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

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

// The capability is sent only to our origin; absence of a cookie must not
// prevent reporting receipt of a revoked/expired session's push.
async function reportReceipt(token, status) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    try {
      const response = await fetch("/api/push/receipt", {
        method: "POST", credentials: "omit", cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, status }), signal: controller.signal,
      });
      if (response.ok || (response.status < 500 && response.status !== 429)) return;
    } catch {
      // A receipt must not delay or prevent notification display.
    } finally {
      clearTimeout(timeout);
    }
    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 250));
  }
}

async function displaySchedulePush(payload) {
  if (typeof payload.receipt_token !== "string" || !/^[0-9a-f]{64}$/.test(payload.receipt_token)) return "invalid_payload";
  const target = new URL(payload.url || "/", self.location.origin);
  if (target.origin !== self.location.origin || target.pathname !== "/schedule") return "invalid_payload";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  let access;
  try {
    access = await fetch("/api/push/preferences/access", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: payload.receipt_token, category: payload.category,
        participants: payload.participants || [], reminder: payload.reminder || null }),
      credentials: "same-origin", cache: "no-store", signal: controller.signal,
    });
  } catch {
    // Don't reveal names or balances on an unverified device/account.
  } finally {
    clearTimeout(timeout);
  }
  if (!access?.ok || !access.headers.get("content-type")?.includes("application/json")) {
    if (access && access.status < 500 && access.status !== 429) return "access_denied";
    await self.registration.showNotification("UknowSchool", {
      body: "Проверьте расписание.", icon: "/logo-big.png", badge: "/logo-192.png",
      tag: "uknowapp-schedule-generic", data: { url: "/" },
    });
    return "generic";
  }
  let body = typeof payload.body === "string" ? payload.body.trim() : "";
  if (Number.isSafeInteger(payload.lesson_start)) {
    const { timezone } = await access.json().catch(() => ({}));
    const date = new Date(payload.lesson_start * 1000);
    const options = { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
    if (Number.isFinite(date.getTime())) {
      let formatted;
      try {
        formatted = new Intl.DateTimeFormat("ru-RU", {
          ...options, ...(timezone && timezone !== "auto" ? { timeZone: timezone } : {}),
        }).format(date);
      } catch {
        formatted = new Intl.DateTimeFormat("ru-RU", options).format(date);
      }
      body += " · " + formatted;
    }
  }
  await self.registration.showNotification("UknowSchool", {
    body,
    icon: "/logo-big.png", badge: "/logo-192.png",
    tag: payload.tag || "uknowapp-schedule", data: { url: target.pathname + target.search },
  });
  return "displayed";
}

async function displayPush(payload) {
  if (["reminder", "booking", "change", "balance"].includes(payload.category)) {
    return displaySchedulePush(payload);
  }
  const collection = payload.conversation_type === "personal" ? "personal-conversations"
    : payload.conversation_type === "conversation" ? "conversations" : null;
  if (!collection || !Number.isSafeInteger(payload.conversation_id) || payload.conversation_id <= 0) {
    return "invalid_payload";
  }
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
    if (access && access.status < 500 && access.status !== 429) return "access_denied";
    await self.registration.showNotification("UknowSchool", {
      body: "Откройте приложение, чтобы проверить новые сообщения.",
      icon: "/logo-big.png", badge: "/logo-192.png",
      tag: "uknowapp-generic", data: { url: "/" },
    });
    return "generic";
  }
  if (await isConversationVisible(payload).catch(() => false)) return "active_chat";
  const title = typeof payload.title === "string" && payload.title.trim() &&
    !["UknowSchool", "UknowApp"].includes(payload.title.trim())
    ? payload.title.trim() : "Сообщение";
  const body = typeof payload.body === "string" ? payload.body.trim() : "";
  await self.registration.showNotification(title, {
    ...(body ? { body } : {}),
    icon: "/logo-big.png", badge: "/logo-192.png",
    tag: payload.tag || "uknowapp-message",
    data: { url: payload.url || "/" },
    renotify: true,
  });
  return "displayed";
}

self.addEventListener("push", event => {
  let payload;
  try {
    payload = event.data?.json();
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== "object") payload = {};
  event.waitUntil((async () => {
    const received = reportReceipt(payload.receipt_token, "received");
    let status;
    try {
      status = await displayPush(payload);
    } catch {
      status = "display_failed";
    }
    await Promise.all([received, reportReceipt(payload.receipt_token, status)]);
  })());
});

// A browser-initiated replacement prompts authenticated open clients to sync.
// Without a client, do not resurrect manually disabled or logged-out devices.
self.addEventListener("pushsubscriptionchange", event => {
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) client.postMessage({ type: "UKNOW_PUSH_SUBSCRIPTION_CHANGED" });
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
