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

// Compact, channel-level result. A connection alone is not a delivery receipt.
export function getDeliveryOverview(metadata) {
  const data = metadata || {};
  const deliveries = data.messenger_deliveries || {};
  const platforms = [...new Set(["telegram", "max", ...Object.keys(deliveries)])];
  return platforms.map(platform => {
    const source = deliveries[platform] || (platform === "telegram" ? {
      delivered: data.telegram_deliveries || [], errors: data.telegram_delivery_errors || [],
    } : {});
    const delivered = Array.isArray(source.delivered) && source.delivered.length > 0;
    const errors = Array.isArray(source.errors) && source.errors.length > 0;
    const pending = Array.isArray(source.pending) && source.pending.length > 0;
    const status = source.status;
    let label = "Не подтверждено", state = "neutral";
    if (pending || ["queued", "published", "sending"].includes(status)) {
      label = "Отправляется";
      state = "pending";
    } else if (status === "partial" || (delivered && errors)) {
      label = "Частично доставлено";
      state = "partial";
    } else if (status === "delivered" || (delivered && !errors)) {
      label = "Доставлено";
      state = "delivered";
    } else if (["not_connected", "failed", "cancelled"].includes(status) || errors) {
      label = "Не доставлено";
      state = "failed";
    }
    return { channel: messengerName(platform), label, state };
  });
}

// A delivery receipt belongs to a recipient, not to everyone in the conversation.
export function getDeliveryParticipantOverview(metadata, participants = [], senderRole, senderName, personalChat = false) {
  const people = participants.filter(Boolean);
  const recipients = people.filter(person => personalChat
    ? senderRole === "admin" : person.role !== senderRole);
  const data = metadata || {};
  const deliveries = data.messenger_deliveries || {};
  const platforms = [...new Set(["telegram", "max", ...Object.keys(deliveries)])];
  const matches = (entry, person) => {
    if (entry?.user_id != null) return person.id != null && String(entry.user_id) === String(person.id);
    if (entry?.name) return entry.name.trim() === person.full_name?.trim();
    if (entry?.role) return entry.role === person.role;
    return recipients.length === 1;
  };
  return people.map(person => {
    const isSender = personalChat ? senderRole !== "admin" : person.role === senderRole;
    const name = person.full_name || person.name || recipient(person);
    if (isSender) return { name, role: person.role, sender: true, rows: [] };
    const filtered = {};
    for (const platform of platforms) {
      const source = deliveries[platform] || (platform === "telegram" ? {
        delivered: data.telegram_deliveries || [], errors: data.telegram_delivery_errors || [],
      } : {});
      const all = key => Array.isArray(source[key]) ? source[key] : [];
      const delivered = all("delivered").filter(entry => matches(entry, person));
      const errors = all("errors").filter(entry => matches(entry, person));
      const pending = all("pending").filter(entry => matches(entry, person));
      const anyEntries = ["delivered", "errors", "pending"].some(key => all(key).length);
      let status;
      if (pending.length) status = "queued";
      else if (delivered.length && errors.length) status = "partial";
      else if (delivered.length) status = "delivered";
      else if (errors.length) status = "failed";
      // Legacy aggregate-only statuses cannot be assigned to multiple recipients.
      else if (!anyEntries && recipients.length === 1) status = source.status;
      if (recipients.length === 1 && ["queued", "published", "sending"].includes(source.status)) {
        status = source.status;
      }
      filtered[platform] = { delivered, errors, pending, status };
    }
    return { name, role: person.role, sender: false, rows: getDeliveryOverview({ messenger_deliveries: filtered }) };
  });
}
