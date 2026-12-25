"""Tender extraction worker.

1. Claims queued tender_files rows, downloads the PDF from the private 'tenders' bucket,
   extracts text page by page (OCR for scanned pages) and writes it back.
2. When all of a tender's files are read, claims the tender and runs AI extraction
   (ai_job.py). Needs LLM_PROVIDER and that provider's key; without them step 2 is skipped.
3. Every few hours, reads new government tenders from the eTender Portal into public_tenders
   (feed.py) for the morning alert emails, and fetches the documents of tenders people add
   from those alerts (import_job.py). ETENDERS_FEED=off turns the feed off.

  python worker.py          # run forever, polling every few seconds
  python worker.py --once   # process everything waiting, then exit

Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see .env.example). The service_role key
bypasses row-level security: keep it on the server, never in the React app.
"""
from __future__ import annotations

import argparse
import logging
import os
import signal
import sys
import time
from datetime import datetime, timezone

from dotenv import load_dotenv
from supabase import Client, create_client

from ai_job import process_ai
from feed import sync_feed
from import_job import process_import
from convert import is_word, soffice, word_to_pdf
from extract import Cancelled, extract_pdf, tesseract_available
from qa_job import process_question

BUCKET = "tenders"
POLL_SECONDS = float(os.getenv("POLL_SECONDS", "5"))
MAX_TEXT_CHARS = 2_000_000  # ~1,000 dense pages; protects the row from runaway output

log = logging.getLogger("worker")
_stop = False


def _handle_stop(*_):
    global _stop
    _stop = True
    log.info("Stopping after the current file…")


def connect() -> Client:
    load_dotenv()
    url = os.getenv("SUPABASE_URL")
    key = os.getenv("SUPABASE_SERVICE_ROLE_KEY")
    if not url or not key:
        sys.exit("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in worker/.env (copy .env.example).")
    return create_client(url, key)


def claim(sb: Client) -> dict | None:
    rows = sb.rpc("claim_tender_file").execute().data or []
    return rows[0] if rows else None


def claim_ai(sb: Client) -> dict | None:
    rows = sb.rpc("claim_tender_ai").execute().data or []
    return rows[0] if rows else None


_questions_ready = True


def claim_question(sb: Client) -> dict | None:
    global _questions_ready
    if not _questions_ready:
        return None
    try:
        rows = sb.rpc("claim_tender_question").execute().data or []
    except Exception as e:  # noqa: BLE001
        if "claim_tender_question" in str(e) or "PGRST202" in str(e):
            # The database hasn't had migration 0007 yet: keep everything else working.
            _questions_ready = False
            log.warning("Questions are off until migration 0007_word_questions_storage.sql is run in Supabase.")
            return None
        raise
    return rows[0] if rows else None


_alerts_ready = True
FEED_HOURS = float(os.getenv("ETENDERS_FEED_HOURS", "3"))
FEED_ON = (os.getenv("ETENDERS_FEED") or "on").strip().lower() not in ("off", "0", "false", "no")


def _missing_0010(e: Exception) -> bool:
    global _alerts_ready
    if any(x in str(e) for x in ("claim_tender_import", "public_tenders", "PGRST202", "PGRST205", "42P01")):
        _alerts_ready = False
        log.warning("Tender alerts are off until migration 0010_tender_alerts.sql is run in Supabase.")
        return True
    return False


def claim_import(sb: Client) -> dict | None:
    if not _alerts_ready:
        return None
    try:
        rows = sb.rpc("claim_tender_import").execute().data or []
    except Exception as e:  # noqa: BLE001
        if _missing_0010(e):
            return None
        raise
    return rows[0] if rows else None


def run_feed(sb: Client, days: int) -> None:
    try:
        n = sync_feed(sb, days)
        log.info("Tender feed: %s tenders from eTenders (last %s day(s))", n, days)
    except Exception as e:  # noqa: BLE001 — the feed must never stop the worker
        if not _missing_0010(e):
            log.warning("Tender feed failed; trying again later: %s", e)


def ai_enabled() -> bool:
    provider = (os.getenv("LLM_PROVIDER") or "").strip().lower()
    key = {"anthropic": "ANTHROPIC_API_KEY", "openai": "OPENAI_API_KEY", "gemini": "GEMINI_API_KEY"}.get(provider)
    return bool(key and os.getenv(key))


def _removed_check(sb: Client, fid: str, every: float = 10.0):
    """A cancelled() callback for extract_pdf: true once the file (or its tender) has been deleted.
    Asks the database at most every `every` seconds; if the check itself fails, keep reading."""
    last = [float("-inf")]

    def cancelled() -> bool:
        now = time.monotonic()
        if now - last[0] < every:
            return False
        last[0] = now
        try:
            rows = sb.table("tender_files").select("id").eq("id", fid).limit(1).execute().data
            return not rows
        except Exception:  # noqa: BLE001
            return False
    return cancelled


