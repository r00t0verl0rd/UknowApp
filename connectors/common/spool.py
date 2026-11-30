"""Durable, connector-local transport inbox (not the UknowApp database)."""
import asyncio
import json
import sqlite3
import time
from pathlib import Path
from uuid import uuid4

MAX_EVENTS = 10000
EVENT_RECEIPT_TTL = 7 * 24 * 60 * 60
UNLINKED_NOTICE_INTERVAL = 60


class EventSpool:
    def __init__(self, path, namespace):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS state (namespace TEXT PRIMARY KEY, cursor INTEGER)")
        self.db.execute("""CREATE TABLE IF NOT EXISTS events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, namespace TEXT NOT NULL,
            event_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL)""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS processed_events (
            namespace TEXT NOT NULL, event_id TEXT NOT NULL, processed_at REAL NOT NULL,
            PRIMARY KEY(namespace,event_id))""")
        self.db.execute("CREATE INDEX IF NOT EXISTS processed_events_age ON processed_events(processed_at)")
        self.db.execute("""CREATE TABLE IF NOT EXISTS unlinked_notices (
            namespace TEXT NOT NULL, actor TEXT NOT NULL, sent_at REAL NOT NULL,
            PRIMARY KEY(namespace,actor))""")
        self._last_receipt_cleanup = 0
        self.db.execute("CREATE TABLE IF NOT EXISTS deliveries (namespace TEXT NOT NULL, id TEXT NOT NULL, result TEXT, PRIMARY KEY(namespace,id))")
        self.db.execute("CREATE TABLE IF NOT EXISTS selections (namespace TEXT NOT NULL, actor TEXT NOT NULL, conversation INTEGER, PRIMARY KEY(namespace,actor))")
        self.db.execute("CREATE TABLE IF NOT EXISTS inbound_pending (namespace TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, published REAL, PRIMARY KEY(namespace,id))")
        self.db.execute("CREATE TABLE IF NOT EXISTS delivery_claims (namespace TEXT NOT NULL, id TEXT NOT NULL, claim TEXT NOT NULL, PRIMARY KEY(namespace,id))")
        self.db.execute("CREATE TABLE IF NOT EXISTS panels (namespace TEXT NOT NULL, actor TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(namespace,actor))")
        self.db.execute("""CREATE TABLE IF NOT EXISTS forum_invitations (
            namespace TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL,
            PRIMARY KEY(namespace,chat))""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS forum_pauses (
            namespace TEXT NOT NULL, chat TEXT NOT NULL, PRIMARY KEY(namespace,chat))""")
        self.db.execute("""CREATE TABLE IF NOT EXISTS panel_refreshes (
            namespace TEXT NOT NULL, actor TEXT NOT NULL, generation TEXT NOT NULL,
            PRIMARY KEY(namespace,actor))""")
        self.db.commit()
        self.namespace = namespace
        self.changed = asyncio.Event()
        self.inbound_changed = asyncio.Event()

    def cursor(self):
        row = self.db.execute("SELECT cursor FROM state WHERE namespace=?", (self.namespace,)).fetchone()
        return row[0] if row else None

    def count(self):
        return self.db.execute("SELECT count(*) FROM events WHERE namespace=?", (self.namespace,)).fetchone()[0]

    def append(self, updates, cursor):
        # Сохраняем событие и смещение до подтверждения провайдеру.
        now = time.time()
        cutoff = now - EVENT_RECEIPT_TTL
        with self.db:
            if now - self._last_receipt_cleanup >= 3600:
                self.db.execute("DELETE FROM processed_events WHERE processed_at < ?", (cutoff,))
                self._last_receipt_cleanup = now
            self.db.executemany("""INSERT OR IGNORE INTO events (namespace,event_id,payload)
                SELECT ?,?,? WHERE NOT EXISTS (
                    SELECT 1 FROM processed_events WHERE namespace=? AND event_id=? AND processed_at>=?
                )""", [
                (self.namespace, event_id, json.dumps(payload, ensure_ascii=False),
                 self.namespace, event_id, cutoff)
                for event_id, payload in updates
            ])
            self.db.execute("""INSERT INTO state(namespace,cursor) VALUES (?,?)
                ON CONFLICT(namespace) DO UPDATE SET cursor=excluded.cursor""", (self.namespace, cursor))
        self.changed.set()

    def batch(self, limit=64):
        rows = self.db.execute("SELECT event_id,payload FROM events WHERE namespace=? ORDER BY seq LIMIT ?",
                               (self.namespace, limit)).fetchall()
        return [(ident, json.loads(payload)) for ident, payload in rows]

    def remember_inbound(self, event):
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO inbound_pending(namespace,id,payload) VALUES (?,?,?)",
                            (self.namespace, event["id"], json.dumps(event, ensure_ascii=False)))
        self.inbound_changed.set()

    def mark_published(self, ident):
        with self.db:
            self.db.execute("UPDATE inbound_pending SET published=? WHERE namespace=? AND id=?",
                            (time.time(), self.namespace, ident))

    def pending_inbound(self, age=900, limit=50):
        rows = self.db.execute("SELECT id,payload,published FROM inbound_pending WHERE namespace=? AND (published IS NULL OR published<=?) ORDER BY rowid LIMIT ?",
                               (self.namespace, time.time() - age, limit)).fetchall()
        return [(ident, json.loads(payload), published) for ident, payload, published in rows]

    def inbound_count(self):
        return self.db.execute("SELECT count(*) FROM inbound_pending WHERE namespace=?", (self.namespace,)).fetchone()[0]

    def accept_inbound(self, ident, route_confirmed=False, *, accepted=False):
        with self.db:
            row = self.db.execute("SELECT payload FROM inbound_pending WHERE namespace=? AND id=?",
                                  (self.namespace, ident)).fetchone()
            event = json.loads(row[0]) if row else {}
            if route_confirmed and event.get("pending_topic"):
                self.db.execute("DELETE FROM forum_invitations WHERE namespace=? AND chat=? AND thread=?",
                                (self.namespace, event["chat_id"], event["thread_id"]))
            actor = event.get("actor")
            # Teacher events carry the explicitly selected conversation. Persist
            # the refresh intent atomically with removing the acknowledged event.
            refresh = bool(accepted and actor and event.get("conversation_id") is not None
                           and event.get("channel") == "private")
            if refresh:
                self.db.execute("""INSERT INTO panel_refreshes(namespace,actor,generation) VALUES (?,?,?)
                    ON CONFLICT(namespace,actor) DO UPDATE SET generation=excluded.generation""",
                    (self.namespace, actor, uuid4().hex))
            self.db.execute("DELETE FROM inbound_pending WHERE namespace=? AND id=?",
                            (self.namespace, ident))
            return refresh

    def pending_panel_refreshes(self):
        return dict(self.db.execute("SELECT actor,generation FROM panel_refreshes WHERE namespace=?",
                                    (self.namespace,)).fetchall())

    def finish_panel_refresh(self, actor, generation):
        with self.db:
            self.db.execute("DELETE FROM panel_refreshes WHERE namespace=? AND actor=? AND generation=?",
                            (self.namespace, actor, generation))

    def ack(self, event_id):
        with self.db:
            # Provider redelivery after ack must not repeat commands or bot replies.
            # Synthetic forum retries deliberately reuse their ID and must remain repeatable.
            if not event_id.startswith(f"{self.namespace}:forum-retry:"):
                self.db.execute("""INSERT OR IGNORE INTO processed_events(namespace,event_id,processed_at)
                    SELECT namespace,event_id,? FROM events WHERE namespace=? AND event_id=?""",
                                (time.time(), self.namespace, event_id))
            self.db.execute("DELETE FROM events WHERE namespace=? AND event_id=?", (self.namespace, event_id))
        self.changed.set()

    def unlinked_notice_due(self, actor, *, explicit=False):
        row = self.db.execute("SELECT sent_at FROM unlinked_notices WHERE namespace=? AND actor=?",
                              (self.namespace, actor)).fetchone()
        return row is None or (explicit and time.time() - row[0] >= UNLINKED_NOTICE_INTERVAL)

    def mark_unlinked_notice(self, actor):
        with self.db:
            self.db.execute("""INSERT INTO unlinked_notices(namespace,actor,sent_at) VALUES (?,?,?)
                ON CONFLICT(namespace,actor) DO UPDATE SET sent_at=excluded.sent_at""",
                            (self.namespace, actor, time.time()))

    def clear_unlinked_notice(self, actor):
        with self.db:
            self.db.execute("DELETE FROM unlinked_notices WHERE namespace=? AND actor=?",
                            (self.namespace, actor))

    def close(self):
        self.db.close()

    def delivery(self, job_id):
        row = self.db.execute("SELECT result FROM deliveries WHERE namespace=? AND id=?",
                              (self.namespace, job_id)).fetchone()
        if row is None:
            return None
        return json.loads(row[0]) if row[0] else {"id": job_id, "status": "unknown"}

    def prepare_delivery(self, job_id):
        # Сохраняем claim до RPC; повтор безопасен, пока отправка не началась.
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO delivery_claims(namespace,id,claim) VALUES (?,?,?)",
                            (self.namespace, job_id, uuid4().hex))
        return self.db.execute("SELECT claim FROM delivery_claims WHERE namespace=? AND id=?",
                               (self.namespace, job_id)).fetchone()[0]

    def forget_claim(self, job_id):
        with self.db:
            self.db.execute("DELETE FROM delivery_claims WHERE namespace=? AND id=?", (self.namespace, job_id))

    def begin_delivery(self, job_id):
        with self.db:
            self.db.execute("INSERT INTO deliveries(namespace,id,result) VALUES (?,?,NULL)",
                            (self.namespace, job_id))

    def record_delivery_part(self, job_id, external_id):
        # При сбое сохраняем доставленные части, не отправляя их повторно.
        receipt = self.delivery(job_id)
        ids = list((receipt or {}).get("external_message_ids", []))
        if external_id not in ids:
            ids.append(external_id)
        with self.db:
            self.db.execute("UPDATE deliveries SET result=? WHERE namespace=? AND id=?",
                            (json.dumps({"id": job_id, "status": "unknown", "external_message_ids": ids}),
                             self.namespace, job_id))

    def retry_rejected_delivery(self, job_id):
        """A definite provider rejection did not create an external message."""
        with self.db:
            self.db.execute("DELETE FROM deliveries WHERE namespace=? AND id=? AND result IS NULL",
                            (self.namespace, job_id))

    def finish_delivery(self, job_id, receipt):
        with self.db:
            self.db.execute("UPDATE deliveries SET result=? WHERE namespace=? AND id=?",
                            (json.dumps(receipt), self.namespace, job_id))
            self.db.execute("DELETE FROM delivery_claims WHERE namespace=? AND id=?", (self.namespace, job_id))

    def select_conversation(self, actor, conversation):
        with self.db:
            self.db.execute("""INSERT INTO selections(namespace,actor,conversation) VALUES (?,?,?)
                ON CONFLICT(namespace,actor) DO UPDATE SET conversation=excluded.conversation""",
                (self.namespace, actor, conversation))

    def selected_conversation(self, actor):
        row = self.db.execute("SELECT conversation FROM selections WHERE namespace=? AND actor=?",
                              (self.namespace, actor)).fetchone()
        return row[0] if row else None

    def panel(self, actor):
        row = self.db.execute("SELECT payload FROM panels WHERE namespace=? AND actor=?",
                              (self.namespace, actor)).fetchone()
        return json.loads(row[0]) if row else {}

    def save_panel(self, actor, panel):
        with self.db:
            self.db.execute("""INSERT INTO panels(namespace,actor,payload) VALUES (?,?,?)
                ON CONFLICT(namespace,actor) DO UPDATE SET payload=excluded.payload""",
                (self.namespace, actor, json.dumps(panel)))

    def forum_topic(self, chat):
        row = self.db.execute("SELECT thread FROM forum_invitations WHERE namespace=? AND chat=?",
                              (self.namespace, chat)).fetchone()
        return row[0] if row else None

    def remember_forum_topic(self, chat, thread):
        with self.db:
            self.db.execute("""INSERT INTO forum_invitations(namespace,chat,thread) VALUES (?,?,?)
                ON CONFLICT(namespace,chat) DO UPDATE SET thread=excluded.thread""",
                            (self.namespace, chat, thread))

    def forget_forum_topic(self, chat):
        with self.db:
            self.db.execute("DELETE FROM forum_invitations WHERE namespace=? AND chat=?",
                            (self.namespace, chat))

    def pause_forum(self, chat, paused):
        with self.db:
            if paused:
                self.db.execute("INSERT OR IGNORE INTO forum_pauses(namespace,chat) VALUES (?,?)",
                                (self.namespace, chat))
            else:
                self.db.execute("DELETE FROM forum_pauses WHERE namespace=? AND chat=?",
                                (self.namespace, chat))

    def forum_paused(self, chat):
        return self.db.execute("SELECT 1 FROM forum_pauses WHERE namespace=? AND chat=?",
                               (self.namespace, chat)).fetchone() is not None

    def pending_forum_chats(self):
        return [row[0] for row in self.db.execute("""
            SELECT f.chat FROM forum_invitations f
            WHERE f.namespace=? AND NOT EXISTS (
                SELECT 1 FROM forum_pauses p WHERE p.namespace=f.namespace AND p.chat=f.chat
            ) ORDER BY f.chat
        """, (self.namespace,))]

    def enqueue_forum_retry(self, chat):
        # Same durable per-group ingress lane as Telegram updates; never change the
        # polling cursor or allow duplicate retry events to build up.
        if self.count() + self.inbound_count() >= MAX_EVENTS:
            return False
        ident = f"{self.namespace}:forum-retry:{chat}"
        payload = {"forum_retry": {"chat": {"id": int(chat), "type": "supergroup"}}}
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO events(namespace,event_id,payload) VALUES (?,?,?)",
                            (self.namespace, ident, json.dumps(payload)))
        self.changed.set()
        return True
