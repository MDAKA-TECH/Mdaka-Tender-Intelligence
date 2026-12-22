"""New government tenders from National Treasury's eTender Portal (OCDS open data).

The worker calls sync_feed() every few hours and upserts what it finds into public_tenders; the morning
email and the Opportunities page match them against each company's keywords.

  python feed.py --test            # show the last 2 days of tenders, write nothing
  python feed.py --test --days 7
  python feed.py --save            # fetch and save once (needs SUPABASE_URL / key, like worker.py)

Data: https://data.etenders.gov.za (Open Data Commons PDDL; credit and link the source when shown).

The API (https://ocds-api.etenders.gov.za/api/OCDSReleases) answers HTTP 500 for a whole page when one
release on it is broken. fetch_day() works around that by reading a failed page one release at a time and
skipping only the broken ones.
"""
from __future__ import annotations

import argparse
import logging
import os
from datetime import date, datetime, timedelta, timezone
from typing import Callable
from urllib.parse import urlparse

API = os.getenv("ETENDERS_API", "https://ocds-api.etenders.gov.za/api/OCDSReleases")
PAGE_SIZE = 50
MAX_PAGES = 40          # 2,000 releases a day is far above the real volume; a safety stop
USER_AGENT = "TenderIntelligence/1.0 (+https://mdakatech.com)"
DOC_HOST = "etenders.gov.za"

log = logging.getLogger("feed")

# get(url, params) -> (status_code, parsed_json_or_None)
Getter = Callable[[str, dict], tuple[int, dict | None]]


def http_getter(timeout: float = 60) -> Getter:
    import httpx

    client = httpx.Client(timeout=timeout, headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
                          follow_redirects=True)

    def get(url: str, params: dict) -> tuple[int, dict | None]:
        try:
            r = client.get(url, params=params)
        except httpx.HTTPError as e:
            log.warning("eTenders request failed: %s", e)
            return 0, None
        if r.status_code != 200:
            return r.status_code, None
        try:
            return 200, r.json()
        except ValueError:
            return 0, None

    return get


def _params(day: date, page: int, size: int) -> dict:
    d = day.isoformat()
    return {"PageNumber": page, "PageSize": size, "dateFrom": d, "dateTo": d}


def fetch_day(get: Getter, day: date) -> list[dict]:
    """Every release published on one day, skipping releases the API can't serve."""
    out: list[dict] = []
    for page in range(1, MAX_PAGES + 1):
        status, data = get(API, _params(day, page, PAGE_SIZE))
        if status == 200 and data is not None:
            rel = data.get("releases") or []
            out.extend(rel)
            if len(rel) < PAGE_SIZE:
                return out
            continue
        # A broken release (or a hiccup) fails the whole page: read it one release at a time.
        log.info("eTenders page %s for %s failed (%s); reading it one by one", page, day, status or "no answer")
        got_any, ended = False, False
        for i in range((page - 1) * PAGE_SIZE + 1, page * PAGE_SIZE + 1):
            s1, d1 = get(API, _params(day, i, 1))
            if s1 == 200 and d1 is not None:
                rel = d1.get("releases") or []
                if not rel:
                    ended = True
                    break
                out.extend(rel)
                got_any = True
            else:
                log.info("Skipping eTenders release #%s for %s (HTTP %s)", i, day, s1 or "no answer")
        # The list ended on this page, or nothing on it could be read (the API is down): stop for today.
        if ended or not got_any:
            return out
    return out


def _date(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).isoformat()
    except ValueError:
        return None


def parse_release(rel: dict) -> dict | None:
    """One OCDS release → a public_tenders row (None if it isn't an open tender notice)."""
    t = rel.get("tender") or {}
    ocid = rel.get("ocid")
    if not ocid or not t:
        return None
    category = (t.get("mainProcurementCategory") or "").strip() or next(
        (c for c in (t.get("additionalProcurementCategories") or []) if c), None)
    docs = []
    for d in t.get("documents") or []:
        url = (d.get("url") or "").strip()
        host = urlparse(url).hostname or ""
        if not url.startswith("https://") or not (host == DOC_HOST or host.endswith("." + DOC_HOST)):
            continue
        docs.append({"title": (d.get("title") or d.get("description") or "Document").strip()[:200],
                     "url": url, "format": (d.get("format") or "").lower()[:10]})
    buyer = (rel.get("buyer") or {}).get("name") or (t.get("procuringEntity") or {}).get("name")
    published = (rel.get("date") or "")[:10] or None
    return {
        "source": "etenders",
        "ocid": ocid,
        "reference_no": (t.get("title") or "").strip()[:200] or None,
        "description": " ".join((t.get("description") or "").split())[:2000] or None,
        "buyer": (buyer or "").strip()[:300] or None,
        "category": category,
        "method": (t.get("procurementMethodDetails") or "").strip()[:100] or None,
        "published_on": published,
        "closing_at": _date((t.get("tenderPeriod") or {}).get("endDate")),
        "documents": docs,
    }


def fetch_recent(get: Getter, days: int = 2, today: date | None = None) -> list[dict]:
    """Rows for the last `days` days (today included), newest release per tender kept."""
    today = today or datetime.now(timezone(timedelta(hours=2))).date()   # South African date
    rows: dict[str, dict] = {}
    for n in range(days - 1, -1, -1):
        for rel in fetch_day(get, today - timedelta(days=n)):
            row = parse_release(rel)
            if row:
                rows[row["ocid"]] = row
    return list(rows.values())


def sync_feed(sb, days: int = 2, get: Getter | None = None) -> int:
    """Fetch and upsert. Keeps first_seen_at, so a re-published tender isn't emailed again as new."""
    rows = fetch_recent(get or http_getter(), days)
    now = datetime.now(timezone.utc).isoformat()
    for i in range(0, len(rows), 200):
        chunk = [{**r, "updated_at": now} for r in rows[i:i + 200]]
        sb.table("public_tenders").upsert(chunk, on_conflict="ocid").execute()
    try:
        sb.rpc("prune_public_tenders").execute()
    except Exception:  # noqa: BLE001 — housekeeping only
        log.warning("Could not prune old feed tenders", exc_info=True)
    return len(rows)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--days", type=int, default=2)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--test", action="store_true", help="print what eTenders returns; save nothing")
    g.add_argument("--save", action="store_true", help="fetch and save to Supabase once")
    args = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    if args.save:
        from worker import connect
        n = sync_feed(connect(), args.days)
        print(f"Saved {n} tenders from the last {args.days} day(s).")
        return
    rows = fetch_recent(http_getter(), args.days)
    print(f"{len(rows)} tenders in the last {args.days} day(s):\n")
    for r in sorted(rows, key=lambda r: r["closing_at"] or "")[:40]:
        print(f"- {r['reference_no']} | {r['buyer']} | {r['category']} | closes {(r['closing_at'] or '?')[:16]}"
              f" | {len(r['documents'])} doc(s)\n  {(r['description'] or '')[:140]}")


if __name__ == "__main__":
    main()
