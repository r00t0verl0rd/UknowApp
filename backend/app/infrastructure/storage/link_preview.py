"""Lazy, bounded previews of public HTTP(S) pages. Never send user credentials."""
import asyncio
import base64
import ipaddress
import re
import socket
import threading
import time
from collections import OrderedDict
from html.parser import HTMLParser
from io import BytesIO
from urllib.parse import urljoin, urlsplit, urlunsplit

import aiohttp
from aiohttp.abc import AbstractResolver
from PIL import Image, ImageOps

HTML_LIMIT = 512 * 1024
IMAGE_LIMIT = 4 * 1024 * 1024
THUMB_LIMIT = 96 * 1024
_CACHE = OrderedDict()
_LOCK = threading.Lock()
_IN_FLIGHT = set()
_MAX_ACTIVE = 4
_MAX_CACHE = 128


class PreviewBusy(Exception):
    pass


def public_ip(value):
    ip = ipaddress.ip_address(value)
    if ip.version == 6:
        if ip.ipv4_mapped or ip.sixtofour or ip.teredo or ip.scope_id:
            return False
        # Reject NAT64 and other non-standard transition addresses.
        if ip not in ipaddress.ip_network("2000::/3"):
            return False
    return ip.is_global and not ip.is_multicast and not ip.is_reserved


def validated_url(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 2048:
        raise ValueError("invalid preview URL")
    if any(c.isspace() or ord(c) < 32 or c in '<>"\\' for c in value):
        raise ValueError("invalid preview URL")
    parsed = urlsplit(value)
    if (parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname
            or parsed.username is not None or parsed.password is not None
            or parsed.port not in (None, 443 if parsed.scheme.lower() == "https" else 80)):
        raise ValueError("invalid preview URL")
    host = parsed.hostname.rstrip(".").lower()
    if "%" in host or "." not in host and ":" not in host or host.endswith(
            (".localhost", ".local", ".internal", ".home.arpa", ".test", ".invalid")):
        raise ValueError("nonpublic preview host")
    try:
        ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        if not public_ip(host):
            raise ValueError("nonpublic preview host")
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path or "/", parsed.query, ""))


def first_url(text):
    for match in re.finditer(r'https?://[^\s<>"«»]+', text or "", re.IGNORECASE):
        candidate = match.group().rstrip(".,!?:;")
        for opening, closing in (("(", ")"), ("[", "]"), ("{", "}")):
            while candidate.endswith(closing) and candidate.count(closing) > candidate.count(opening):
                candidate = candidate[:-1].rstrip(".,!?:;")
        try:
            return validated_url(candidate)
        except ValueError:
            continue
    return None


class PublicResolver(AbstractResolver):
    """Validate every DNS result and pass numeric addresses to the connector.
    No second DNS lookup, including after redirects or reconnects.
    """
    async def resolve(self, host, port=0, family=socket.AF_INET):
        records = await asyncio.get_running_loop().getaddrinfo(
            host, port, family=family, type=socket.SOCK_STREAM)
        if not records or any(not public_ip(record[4][0]) for record in records):
            raise OSError("nonpublic preview address")
        return [{"hostname": host, "host": addr[0], "port": addr[1],
                 "family": af, "proto": proto, "flags": socket.AI_NUMERICHOST}
                for af, _, proto, _, addr in records]

    async def close(self):
        pass


async def fetch_public(http_session, url, *, image=False):
    for _ in range(4):
        url = validated_url(url)
        async with http_session.get(url, allow_redirects=False, headers={
            "Accept": "image/jpeg,image/png,image/webp,image/gif" if image else "text/html,application/xhtml+xml",
            "Accept-Encoding": "identity",
        }) as response:
            if response.status in {301, 302, 303, 307, 308}:
                location = response.headers.get("Location")
                if not location:
                    return None
                url = urljoin(url, location)
                continue
            if response.status != 200:
                return None
            allowed = {"image/jpeg", "image/png", "image/webp", "image/gif"} if image else {
                "text/html", "application/xhtml+xml"}
            if response.content_type not in allowed:
                return None
            if response.headers.get("Content-Encoding", "identity").lower() != "identity":
                return None
            limit = IMAGE_LIMIT if image else HTML_LIMIT
            if image and response.content_length and response.content_length > limit:
                return None
            data = bytearray()
            async for chunk in response.content.iter_chunked(16384):
                data.extend(chunk[:limit - len(data)])
                if len(data) >= limit:
                    if image:
                        return None
                    break
            return url, bytes(data), response.charset
    return None


