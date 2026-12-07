import assert from "node:assert/strict";
import test from "node:test";
import { getDeliveryOverview, getDeliveryParticipantOverview, hasInternalDeliveryError, getMessageDeliverySummary, getReadReceiptState } from "./deliveryPresentation.js";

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
  assert.equal(people[0].sender, true);
  assert.deepEqual(people[0].rows, []);
  assert.equal(people[1].rows[0].label, "Отправлено");
  assert.deepEqual(people.map(person => person.name), ["Алина", "Анна"]);
});

test("a legacy receipt for one recipient is not attributed to the other", () => {
  const people = getDeliveryParticipantOverview({ telegram_deliveries: [{ user_id: 2 }] }, [
    { id: 2, role: "student", full_name: "Анна" },
    { id: 3, role: "teacher", full_name: "Алина" },
  ], "admin");
  assert.equal(people[0].rows[0].label, "Отправлено");
  assert.equal(people[1].rows[0].label, "Не отправлено");
});

test("modern channel records take precedence over old Telegram metadata", () => {
  const data = { messenger_deliveries: { telegram: { status: "failed" } },
    telegram_deliveries: [{ user_id: 2 }] };
  assert.equal(getDeliveryOverview(data)[0].label, "Не отправлено");
});

test("legacy aggregate send is assigned only to a single possible recipient", () => {
  const metadata = { messenger_deliveries: { max: { status: "delivered" } } };
  const participants = [{ id: 2, role: "student", full_name: "Анна" },
    { id: 3, role: "teacher", full_name: "Алина" }];
  assert.equal(getDeliveryParticipantOverview(metadata, participants, "teacher")[1].rows[1].label, "Отправлено");
  assert.ok(getDeliveryParticipantOverview(metadata, participants, "admin")
    .every(person => person.rows[1].label === "Не отправлено"));
  const personal = getDeliveryParticipantOverview(metadata, [participants[0]], "student", true);
  assert.equal(personal[0].sender, true);
  assert.deepEqual(personal[0].rows, []);
});

test("internal delivery appears in details only for an explicit failure", () => {
  assert.equal(hasInternalDeliveryError("failed"), true);
  for (const status of ["delivered", "pending", "unknown", "saved", null, undefined]) {
    assert.equal(hasInternalDeliveryError(status), false);
  }
});

test("sender precedes recipient regardless of the incoming participant order", () => {
  const participants = [{ id: 2, role: "student", full_name: "Анна" },
    { id: 3, role: "teacher", full_name: "Алина" }];
  for (const senderRole of ["student", "teacher"]) {
    for (const list of [participants, [...participants].reverse()]) {
      const people = getDeliveryParticipantOverview({}, list, senderRole);
      assert.equal(people[0].role, senderRole);
      assert.equal(people[0].sender, true);
      assert.equal(people[1].sender, false);
      assert.deepEqual(people[0].rows, []);
      assert.deepEqual(people[1].rows.map(row => row.channel), ["Telegram", "MAX"]);
    }
  }
  const admin = getDeliveryParticipantOverview({}, participants, "admin", false, "Админ");
  assert.equal(admin[0].name, "Админ");
  assert.equal(admin[0].sender, true);
  assert.equal(admin[1].sender, false);
  assert.equal(admin[2].sender, false);
});

test("group delivery requires every attachment to reach the recipient", () => {
  const participants = [{ id: 2, role: "student", full_name: "Анна" },
    { id: 3, role: "teacher", full_name: "Алина" }];
  const sent = { sender_role: "student", sender: "Анна", metadata: { messenger_deliveries: {
    telegram: { delivered: [{ user_id: 3 }] },
    max: { delivered: [{ user_id: 3 }] },
  } } };
  const failed = { sender_role: "student", sender: "Анна", metadata: { messenger_deliveries: {
    telegram: { delivered: [{ user_id: 3 }] },
    max: { errors: [{ user_id: 3 }] },
  } } };
  const result = getMessageDeliverySummary([sent, failed], participants);
  assert.deepEqual(result.people.map(person => person.name), ["Анна", "Алина"]);
  assert.deepEqual(result.people[1].rows.map(row => row.state), ["delivered", "partial"]);
  assert.equal(result.complete, false);
  assert.equal(result.visible, true);
  assert.equal(getMessageDeliverySummary([sent, sent], participants).complete, true);
  assert.equal(getMessageDeliverySummary([sent, { ...sent, delivery_status: "failed" }], participants).internalError, true);
  const missing = getMessageDeliverySummary([sent, { sender_role: "student" }], participants);
  assert.equal(missing.people[1].rows[0].state, "partial");
  assert.equal(getMessageDeliverySummary([{ sender_role: "admin" }], [participants[0]], true).visible, false);
});

test("group read receipt represents all attachments and preserves failures", () => {
  const read = { delivery_status: "delivered", panel_read_at: "2026-12-07T10:00:00Z" };
  const unread = { delivery_status: "delivered", panel_read_at: null };
  assert.equal(getReadReceiptState([]), null);
  assert.equal(getReadReceiptState([read, read]), "read");
  assert.equal(getReadReceiptState([read, unread]), "delivered");
  assert.equal(getReadReceiptState([read, { delivery_status: "pending" }]), "pending");
  assert.equal(getReadReceiptState([read, { delivery_status: "failed" }]), "failed");
});
