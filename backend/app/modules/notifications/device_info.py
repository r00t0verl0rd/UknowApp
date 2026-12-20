"""Coarse device labels from the browser's self-reported metadata (no full UA stored)."""
import re


def describe_device(user_agent: str, hint=None, standalone=False) -> str | None:
    ua = user_agent[:1024]
    lower = ua.lower()
    if "iphone" in lower:
        device = "iPhone"
    elif "ipad" in lower or (hint == "ipad" and "macintosh" in lower):
        device = "iPad"
    elif "android" in lower:
        device = "Android"
        # Older Android user agents may report the model. Modern Chromium
        # often reports the placeholder K; never invent a phone model.
        match = re.search(r"Android [^;)]+;\s*([^;)]+)", ua, re.IGNORECASE)
        if match:
            model = re.split(r"\s+Build/", match.group(1), flags=re.IGNORECASE)[0].strip()
            if (3 <= len(model) <= 35 and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 _.-]+", model)
                    and model.lower() not in {"mobile", "tablet", "wv", "unknown", "linux"}
                    and not re.fullmatch(r"[a-z]{2}[-_][a-z]{2}", model, re.IGNORECASE)):
                device += f" ({model})"
    elif "windows" in lower:
        device = "Windows"
    elif "macintosh" in lower or "mac os x" in lower:
        device = "Mac"
    elif "cros" in lower:
        device = "ChromeOS"
    elif "linux" in lower:
        device = "Linux"
    else:
        return None

    if "samsungbrowser/" in lower:
        browser = "Samsung Internet"
    elif any(token in lower for token in ("edg/", "edga/", "edgios/", "edge/")):
        browser = "Edge"
    elif any(token in lower for token in ("opr/", "opios/", "opera/")):
        browser = "Opera"
    elif "yabrowser/" in lower:
        browser = "Яндекс"
    elif "firefox/" in lower or "fxios/" in lower:
        browser = "Firefox"
    elif "chrome/" in lower or "crios/" in lower or "chromium/" in lower:
        browser = "Chrome"
    elif "safari/" in lower:
        browser = "Safari"
    elif device in {"iPhone", "iPad"} and "applewebkit/" in lower:
        browser = "WebKit"
    else:
        browser = ""
    if standalone is True:
        browser = f"{browser} PWA".strip()
    return f"{device} · {browser}" if browser else device
