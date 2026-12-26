"""Page-by-page text extraction for tender PDFs.

Text layer first (PyMuPDF). A page is sent to OCR (Tesseract) when it has almost no text
but does have images, or when its text layer is garbage (broken font encodings).
No Supabase code here, so it can be tested on local files:  python extract.py some.pdf
"""
from __future__ import annotations

import io
import os
import re
import shutil
import sys
from dataclasses import dataclass, field

import pymupdf  # PyMuPDF

MIN_WORDS = 25        # fewer words than this on a page with images → probably scanned
OCR_DPI = 300
OCR_LANG = "eng"
OCR_WORKERS = 0      # 0 = one per CPU core, minus one (leaves room for the rest of the server)
OCR_PAGE_TIMEOUT = 180  # seconds; a page that takes longer is skipped with a warning

# Tesseract starts several threads per page by default. We already OCR several pages at once, so
# that oversubscribes the CPU badly (load 15 on 4 cores, pages taking 20 minutes). One thread each.
os.environ.setdefault("OMP_THREAD_LIMIT", "1")

_word = re.compile(r"[A-Za-z0-9]{2,}")


class Cancelled(Exception):
    """The file was removed while it was being read, so the work stopped."""


@dataclass
class PageText:
    page: int          # 1-based
    text: str
    ocr: bool = False


@dataclass
class Result:
    page_count: int
    pages: list[PageText] = field(default_factory=list)
    ocr_pages: list[int] = field(default_factory=list)       # pages where OCR was used
    needs_ocr: list[int] = field(default_factory=list)       # pages that needed OCR but it wasn't available
    warnings: list[str] = field(default_factory=list)

    def as_json(self) -> list[dict]:
        return [{"page": p.page, "text": p.text, "ocr": p.ocr} for p in self.pages]


def tesseract_available() -> bool:
    try:
        import pytesseract  # noqa: F401
    except ImportError:
        return False
    if shutil.which("tesseract"):
        return True
    # Windows default install path (UB Mannheim installer).
    import os
    win = r"C:\Program Files\Tesseract-OCR\tesseract.exe"
    if os.path.exists(win):
        import pytesseract
        pytesseract.pytesseract.tesseract_cmd = win
        return True
    return False


def _clean(text: str) -> str:
    text = text.replace("\u00a0", " ").replace("\x00", "")
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _looks_garbled(text: str) -> bool:
    if len(text) < 200:
        return False
    letters = sum(c.isalpha() for c in text)
    odd = sum(1 for c in text if ord(c) > 0x2FFF or (not c.isprintable() and c not in "\n\t"))
    return letters / len(text) < 0.35 or odd / len(text) > 0.15


def _needs_ocr(page: "pymupdf.Page", text: str) -> bool:
    words = len(_word.findall(text))
    if _looks_garbled(text):
        return True
    return words < MIN_WORDS and len(page.get_images(full=False)) > 0


def _render(page: "pymupdf.Page") -> bytes:
    # Rendering stays on the main thread: PyMuPDF documents aren't thread-safe.
    return page.get_pixmap(dpi=OCR_DPI, colorspace=pymupdf.csGRAY).tobytes("png")


def _ocr_png(png: bytes) -> str:
    import pytesseract
    from PIL import Image

    try:
        return pytesseract.image_to_string(Image.open(io.BytesIO(png)), lang=OCR_LANG, config="--psm 3",
                                           timeout=OCR_PAGE_TIMEOUT)
    except RuntimeError as e:  # pytesseract raises RuntimeError on timeout
        raise RuntimeError(f"took longer than {OCR_PAGE_TIMEOUT}s, skipped") from e


def extract_pdf(data: bytes, ocr: bool | None = None, progress=None, cancelled=None) -> Result:
    """Extract text from PDF bytes. ocr=None → use OCR if Tesseract is installed.
    progress: optional callback(done, total) while OCR runs.
    cancelled: optional callback() -> bool, checked between pages; True stops with Cancelled."""
    use_ocr = tesseract_available() if ocr is None else ocr
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception as e:  # noqa: BLE001
        raise ValueError(f"Not a readable PDF ({e.__class__.__name__}).") from e
    if doc.needs_pass:
        raise ValueError("The PDF is password-protected. Upload an unlocked copy.")

    res = Result(page_count=doc.page_count)
    texts: list[str] = []
    scanned: list[int] = []  # 0-based indexes of pages to OCR
    for i, page in enumerate(doc):
        if cancelled and i % 10 == 0 and cancelled():
            doc.close()
            raise Cancelled()
        text = page.get_text("text", sort=True)
        texts.append(text)
        if _needs_ocr(page, text):
            if use_ocr:
                scanned.append(i)
            else:
                res.needs_ocr.append(i + 1)

    ocr_text: dict[int, str] = {}
    if scanned:
        # Tesseract runs as a separate process per page, so threads give real parallelism.
        from concurrent.futures import ThreadPoolExecutor, as_completed
        workers = max(1, min(OCR_WORKERS or max(1, (os.cpu_count() or 2) - 1), len(scanned)))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {pool.submit(_ocr_png, _render(doc[i])): i for i in scanned}
            for n, fut in enumerate(as_completed(futures), start=1):
                if cancelled and cancelled():
                    for f in futures:
                        f.cancel()   # pages not started yet are skipped
                    doc.close()
                    raise Cancelled()
                i = futures[fut]
                try:
                    ocr_text[i] = fut.result()
                except Exception as e:  # noqa: BLE001
                    res.warnings.append(f"OCR failed on page {i + 1}: {e}")
                if progress:
                    progress(n, len(scanned))
    doc.close()

    for i, text in enumerate(texts):
        used = False
        o = ocr_text.get(i)
        # Keep whichever has more real words (some pages have a thin text layer over a scan).
        if o is not None and len(_word.findall(o)) > len(_word.findall(text)):
            text, used = o, True
            res.ocr_pages.append(i + 1)
        res.pages.append(PageText(page=i + 1, text=_clean(text), ocr=used))

    if res.needs_ocr:
        res.warnings.append(
            f"{len(res.needs_ocr)} page(s) look scanned but OCR is not installed: "
            + ", ".join(map(str, res.needs_ocr))
        )
    return res


if __name__ == "__main__":
    for path in sys.argv[1:]:
        with open(path, "rb") as f:
            r = extract_pdf(f.read())
        words = sum(len(_word.findall(p.text)) for p in r.pages)
        print(f"{path}: {r.page_count} pages, {words} words, OCR pages {r.ocr_pages or 'none'}")
        for w in r.warnings:
            print("  warning:", w)
        for p in r.pages[:2]:
            print(f"  --- page {p.page}{' (OCR)' if p.ocr else ''}: {p.text[:160]!r}")
