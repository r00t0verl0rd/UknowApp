/** Короткие подписи к необязательной доставке через мессенджеры. */
const names = { telegram: "Telegram", max: "MAX", whatsapp: "WhatsApp" };
export function messengerName(platform) {
  return names[platform] || (platform ? platform[0].toUpperCase() + platform.slice(1).toLowerCase() : "Мессенджер");
}
function recipient(error, participants = []) {
  if (typeof error === "object" && error !== null) {
    if (typeof error.name === "string" && error.name.trim()) return error.name.trim();
    const match = participants.find(person => Number(person.id) === Number(error.user_id) && person.id != null);
    if (typeof match?.full_name === "string" && match.full_name.trim()) return match.full_name.trim();
    return { teacher: "Преподаватель", student: "Ученик", admin: "Администратор" }[error.role] || "Получатель";
  }
  return "Получатель";
}
function deliveryDestination(entry) {
  return entry?.external_thread_id ? "во вкладку в группе"
    : entry?.endpoint_type === "group" ? "в группу"
    : entry?.endpoint_type === "private" ? "в личный чат с ботом"
    : "";
}
function deliveredEntries(channel, delivered, includeRecipient, participants) {
  if (!includeRecipient) return [{
    title: channel,
    description: delivered.length === 1 ? "Копия отправлена." : `Отправлено копий: ${delivered.length}.`,
    delivered: true,
  }];
  const destinations = delivered.filter((entry, index) => {
    if (entry?.external_chat_id == null) return true;
    return delivered.findIndex(copy => copy?.external_chat_id === entry.external_chat_id &&
      copy.external_thread_id === entry.external_thread_id && copy.user_id === entry.user_id) === index;
  });
  return destinations.map((entry) => {
    const name = recipient(entry, participants);
    const person = participants.find(p => p.id != null && Number(p.id) === Number(entry?.user_id));
    const role = entry?.role || person?.role;
    const destination = deliveryDestination(entry);
    const description = destination ? `Копия отправлена ${destination}.`
      : destinations.length > 1 ? "Копия отправлена. Место доставки не записано." : "Копия отправлена.";
    return {
      title: `${channel} · ${name}`,
      ...(name !== "Получатель" ? { namedRecipient: name, role, channel } : {}),
      description,
      delivered: true,
    };
  });
}
function friendlyReason(error, channel) {
  const destination = deliveryDestination(error);
  const address = destination || `в ${channel}`;
  const reason = typeof error === "string" ? error : String(error?.reason || "");
  if (/не подключ|not.connected|not linked|not_connected/i.test(reason)) {
    return `Получатель не подключил бота в ${channel}.` +
      (destination ? ` Копия ${destination} не отправлена.` : "");
  }
  if (/не удалось определить адресата|chat not found|чат не найден/i.test(reason)) {
    return destination ? `Чат не найден. Копия ${destination} не отправлена.` : `Чат в ${channel} не найден.`;
  }
  if (reason === "unknown") return `Не получилось подтвердить отправку копии ${address}.`;
  if (reason === "cancelled") return `Отправка копии ${address} отменена.`;
  if (destination === "в личный чат с ботом") return "Копия в чат с ботом не отправлена. Пользователь не подключен.";
  return `Копию ${address} не получилось отправить.`;
}
export function getDeliveryDetails(metadata, includeRecipient = false, participants = []) {
  if (!metadata || typeof metadata !== "object") return [];
  const details = [];
  const deliveries = metadata.messenger_deliveries || {};
  for (const [platform, result] of Object.entries(deliveries)) {
    if (!result || typeof result !== "object") continue;
    const channel = messengerName(platform);
    const delivered = Array.isArray(result.delivered) ? result.delivered : [];
    const errors = Array.isArray(result.errors) ? result.errors : [];
    if (delivered.length) {
      details.push(...deliveredEntries(channel, delivered, includeRecipient, participants));
    }
    for (const error of errors) {
      details.push({
        title: `${channel} · ${recipient(error, participants)}`,
        ...(includeRecipient && recipient(error, participants) !== "Получатель" ? {
          namedRecipient: recipient(error, participants),
          role: error.role || participants.find(person => Number(person.id) === Number(error?.user_id))?.role,
          channel,
        } : {}),
        description: friendlyReason(error, channel),
        delivered: false,
      });
    }
    if (!delivered.length && !errors.length && result.status === "not_connected") {
      details.push({
        title: channel,
        description: friendlyReason("not_connected", channel),
        delivered: false,
      });
    }
  }
  if (!Object.hasOwn(deliveries, "telegram")) {
    const sent = Array.isArray(metadata.telegram_deliveries) ? metadata.telegram_deliveries : [];
    const errors = Array.isArray(metadata.telegram_delivery_errors) ? metadata.telegram_delivery_errors : [];
    if (sent.length) {
      details.push(...deliveredEntries("Telegram", sent, includeRecipient, participants));
    }
    for (const error of errors) {
      details.push({
        title: `Telegram · ${recipient(error, participants)}`,
        ...(includeRecipient && recipient(error, participants) !== "Получатель" ? {
          namedRecipient: recipient(error, participants),
          role: error.role || participants.find(person => Number(person.id) === Number(error?.user_id))?.role,
          channel: "Telegram",
        } : {}),
        description: friendlyReason(error, "Telegram"),
        delivered: false,
      });
    }
  }
  return details;
}