class PageMetadata(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.values = {}
        self.title = []
        self.in_title = False

    def handle_starttag(self, tag, attrs):
        if tag == "title":
            self.in_title = True
        if tag == "meta":
            attrs = dict(attrs)
            key = (attrs.get("property") or attrs.get("name") or "").lower()
            content = attrs.get("content")
            if content and key in {"og:title", "og:description", "og:site_name", "og:image",
                                  "og:image:secure_url", "twitter:title", "twitter:description",
                                  "twitter:image", "twitter:image:src", "description"}:
                self.values.setdefault(key, content)

    def handle_endtag(self, tag):
        if tag == "title":
            self.in_title = False

    def handle_data(self, data):
        if self.in_title and len(self.title) < 32:
            self.title.append(data[:300])


def clean_text(value, limit):
    return " ".join((value or "").split())[:limit]


def thumbnail(data):
    try:
        with Image.open(BytesIO(data), formats=["JPEG", "PNG", "WEBP", "GIF"]) as image:
            if image.width * image.height > 16_000_000:
                return None
            image.thumbnail((480, 360))
            image = ImageOps.exif_transpose(image).convert("RGB")
            out = BytesIO()
            image.save(out, "JPEG", quality=76, optimize=True)
            result = out.getvalue()
            if len(result) <= THUMB_LIMIT:
                return "data:image/jpeg;base64," + base64.b64encode(result).decode("ascii")
    except (OSError, ValueError, Image.DecompressionBombError):
        pass
    return None


async def load_preview(url):
    connector = aiohttp.TCPConnector(resolver=PublicResolver(), use_dns_cache=False, limit=1)
    async with aiohttp.ClientSession(connector=connector, timeout=aiohttp.ClientTimeout(total=5, connect=3),
            cookie_jar=aiohttp.DummyCookieJar(), trust_env=False, auto_decompress=False,
            headers={"User-Agent": "UknowApp-LinkPreview/1.0"}) as session:
        try:
            async with asyncio.timeout(9):
                page = await fetch_public(session, url)
                if not page:
                    return None
                final_url, data, charset = page
                try:
                    html = data.decode(charset or "utf-8", errors="replace")
                except LookupError:
                    html = data.decode("utf-8", errors="replace")
                parser = PageMetadata()
                parser.feed(html)
                values = parser.values
                title = clean_text(values.get("og:title") or values.get("twitter:title") or "".join(parser.title), 180)
                description = clean_text(values.get("og:description") or values.get("twitter:description") or values.get("description"), 300)
                site = clean_text(values.get("og:site_name") or urlsplit(final_url).hostname, 100)
                image = None
                image_url = values.get("og:image:secure_url") or values.get("og:image") or values.get("twitter:image") or values.get("twitter:image:src")
                if image_url:
                    try:
                        async with asyncio.timeout(3):
                            result = await fetch_public(session, urljoin(final_url, image_url), image=True)
                            if result:
                                image = await asyncio.to_thread(thumbnail, result[1])
                    except (ValueError, OSError, aiohttp.ClientError, TimeoutError):
                        pass
                if title or description or image:
                    return {"site": site, "title": title, "description": description, "image": image}
        except (ValueError, OSError, aiohttp.ClientError, TimeoutError):
            return None
    return None


async def preview_for(url):
    with _LOCK:
        entry = _CACHE.get(url)
        if entry and entry[0] > time.monotonic():
            _CACHE.move_to_end(url)
            return entry[1]
        if url in _IN_FLIGHT or len(_IN_FLIGHT) >= _MAX_ACTIVE:
            raise PreviewBusy
        _IN_FLIGHT.add(url)
    try:
        result = await load_preview(url)
        with _LOCK:
            _CACHE[url] = (time.monotonic() + (3600 if result else 300), result)
            _CACHE.move_to_end(url)
            while len(_CACHE) > _MAX_CACHE:
                _CACHE.popitem(last=False)
        return result
    finally:
        with _LOCK:
            _IN_FLIGHT.discard(url)