def process(sb: Client, job: dict) -> None:
    fid, name = job["id"], job["file_name"]
    log.info("Extracting %s (attempt %s)", name, job["attempts"])
    started = time.monotonic()
    try:
        data = sb.storage.from_(BUCKET).download(job["file_path"])
        preview_path = None
        if is_word(name):
            # Word → PDF: real page numbers, the same reading pipeline, and a PDF to show in the app.
            data = word_to_pdf(data, name)
            preview_path = job["file_path"] + ".pdf"
            sb.storage.from_(BUCKET).upload(preview_path, data, {"content-type": "application/pdf", "upsert": "true"})
        res = extract_pdf(data, cancelled=_removed_check(sb, fid))
        pages = res.as_json()
        total = sum(len(p["text"]) for p in pages)
        if total > MAX_TEXT_CHARS:
            raise ValueError("The extracted text is unusually large. Split the PDF and upload the parts.")
        if total == 0:
            raise ValueError(
                "No text found. The PDF looks scanned and OCR is not installed on the worker."
                if res.needs_ocr else "No text found in this PDF."
            )
        sb.table("tender_files").update({
            "status": "done",
            "page_count": res.page_count,
            "extracted_text": pages,
            "ocr_used": bool(res.ocr_pages),
            "ocr_pages": res.ocr_pages,
            "preview_path": preview_path,
            "extracted_at": datetime.now(timezone.utc).isoformat(),
            # Keep warnings visible in the app without marking the file failed.
            "error": "; ".join(res.warnings) or None,
        }).eq("id", fid).execute()
        log.info("Done %s: %s pages, OCR on %s, %.1fs", name, res.page_count, res.ocr_pages or "none",
                 time.monotonic() - started)
    except Cancelled:
        log.info("Stopped %s: it was deleted while being read", name)
    except Exception as e:  # noqa: BLE001 — any failure is recorded on the row
        msg = str(e) if isinstance(e, ValueError) else f"Extraction failed ({e.__class__.__name__}): {e}"
        log.exception("Failed %s", name)
        sb.table("tender_files").update({"status": "failed", "error": msg[:500]}).eq("id", fid).execute()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--once", action="store_true", help="process the queue, then exit")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    # The HTTP client logs every 5-second queue check; keep the log for real work and problems.
    for noisy in ("httpx", "httpcore", "hpack"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
    signal.signal(signal.SIGINT, _handle_stop)
    signal.signal(signal.SIGTERM, _handle_stop)

    sb = connect()
    use_ai = ai_enabled()
    log.info("Tender feed %s.", f"on (eTenders, every {FEED_HOURS:g} h)" if FEED_ON else "off (ETENDERS_FEED=off)")
    log.info("Worker started. OCR %s. Word files %s. AI extraction %s.",
             "available" if tesseract_available() else "NOT installed: scanned pages will be skipped",
             "supported" if soffice() else "not supported (LibreOffice not installed)",
             f"on ({os.getenv('LLM_PROVIDER')})" if use_ai else "OFF: set LLM_PROVIDER and its API key in worker/.env")
    next_feed = 0.0          # first run straight away, catching up on the last week
    feed_days = 7
    while not _stop:
        if FEED_ON and _alerts_ready and time.monotonic() >= next_feed and not args.once:
            run_feed(sb, feed_days)
            feed_days = 2
            next_feed = time.monotonic() + FEED_HOURS * 3600
        try:
            # Reading files comes first (everything else needs the text), then questions (someone is
            # waiting for a short answer), then full AI extraction runs.
            job = claim(sb)
            imp_job = None if job else claim_import(sb)
            q_job = None if job or imp_job or not use_ai else claim_question(sb)
            ai_job = None if job or imp_job or q_job or not use_ai else claim_ai(sb)
        except Exception:  # noqa: BLE001 — network blips shouldn't kill the worker
            log.exception("Could not reach Supabase; retrying in %ss", POLL_SECONDS * 3)
            time.sleep(POLL_SECONDS * 3)
            continue
        if job:
            process(sb, job)
            continue
        if imp_job:
            try:
                process_import(sb, imp_job)
            except Exception as e:  # noqa: BLE001 — recorded on the row; the worker carries on
                log.exception("Import failed for tender %s", imp_job["tender_id"])
                sb.table("tender_imports").update({"status": "failed", "error": f"Import failed: {e}"[:500]}).eq("id", imp_job["id"]).execute()
            continue
        if q_job:
            process_question(sb, q_job)
            continue
        if ai_job:
            process_ai(sb, ai_job)
            continue
        if args.once:
            break
        time.sleep(POLL_SECONDS)
    log.info("Worker stopped.")


if __name__ == "__main__":
    main()
