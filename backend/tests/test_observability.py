"""Regression coverage for the inactive observability foundation."""

from dataclasses import FrozenInstanceError
from datetime import UTC, datetime, timedelta, timezone

import pytest

from app.observability.activity import ActivityAction, ActivityBuffer, ActivityEvent, ActivitySource
from app.observability.telemetry import get_meter, get_tracer


def test_public_telemetry_api():
    # The test suite also imports FastAPI with DeprecationWarning treated as an error.
    # These helpers work without an installed SDK or exporter.
    with get_tracer().start_as_current_span("foundation.test"):
        get_meter().create_counter("uknow.foundation.test").add(1)


def test_activity_event_is_versioned_immutable_and_utc():
    time = datetime(2026, 12, 4, 12, tzinfo=timezone(timedelta(hours=3)))
    event = ActivityEvent(42, ActivityAction.LOGIN, ActivitySource.WEB, occurred_at=time)
    other = ActivityEvent(42, ActivityAction.LOGIN, ActivitySource.WEB)
    assert event.schema_version == 1
    assert event.occurred_at == datetime(2026, 12, 4, 9, tzinfo=UTC)
    assert event.occurred_at.tzinfo is UTC
    assert event.event_id != other.event_id
    with pytest.raises(FrozenInstanceError):
        event.actor_id = 43


@pytest.mark.parametrize("actor_id", [0, -1, True, "42"])
def test_activity_rejects_invalid_actor(actor_id):
    with pytest.raises(ValueError):
        ActivityEvent(actor_id, ActivityAction.LOGIN, ActivitySource.WEB)


def test_activity_rejects_naive_time_and_invalid_types():
    with pytest.raises(ValueError):
        ActivityEvent(1, ActivityAction.LOGIN, ActivitySource.WEB, datetime(2026, 12, 4))
    with pytest.raises(TypeError):
        ActivityEvent(1, "arbitrary.action", ActivitySource.WEB)
    with pytest.raises(TypeError):
        ActivityEvent(1, ActivityAction.LOGIN, "arbitrary.source")
    with pytest.raises(TypeError):
        ActivityEvent(1, ActivityAction.LOGIN, ActivitySource.WEB, event_id="not-a-uuid")


def test_activity_buffer_is_bounded_fifo_and_drains_in_batches():
    buffer = ActivityBuffer(capacity=2)
    first = ActivityEvent(1, ActivityAction.LOGIN, ActivitySource.WEB)
    second = ActivityEvent(1, ActivityAction.MESSAGE_SENT, ActivitySource.WEB)
    third = ActivityEvent(2, ActivityAction.LOGOUT, ActivitySource.CONNECTOR)
    assert buffer.offer(first)
    assert buffer.offer(second)
    assert not buffer.offer(third)
    assert buffer.drain(limit=1) == (first,)
    assert buffer.offer(third)
    assert buffer.drain() == (second, third)
    assert buffer.drain() == ()


def test_activity_buffer_rejects_invalid_arguments():
    with pytest.raises(ValueError):
        ActivityBuffer(capacity=0)
    buffer = ActivityBuffer()
    with pytest.raises(ValueError):
        buffer.drain(limit=0)
    with pytest.raises(TypeError):
        buffer.offer(None)
