"""'Add to Tender Intelligence' from the feed: download the tender's documents from eTenders,
store them like an upload, and queue them for reading. The usual pipeline (text, then the AI
checklist) takes over from there.
"""
from __future__ import annotations

import logging
import re
import uuid
from typing import Callable
from urllib.parse import parse_qs, unquote, urlparse

from feed import DOC_HOST, USER_AGENT

BUCKET = "tenders"
MAX_BYTES = 50 * 1024 * 1024
MAX_DOCS = 15
TYPES = {
    "pdf": "application/pdf",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "doc": "application/msword",
}

log = logging.getLogger("import")

# download(url) -> bytes; raises ValueError with a plain message on failure
Downloader = Callable[[str], bytes]


def http_downloader(timeout: float = 120) -> Downloader:
    import httpx

    client = httpx.Client(timeout=timeout, headers={"User-Agent": USER_AGENT}, follow_redirects=True)

    def download(url: str) -> bytes:
        with client.stream("GET", url) as r:
            if r.status_code != 200:
                raise ValueError(f"eTenders answered HTTP {r.status_code}")
            host = r.url.host or ""
            if not (host == DOC_HOST or host.endswith("." + DOC_HOST)):
                raise ValueError("the download left eTenders")
            buf = bytearray()
            for chunk in r.iter_bytes():
                buf.extend(chunk)
                if len(buf) > MAX_BYTES:
                    raise ValueError("over 50 MB")
            return bytes(buf)

    return download


def allowed(url: str) -> bool:
    u = urlparse(url)
    host = u.hostname or ""
    return u.scheme == "https" and (host == DOC_HOST or host.endswith("." + DOC_HOST))


def file_name(doc: dict) -> str:
    """The name eTenders gives the file (downloadedFileName), else the document title."""
    q = parse_qs(urlparse(doc.get("url", "")).query)
    name = unquote((q.get("downloadedFileName") or [""])[0]).strip() or (doc.get("title") or "").strip() or "document"
    return name[:150]


def kind(doc: dict, name: str) -> str | None:
    ext = name.rsplit(".", 1)[-1].lower() if "." in name else ""
    for k in (ext, (doc.get("format") or "").lower()):
        if k in TYPES:
            return k
    return None


def sniff(data: bytes, k: str) -> str | None:
    """Trust the bytes over the name: PDFs start %PDF, .docx is a zip, old .doc an OLE file."""
    if data[:5] == b"%PDF-":
        return "pdf"
    if data[:2] == b"PK" and k == "docx":
        return "docx"
    if data[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" and k == "doc":
        return "doc"
    return None


def safe(name: str) -> str:
    return re.sub(r"[^\w.\-]+", "_", name)[-80:]


def process_import(sb, job: dict, download: Downloader | None = None) -> None:
    iid, company, tender = job["id"], job["company_id"], job["tender_id"]
    docs = (job.get("documents") or [])[:MAX_DOCS]
    download = download or http_downloader()
    log.info("Fetching %s document(s) from eTenders for tender %s", len(docs), tender)
    rows, skipped = [], []
    for doc in docs:
        name = file_name(doc)
        k = kind(doc, name)
        if not allowed(doc.get("url", "")):
            skipped.append(f"{name} (not an eTenders link)")
            continue
        if not k:
            skipped.append(f"{name} (only PDF and Word files can be read)")
            continue
        try:
            data = download(doc["url"])
        except Exception as e:  # noqa: BLE001
            skipped.append(f"{name} ({e if isinstance(e, ValueError) else 'download failed'})")
            log.warning("Download failed for %s: %s", name, e)
            continue
        real = sniff(data, k)
        if not real:
            skipped.append(f"{name} (not a readable PDF or Word file)")
            continue
        if not name.lower().endswith("." + real):
            name = f"{name}.{real}"
        path = f"{company}/{tender}/{uuid.uuid4()}-{safe(name)}"
        sb.storage.from_(BUCKET).upload(path, data, {"content-type": TYPES[real], "upsert": "false"})
        rows.append({"company_id": company, "tender_id": tender, "file_path": path,
                     "file_name": name, "file_size": len(data)})

    note = ("Not added: " + "; ".join(skipped))[:900] if skipped else None
    if rows:
        # All at once, so the AI checklist starts only when the whole pack has been read.
        sb.table("tender_files").insert(rows).execute()
        sb.table("tender_imports").update({"status": "done", "error": note}).eq("id", iid).execute()
        log.info("Imported %s document(s) for tender %s%s", len(rows), tender, f"; skipped {len(skipped)}" if skipped else "")
    else:
        msg = ("eTenders listed no documents for this tender." if not docs else note or "No documents could be fetched.")
        msg += " Download them from eTenders and add them on the tender page."
        sb.table("tender_imports").update({"status": "failed", "error": msg[:900]}).eq("id", iid).execute()
        log.info("Import for tender %s found nothing to add", tender)
