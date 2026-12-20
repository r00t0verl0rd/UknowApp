from fastapi import FastAPI, HTTPException
from fastapi.responses import Response, StreamingResponse
from fastapi.testclient import TestClient

from app.core.encoding import JSONUTF8Middleware


def test_openapi_declares_utf8(api):
    make_client, _, _ = api
    client = make_client()
    assert client.post("/api/auth/login", json={
        "username": "test-admin", "password": "a-long-test-password-123",  # pragma: allowlist secret
    }).status_code == 200
    response = client.get("/openapi.json")
    assert response.headers["content-type"] == "application/json; charset=utf-8"
    assert "Школьная система" in response.content.decode("utf-8")


def test_json_errors_and_streaming_preserve_bytes():
    sample = FastAPI()
    sample.add_middleware(JSONUTF8Middleware)

    @sample.get("/json")
    def json_route():
        return {"name": "Доронина Софья"}

    @sample.get("/error")
    def error_route():
        raise HTTPException(400, "Ошибка")

    @sample.get("/binary")
    def binary_route():
        return Response(b"\xff\x00", media_type="application/octet-stream")

    @sample.get("/events")
    def events_route():
        return StreamingResponse(iter(["data: Привет\n\n"]), media_type="text/event-stream")

    with TestClient(sample) as client:
        response = client.get("/json")
        assert response.headers["content-type"] == "application/json; charset=utf-8"
        assert response.json() == {"name": "Доронина Софья"}
        error = client.get("/error")
        assert error.headers["content-type"] == "application/json; charset=utf-8"
        assert error.json() == {"detail": "Ошибка"}
        binary = client.get("/binary")
        assert binary.headers["content-type"] == "application/octet-stream"
        assert binary.content == b"\xff\x00"
        events = client.get("/events")
        assert events.headers["content-type"] == "text/event-stream; charset=utf-8"
        assert events.content.decode("utf-8") == "data: Привет\n\n"
