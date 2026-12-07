import io
from datetime import datetime, timezone
from zipfile import ZipFile

import pytest
from fastapi import HTTPException

from app.infrastructure.storage.attachment_groups import attachment_group_metadata, iter_zip, attachment_archive_name


def test_group_identity_and_limit():
    prefix = "ag:" + "a" * 32 + ":"
    first = attachment_group_metadata(prefix + "00", 1, 2, "teacher")["attachment_group"]
    last = attachment_group_metadata(prefix + "12", 1, 2, "teacher")["attachment_group"]
    assert first["id"] == last["id"]
    assert last["index"] == 12
    assert attachment_group_metadata(prefix + "00", 1, 3, "teacher")["attachment_group"]["id"] != first["id"]
    assert attachment_group_metadata("legacy", 1, 2, "teacher") == {}
    with pytest.raises(HTTPException):
        attachment_group_metadata(prefix + "13", 1, 2, "teacher")


def test_zip_preserves_order_original_bytes_and_duplicate_names(tmp_path):
    one, two = tmp_path / "a", tmp_path / "b"
    one.write_bytes(b"first")
    two.write_bytes(b"second")
    result = b"".join(iter_zip([(0, one, "../lesson.txt"), (1, two, "lesson.txt")]))
    with ZipFile(io.BytesIO(result)) as archive:
        assert archive.namelist() == ["01_lesson.txt", "02_lesson.txt"]
        assert archive.read("01_lesson.txt") == b"first"
        assert archive.read("02_lesson.txt") == b"second"


def test_archive_name_uses_message_date_in_browser_timezone():
    stamp = datetime(2026, 12, 5, 10, 22, tzinfo=timezone.utc)
    assert attachment_archive_name(stamp) == "Attachments (05.12, 10:22).zip"
    assert attachment_archive_name(stamp, 180) == "Attachments (05.12, 13:22).zip"
    assert attachment_archive_name(stamp.replace(tzinfo=None), -660) == "Attachments (04.12, 23:22).zip"