// A complete overview is distinct from historical detail rows. Missing metadata
// is never evidence that a delivery succeeded or a recipient was unlinked.
export function getDeliveryOverview(metadata, participants = []) {
  const data = metadata || {};
  const deliveries = data.messenger_deliveries || {};
  const platforms = [...new Set(["telegram", "max", ...Object.keys(deliveries)])];
  const existing = getDeliveryDetails(data, true, participants);
  const route = entry => deliveryDestination(entry) || "в мессенджер";
  const statuses = {
    delivered: ["Доставлено", "delivered"],
    failed: ["Не доставлено", "failed"],
    not_connected: ["Не подключён", "neutral"],
    queued: ["Ожидает отправки", "pending"],
    published: ["Ожидает отправки", "pending"],
    sending: ["Отправляется", "pending"],
    partial: ["Доставлено частично", "partial"],
    unknown: ["Не подтверждено", "neutral"],
    cancelled: ["Отменено", "neutral"],
  };
  return platforms.map(platform => {
    const channel = messengerName(platform);
    const result = deliveries[platform];
    const legacy = platform === "telegram" && !result
      ? { delivered: data.telegram_deliveries || [], errors: data.telegram_delivery_errors || [] } : null;
    const source = result || legacy || {};
    const delivered = Array.isArray(source.delivered) ? source.delivered : [];
    const errors = Array.isArray(source.errors) ? source.errors : [];
    const pending = Array.isArray(source.pending) ? source.pending : [];
    let status = source.status || (delivered.length ? (errors.length ? "partial" : "delivered")
      : errors.length ? "failed" : null);
    if (!status && pending.length) status = "queued";
    const rows = existing.filter(detail => detail.title === channel || detail.title.startsWith(channel + " · "))
      .map(detail => ({ ...detail, state: detail.delivered ? "delivered" : "failed" }));
    // Match errors directly, so an unavailable connection is not confused with an API error.
    const errorOffset = rows.length - errors.length;
    errors.forEach((error, index) => {
      const row = rows[errorOffset + index];
      if (!row) return;
      const reason = typeof error === "string" ? error : String(error?.reason || "");
      if (/не подключ|not.connected|not linked|not_connected/i.test(reason)) {
        row.state = "neutral";
        row.description = "Копия в чат с ботом не отправлена. Пользователь не подключен.";
      } else if (reason === "unknown" || reason === "cancelled") {
        row.state = "neutral";
      } else if (deliveryDestination(error) === "в личный чат с ботом" && reason === "failed") {
        row.description = "Копия в чат с ботом не отправлена. Причина не подтверждена.";
      }
    });
    for (const entry of pending) {
      rows.push({ title: `${channel} · ${recipient(entry, participants)}`,
        description: `Копия ${route(entry)} ожидает отправки.`, state: "pending" });
    }
    if (!rows.length) {
      const descriptions = {
        not_connected: "Получатель не подключил бота.",
        queued: "Копия ожидает отправки.",
        published: "Копия ожидает отправки.",
        sending: "Копия отправляется.",
        failed: "Копия не доставлена.",
        unknown: "Результат отправки не подтверждён.",
        cancelled: "Отправка отменена.",
        delivered: "Доставка подтверждена, адрес не записан.",
        partial: "Не все копии доставлены.",
      };
      rows.push({ title: channel, description: descriptions[status] ||
        "Для этого сообщения сведения о доставке не записаны.", state: statuses[status]?.[1] || "neutral" });
    } else if (["queued", "published", "sending"].includes(status) && !pending.length) {
      rows.push({ title: channel, description: "Ожидается результат остальных копий.", state: "pending" });
    }
    const [label, state] = statuses[status] || ["Нет данных", "neutral"];
    return { channel, label, state, rows };
  });
}
