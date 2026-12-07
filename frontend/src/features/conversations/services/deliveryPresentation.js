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


export function hasExternalDelivery(metadata) {
  return Boolean(Object.keys(metadata?.messenger_deliveries || {}).length ||
    metadata?.telegram_deliveries?.length || metadata?.telegram_delivery_errors?.length);
}

// A group is delivered only when every file was sent to the same recipient
// through the same messenger. Missing receipts cannot imply success.
function combineRows(rowLists) {
  const channels = [...new Set(rowLists.flatMap(rows => rows.map(row => row.channel)))];
  return channels.map(channel => {
    const sent = rowLists.filter(rows => rows.some(row =>
      row.channel === channel && row.state === "delivered")).length;
    return {
      channel,
      state: sent === rowLists.length ? "delivered" : sent ? "partial" : "failed",
      label: sent === rowLists.length ? "Отправлено" : sent ? "Отправлено частично" : "Не отправлено",
    };
  });
}

export function getMessageDeliverySummary(messages, participants = [], personalChat = false) {
  const items = messages.filter(Boolean);
  const internalError = items.some(message => hasInternalDeliveryError(message.delivery_status));
  const external = items.length > 0 && (!personalChat ||
    items.some(message => hasExternalDelivery(message.metadata)));
  const details = external ? combineRows(items.map(message => getDeliveryOverview(message.metadata))) : [];
  const perMessage = external ? items.map(message => getDeliveryParticipantOverview(
    message.metadata, participants, message.sender_role, personalChat, message.sender,
  )) : [];
  // Grouping guarantees one sender; participant ordering is stable.
  const people = (perMessage[0] || []).map((person, index) => ({
    ...person, rows: combineRows(perMessage.map(list => list[index]?.rows || [])),
  }));
  const rows = people.length ? people.flatMap(person => person.rows) : details;
  return { people, details, internalError, visible: internalError || external,
    complete: !internalError && rows.every(row => row.state === "delivered") };
}

// One receipt per outgoing message or attachment group. Never mark the
// whole group as read when only some of its files have been read.
export function getReadReceiptState(messages) {
  const items = messages.filter(Boolean);
  if (!items.length) return null;
  if (items.some(message => message.delivery_status === "failed")) return "failed";
  if (items.every(message => Boolean(message.panel_read_at))) return "read";
  if (items.some(message => message.delivery_status === "pending")) return "pending";
  return "delivered";
}
