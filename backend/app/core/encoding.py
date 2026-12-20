"""Declare UTF-8 for JSON responses without touching response bodies."""

from starlette.types import ASGIApp, Message, Receive, Scope, Send


class JSONUTF8Middleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        async def send_with_charset(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = []
                for name, value in message.get("headers", []):
                    media_type = value.split(b";", 1)[0].strip().lower()
                    if name.lower() == b"content-type" and (
                        media_type == b"application/json" or media_type.endswith(b"+json")
                    ):
                        parameters = value.split(b";")[1:]
                        if not any(p.split(b"=", 1)[0].strip().lower() == b"charset" for p in parameters):
                            value += b"; charset=utf-8"
                    headers.append((name, value))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_charset if scope["type"] == "http" else send)
