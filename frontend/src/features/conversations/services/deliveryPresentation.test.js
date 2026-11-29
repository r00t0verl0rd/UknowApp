import assert from "node:assert/strict";
import test from "node:test";
import { getDeliveryDetails, getDeliveryOverview, getDeliveryParticipantOverview } from "./deliveryPresentation.js";

test("plain Russian description for unlinked Telegram recipient", () => {
  const details = getDeliveryDetails({
    messenger_deliveries: { telegram: {
      status: "not_connected", delivered: [],
      errors: [{ name: "Профессор", role: "teacher", reason: "Аккаунт получателя не подключён к TELEGRAM" }],
    } },
  });
  assert.deepEqual(details, [{
    title: "Telegram · Профессор",
    description: "Получатель не подключил бота в Telegram.",
    delivered: false,
  }]);
});
test("partial delivery leads with successful copies, never raw error codes", () => {
  assert.deepEqual(getDeliveryDetails({
    messenger_deliveries: {
      telegram: { delivered: [{ user_id: 1 }], errors: [{ role: "student", reason: "ошибка TELEGRAM (TelegramForbiddenError)" }] },
    },
  }), [
    { title: "Telegram", description: "Копия отправлена.", delivered: true },
    { title: "Telegram · Ученик", description: "Копию в Telegram не получилось отправить.", delivered: false },
  ]);
});
test("legacy Telegram logs still work and duplicate modern results are not shown", () => {
  assert.equal(getDeliveryDetails({
    telegram_delivery_errors: [{ name: "Анна", reason: "Аккаунт получателя не подключён к TELEGRAM" }],
  })[0].description, "Получатель не подключил бота в Telegram.");
  assert.equal(getDeliveryDetails({
    messenger_deliveries: { telegram: { delivered: [{ user_id: 1 }] } },
    telegram_deliveries: [{ user_id: 1 }],
  }).length, 1);
  assert.deepEqual(getDeliveryDetails({}), []);
});

test("successful messenger copy identifies teacher or student by name", () => {
  assert.deepEqual(getDeliveryDetails({
    messenger_deliveries: { telegram: {
      delivered: [{ user_id: 14, name: "Профессор", role: "teacher" }],
      errors: [{ user_id: 22, name: "Падаван", role: "student", reason: "not_connected" }],
    } },
  }, true), [
    { title: "Telegram · Профессор", namedRecipient: "Профессор", role: "teacher", channel: "Telegram",
      description: "Копия отправлена.", delivered: true },
    { title: "Telegram · Падаван", namedRecipient: "Падаван", role: "student", channel: "Telegram",
      description: "Получатель не подключил бота в Telegram.", delivered: false },
  ]);
});

test("historical delivery IDs resolve to actual participants and never falsely credit another", () => {
  const participants = [
    { id: 14, full_name: "Профессор", role: "teacher" },
    { id: 22, full_name: "Падаван", role: "student" },
  ];
  const metadata = {
    messenger_deliveries: { telegram: { delivered: [{ user_id: 14 }] } },
  };
  assert.equal(getDeliveryDetails(metadata, true, participants)[0].title, "Telegram · Профессор");
  assert.equal(getDeliveryDetails(metadata, true, participants)[0].role, "teacher");
  assert.equal(getDeliveryDetails(metadata, true, [participants[1]])[0].title, "Telegram · Получатель");
  assert.equal(getDeliveryDetails({ telegram_deliveries: [{ user_id: 22 }] }, true, participants)[0].title,
    "Telegram · Падаван");
  const multiple = getDeliveryDetails({
    messenger_deliveries: { telegram: { delivered: [{ user_id: 14 }, { user_id: 22 }] } },
  }, true, participants);
  assert.deepEqual(multiple.map(item => item.title), ["Telegram · Профессор", "Telegram · Падаван"]);
});

test("MAX deliveries are shown by name with their own status", () => {
  assert.deepEqual(getDeliveryDetails({
    messenger_deliveries: {
      max: {
        delivered: [{ user_id: 14, name: "Профессор", role: "teacher" }],
        errors: [{ user_id: 22, name: "Падаван", role: "student", reason: "not_connected" }],
      },
    },
  }, true), [
    {
      title: "MAX · Профессор",
      namedRecipient: "Профессор",
      role: "teacher",
      channel: "MAX",
      description: "Копия отправлена.",
      delivered: true,
    },
    {
      title: "MAX · Падаван",
      namedRecipient: "Падаван",
      role: "student",
      channel: "MAX",
      description: "Получатель не подключил бота в MAX.",
      delivered: false,
    },
  ]);
});

