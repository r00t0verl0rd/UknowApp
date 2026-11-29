import assert from "node:assert/strict";
import test from "node:test";
import { getDeliveryDetails, getDeliveryOverview } from "./deliveryPresentation.js";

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
    assert.equal(details[2].description, "Не получилось подтвердить отправку копии в личный чат с ботом.");
  }
});

test("delivery overview always shows Telegram and MAX including missing information", () => {
  const overview = getDeliveryOverview({ messenger_deliveries: {
    max: { status: "failed", errors: [{ user_id: 2, endpoint_type: "private", reason: "failed" }] },
  } }, [{ id: 2, full_name: "Анна", role: "student" }]);
  assert.deepEqual(overview.map(item => [item.channel, item.label]), [
    ["Telegram", "Нет данных"], ["MAX", "Не доставлено"],
  ]);
  assert.match(overview[1].rows[0].description, /Причина не подтверждена/);
});

test("delivery overview distinguishes pending routes and unlinked recipient", () => {
  const overview = getDeliveryOverview({ messenger_deliveries: {
    telegram: { status: "queued", delivered: [
      { user_id: 2, external_chat_id: "group", external_thread_id: "47", endpoint_type: "group" },
    ], pending: [{ user_id: 2, endpoint_type: "private" }] },
    max: { status: "not_connected", errors: [{ user_id: 2, reason: "not_connected", endpoint_type: "private" }] },
  } }, [{ id: 2, full_name: "Анна", role: "student" }]);
  assert.equal(overview[0].label, "Ожидает отправки");
  assert.deepEqual(overview[0].rows.map(row => row.state), ["delivered", "pending"]);
  assert.match(overview[0].rows[0].description, /во вкладку/);
  assert.match(overview[0].rows[1].description, /личный чат/);
  assert.equal(overview[1].label, "Не подключён");
  assert.equal(overview[1].rows[0].description, "Копия в чат с ботом не отправлена. Пользователь не подключен.");
});
