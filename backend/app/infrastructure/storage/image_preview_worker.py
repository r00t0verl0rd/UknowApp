"""Render untrusted non-browser image formats in a bounded child process."""
import io
import sys
import warnings

from PIL import Image, ImageOps

_RAW = {
    "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf",
    "orf", "rw2", "rwl", "pef", "srw", "raw", "kdc", "dcr", "mos",
    "mrw", "erf", "3fr", "fff", "iiq",
}
_FORMATS = ["TIFF", "PSD", "JPEG2000", "ICO", "TGA", "DDS", "AVIF", "HEIF"]
Image.MAX_IMAGE_PIXELS = 80_000_000


def _render_raw(path):
    import rawpy

    with rawpy.imread(path) as raw:
        try:
            thumb = raw.extract_thumb()
            if thumb.format == rawpy.ThumbFormat.JPEG:
                with Image.open(io.BytesIO(thumb.data), formats=["JPEG"]) as image:
                    if max(image.size) >= 640:
                        return ImageOps.exif_transpose(image).convert("RGB")
            elif thumb.format == rawpy.ThumbFormat.BITMAP and max(thumb.data.shape[:2]) >= 640:
                return Image.fromarray(thumb.data).convert("RGB")
        except (rawpy.LibRawError, OSError, ValueError):
            pass
        return Image.fromarray(raw.postprocess(half_size=True, use_camera_wb=True, output_bps=8))


def render(path, extension):
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        if extension in _RAW:
            image = _render_raw(path)
        else:
            if extension in {"heic", "heif", "hif"}:
                from pillow_heif import register_heif_opener
                register_heif_opener()
            with Image.open(path, formats=[name for name in _FORMATS if name in Image.OPEN or name in Image.ID]) as source:
                image = ImageOps.exif_transpose(source).convert("RGBA" if "A" in source.getbands() else "RGB")
        with image:
            image.thumbnail((1200, 1200), Image.Resampling.LANCZOS)
            image.save(sys.stdout.buffer, format="PNG")


if __name__ == "__main__":
    Image.init()
    render(sys.argv[1], sys.argv[2])