test("failed private bot copy uses the requested wording without changing other routes", () => {
  for (const platform of ["telegram", "max"]) {
    const details = getDeliveryDetails({
      messenger_deliveries: { [platform]: {
        errors: [
          { endpoint_type: "private", reason: "failed" },
          { endpoint_type: "group", external_thread_id: "47", reason: "failed" },
          { endpoint_type: "private", reason: "unknown" },
        ],
      } },
    });
    assert.equal(details[0].description, "Копия в чат с ботом не отправлена. Пользователь не подключен.");
    assert.equal(details[1].description, "Копию во вкладку в группе не получилось отправить.");
    assert.equal(details[2].description, "Копия в личный чат с ботом не отправлена.");
  }
});

test("send overview shows both messengers and only binary send results", () => {
  const overview = getDeliveryOverview({ messenger_deliveries: {
    max: { status: "failed", errors: [{ user_id: 2, endpoint_type: "private", reason: "failed" }] },
  } });
  assert.deepEqual(overview, [
    { channel: "Telegram", label: "Не отправлено", state: "failed" },
    { channel: "MAX", label: "Не отправлено", state: "failed" },
  ]);
});

test("successful provider send and unlinked account have different statuses", () => {
  assert.deepEqual(getDeliveryOverview({ messenger_deliveries: {
    telegram: { status: "delivered", delivered: [{ user_id: 2 }] },
    max: { status: "not_connected", errors: [{ user_id: 2, reason: "not_connected" }] },
  } }), [
    { channel: "Telegram", label: "Отправлено", state: "delivered" },
    { channel: "MAX", label: "Не отправлено", state: "failed" },
  ]);
});

test("a successful copy counts as a send even if another route failed or is pending", () => {
  const overview = getDeliveryOverview({ messenger_deliveries: {
    telegram: { status: "queued", delivered: [{ user_id: 2 }], pending: [{ user_id: 2 }] },
    max: { status: "partial", delivered: [{ user_id: 2 }], errors: [{ user_id: 2 }] },
  } });
  assert.equal(overview[0].label, "Отправлено");
  assert.equal(overview[1].label, "Отправлено");
  assert.equal(getDeliveryOverview({ telegram_deliveries: [{ user_id: 2 }] })[0].label, "Отправлено");
  for (const status of ["queued", "published", "sending", "unknown", "cancelled"]) {
    assert.equal(getDeliveryOverview({ messenger_deliveries: { telegram: { status } } })[0].label, "Не отправлено");
  }
});

test("administrator delivery shows both participant names with their own statuses", () => {
  const participants = [
    { id: 2, full_name: "Анна", role: "student" },
    { id: 3, full_name: "Алина", role: "teacher" },
  ];
  const people = getDeliveryParticipantOverview({ messenger_deliveries: {
    telegram: { status: "partial", delivered: [{ user_id: 2 }], errors: [{ user_id: 3, reason: "failed" }] },
    max: { status: "queued", pending: [{ user_id: 3 }], errors: [{ user_id: 2, reason: "not_connected" }] },
  } }, participants, "admin");
  assert.deepEqual(people.map(person => [person.name, person.rows.map(row => row.label)]), [
    ["Анна", ["Отправлено", "Не отправлено"]],
    ["Алина", ["Не отправлено", "Не отправлено"]],
  ]);
});

test("sender is named but is never shown as a failed recipient", () => {
  const people = getDeliveryParticipantOverview({ messenger_deliveries: {
    telegram: { delivered: [{ user_id: 2 }], status: "delivered" },
  } }, [{ id: 2, role: "student", full_name: "Анна" },
    { id: 3, role: "teacher", full_name: "Алина" }], "teacher");
  assert.equal(people[0].rows[0].label, "Отправлено");
  assert.equal(people[1].sender, true);
  assert.deepEqual(people[1].rows, []);
});

test("a legacy receipt for one recipient is not attributed to the other", () => {
  const people = getDeliveryParticipantOverview({ telegram_deliveries: [{ user_id: 2 }] }, [
    { id: 2, role: "student", full_name: "Анна" },
    { id: 3, role: "teacher", full_name: "Алина" },
  ], "admin");
  assert.equal(people[0].rows[0].label, "Отправлено");
  assert.equal(people[1].rows[0].label, "Не отправлено");
});
