/** Show only recorded sends; never infer a send from an account connection. */
const names = { telegram: "Telegram", max: "MAX", whatsapp: "WhatsApp" };
export function messengerName(platform) {
  return names[platform] || (platform ? platform[0].toUpperCase() + platform.slice(1).toLowerCase() : "Мессенджер");
}

function entries(source, key) {
  return Array.isArray(source?.[key]) ? source[key] : [];
}

function platforms(data) {
  return [...new Set(["telegram", "max", ...Object.keys(data.messenger_deliveries || {})])];
}

function channelData(data, platform) {
  return data.messenger_deliveries?.[platform] || (platform === "telegram" ? {
    delivered: data.telegram_deliveries || [],
    errors: data.telegram_delivery_errors || [],
  } : {});
}

function sendRow(platform, sent) {
  return {
    channel: messengerName(platform),
    label: sent ? "Отправлено" : "Не отправлено",
    state: sent ? "delivered" : "failed",
  };
}

export function getDeliveryOverview(metadata) {
  const data = metadata || {};
  return platforms(data).map(platform => {
    const source = channelData(data, platform);
    return sendRow(platform, entries(source, "delivered").length > 0 || source.status === "delivered");
  });
}

// A successful send belongs to its recipient. Legacy aggregate-only statuses
// may be attributed only when there is exactly one possible recipient.
export function getDeliveryParticipantOverview(metadata, participants = [], senderRole, personalChat = false, senderName) {
  const data = metadata || {};
  const people = participants.filter(Boolean);
  const isSender = person => personalChat ? senderRole !== "admin" : person.role === senderRole;
  const singleRecipient = people.filter(person => !isSender(person)).length === 1;
  const channels = platforms(data).map(platform => {
    const source = channelData(data, platform);
    return {
      platform,
      sent: entries(source, "delivered"),
      aggregateSent: source.status === "delivered" &&
        !["delivered", "errors", "pending"].some(key => entries(source, key).length),
    };
  });

  function matches(entry, person) {
    if (entry?.user_id != null) return person.id != null && String(entry.user_id) === String(person.id);
    if (entry?.name) return entry.name.trim() === person.full_name?.trim();
    if (entry?.role) return entry.role === person.role;
    return singleRecipient;
  }

  const overview = people.map(person => {
    const sender = isSender(person);
    const name = person.full_name || person.name ||
      ({ teacher: "Преподаватель", student: "Ученик", admin: "Администратор" })[person.role] || "Получатель";
    const rows = sender ? [] : channels.map(({ platform, sent, aggregateSent }) =>
      sendRow(platform, sent.some(entry => matches(entry, person)) || (singleRecipient && aggregateSent)));
    return { name, role: person.role, sender, rows };
  });
  // An administrator can send into a student/teacher conversation without
  // being included in the list of external recipients.
  if (!overview.some(person => person.sender) && senderName) {
    overview.unshift({ name: senderName, role: senderRole, sender: true, rows: [] });
  }
  return overview.sort((a, b) => Number(b.sender) - Number(a.sender));
}

// The internal channel is implicit in this dialog; surface only actual errors.
export function hasInternalDeliveryError(status) {
  return status === "failed";
}
