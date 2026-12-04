"""Internal activity contract and optional, bounded in-memory buffer.

No buffer is instantiated by the application yet. No HTTP, storage or export.
Events must be constructed from successful, server-authorized operations.
"""

from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime
from enum import StrEnum
from threading import Lock
from uuid import UUID, uuid4


class ActivityAction(StrEnum):
    LOGIN = "auth.login"
    LOGOUT = "auth.logout"
    MESSAGE_SENT = "message.sent"
    ATTACHMENT_UPLOADED = "attachment.uploaded"
    ATTACHMENT_DOWNLOADED = "attachment.downloaded"


class ActivitySource(StrEnum):
    WEB = "web"
    CONNECTOR = "connector"


@dataclass(frozen=True, slots=True)
class ActivityEvent:
    """Versioned event with internal actor ID, never message or request contents."""

    actor_id: int
    action: ActivityAction
    source: ActivitySource
    occurred_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    event_id: UUID = field(default_factory=uuid4)
    schema_version: int = field(default=1, init=False)

    def __post_init__(self) -> None:
        if type(self.actor_id) is not int or self.actor_id <= 0:
            raise ValueError("actor_id must be a positive internal user ID")
        if not isinstance(self.action, ActivityAction):
            raise ValueError("Unknown activity action")
        if not isinstance(self.source, ActivitySource):
            raise ValueError("Unknown activity source")
        if not isinstance(self.event_id, UUID):
            raise ValueError("event_id must be a UUID")
        if not isinstance(self.occurred_at, datetime) or self.occurred_at.utcoffset() is None:
            raise ValueError("occurred_at must be timezone-aware")
        object.__setattr__(self, "occurred_at", self.occurred_at.astimezone(UTC))


class ActivityBuffer:
    """Opt-in, best-effort FIFO; no database or network I/O.

    A future consumer can drain batches outside the request/event loop.
    A full buffer rejects new events rather than blocking Core or losing old ones.
    This is not a durable security audit log.
    """

    def __init__(self, capacity: int = 1024) -> None:
        if type(capacity) is not int or capacity <= 0:
            raise ValueError("capacity must be a positive integer")
        self._capacity = capacity
        self._events: deque[ActivityEvent] = deque()
        self._lock = Lock()

    def offer(self, event: ActivityEvent) -> bool:
        if not isinstance(event, ActivityEvent):
            raise TypeError("Expected ActivityEvent")
        with self._lock:
            if len(self._events) >= self._capacity:
                return False
            self._events.append(event)
            return True

    def drain(self, limit: int = 100) -> tuple[ActivityEvent, ...]:
        if type(limit) is not int or limit <= 0:
            raise ValueError("limit must be a positive integer")
        with self._lock:
            return tuple(
                self._events.popleft() for _ in range(min(limit, len(self._events)))
            )
