"""Write a two-byte page count and the requested PNG in one bounded process."""
import sys

import pypdfium2 as pdfium


def render(path, number):
    with pdfium.PdfDocument(path) as document:
        pages = min(len(document), 500)
        if not 1 <= number <= pages:
            raise SystemExit(1)
        page = document[number - 1]
        width, height = page.get_size()
        if not (width > 0 and height > 0):
            raise SystemExit(1)
        bitmap = page.render(scale=1200 / max(width, height))
        with bitmap.to_pil() as image:
            sys.stdout.buffer.write(pages.to_bytes(2, "big"))
            image.save(sys.stdout.buffer, format="PNG")


if __name__ == "__main__":
    render(sys.argv[1], int(sys.argv[2]))
