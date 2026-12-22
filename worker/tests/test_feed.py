"""Tender feed and 'Add to Tender Intelligence' import, with fakes (no network, no Supabase).

  cd worker && python -m pytest tests/test_feed.py -q
"""
from __future__ import annotations

import sys
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import feed  # noqa: E402
import import_job  # noqa: E402

# Shape taken from a real eTenders OCDS release (December 2026).
REAL = {
    "ocid": "ocds-9t57fa-180928", "date": "2026-12-02T00:00:00Z", "tag": ["compiled"],
    "tender": {
        "id": "180928", "title": "PR10119867", "mainProcurementCategory": "services",
        "additionalProcurementCategories": ["services"],
        "description": "The Road Accident Fund (RAF) wishes to appoint a suitable service provider to provide  logistical services",
        "documents": [
            {"title": "Standard Bidding Document 4.pdf", "format": "pdf",
             "url": "https://www.etenders.gov.za/home/Download?blobName=5e8c.pdf&downloadedFileName=Standard%20Bidding%20Document%204.pdf"},
            {"title": "evil.pdf", "format": "pdf", "url": "https://evil.example.com/x.pdf"},
        ],
        "tenderPeriod": {"startDate": "2026-12-02T00:00:00Z", "endDate": "2026-12-09T12:00:00Z"},
        "procuringEntity": {"id": "1", "name": "Road Accident Fund"},
        "procurementMethodDetails": "Request for Quotation",
    },
    "buyer": {"id": "1", "name": "Road Accident Fund"},
}


def rel(n: int) -> dict:
    r = {**REAL, "ocid": f"ocds-{n}", "tender": {**REAL["tender"], "title": f"RFQ {n}"}}
    return r


def test_parse_release():
    row = feed.parse_release(REAL)
    assert row["ocid"] == "ocds-9t57fa-180928"
    assert row["reference_no"] == "PR10119867"
    assert row["buyer"] == "Road Accident Fund"
    assert row["category"] == "services"
    assert row["method"] == "Request for Quotation"
    assert row["closing_at"].startswith("2026-12-09T12:00:00")
    assert row["published_on"] == "2026-12-02"
    assert "  " not in row["description"]
    assert [d["url"] for d in row["documents"]] == [REAL["tender"]["documents"][0]["url"]]   # only eTenders links


def test_category_falls_back_to_additional():
    r = {**REAL, "tender": {**REAL["tender"], "mainProcurementCategory": "", "additionalProcurementCategories": ["consultingServices"]}}
    assert feed.parse_release(r)["category"] == "consultingServices"


def test_fetch_day_skips_a_broken_release():
    """6 releases on the day; #3 is broken, so any page holding it answers 500 (as the real API does)."""
    day_releases = [rel(i) for i in range(1, 7)]
    broken = 3
    calls = []

    def get(_url, p):
        calls.append((p["PageNumber"], p["PageSize"]))
        start = (p["PageNumber"] - 1) * p["PageSize"]
        page = list(range(start + 1, min(start + p["PageSize"], 6) + 1))
        if broken in page:
            return 500, None
        return 200, {"releases": [day_releases[i - 1] for i in page]}

    out = feed.fetch_day(get, date(2026, 12, 22))
    assert [r["ocid"] for r in out] == ["ocds-1", "ocds-2", "ocds-4", "ocds-5", "ocds-6"]
    assert calls[0] == (1, feed.PAGE_SIZE)


def test_fetch_day_stops_when_the_api_is_down():
    calls = []

    def get(_url, p):
        calls.append(p)
        return 500, None

    assert feed.fetch_day(get, date(2026, 12, 22)) == []
    assert len(calls) == 1 + feed.PAGE_SIZE   # one page, then one try per release on it: no endless loop


def test_fetch_recent_dedupes_across_days():
    def get(_url, p):
        return 200, {"releases": [rel(1), rel(2)] if p["PageNumber"] == 1 else []}

    rows = feed.fetch_recent(get, days=3, today=date(2026, 12, 22))
    assert sorted(r["ocid"] for r in rows) == ["ocds-1", "ocds-2"]


# ---------------------------------------------------------------- import

class FakeStorage:
    def __init__(self):
        self.files = {}

    def from_(self, bucket):
        assert bucket == "tenders"
        return self

    def upload(self, path, data, opts):
        self.files[path] = (data, opts["content-type"])


class FakeTable:
    def __init__(self, db, name):
        self.db, self.name, self.op = db, name, None

    def insert(self, rows):
        self.op = ("insert", rows); return self

    def update(self, data):
        self.op = ("update", data); return self

    def eq(self, *_):
        return self

    def execute(self):
        self.db.log.append((self.name, *self.op))
        return self


class FakeSB:
    def __init__(self):
        self.storage, self.log = FakeStorage(), []

    def table(self, name):
        return FakeTable(self, name)


JOB = {"id": "imp1", "company_id": "co1", "tender_id": "t1", "documents": [
    {"title": "RFQ.pdf", "format": "pdf", "url": "https://www.etenders.gov.za/home/Download?blobName=a.pdf&downloadedFileName=RFQ%201%20of%202026.pdf"},
    {"title": "SBD 4.docx", "format": "docx", "url": "https://www.etenders.gov.za/home/Download?blobName=b.docx&downloadedFileName=SBD%204.docx"},
    {"title": "Drawings.zip", "format": "zip", "url": "https://www.etenders.gov.za/home/Download?blobName=c.zip&downloadedFileName=Drawings.zip"},
    {"title": "Fake.pdf", "format": "pdf", "url": "https://www.etenders.gov.za/home/Download?blobName=d.pdf&downloadedFileName=Fake.pdf"},
    {"title": "Elsewhere.pdf", "format": "pdf", "url": "https://example.com/x.pdf"},
]}


def fake_download(url):
    if "a.pdf" in url:
        return b"%PDF-1.7 fake"
    if "b.docx" in url:
        return b"PK\x03\x04 fake docx"
    if "d.pdf" in url:
        return b"<html>error page</html>"
    raise AssertionError("should not download " + url)


def test_import_downloads_readable_files_and_skips_the_rest():
    sb = FakeSB()
    import_job.process_import(sb, JOB, fake_download)
    assert len(sb.storage.files) == 2
    paths = sorted(sb.storage.files)
    assert all(p.startswith("co1/t1/") for p in paths)
    inserts = [x for x in sb.log if x[0] == "tender_files"]
    assert len(inserts) == 1 and len(inserts[0][2]) == 2                    # one insert for the whole pack
    names = sorted(r["file_name"] for r in inserts[0][2])
    assert names == ["RFQ 1 of 2026.pdf", "SBD 4.docx"]
    done = [x for x in sb.log if x[0] == "tender_imports"][-1][2]
    assert done["status"] == "done"
    assert "Drawings.zip" in done["error"] and "Fake.pdf" in done["error"] and "Elsewhere.pdf" in done["error"]


def test_import_with_nothing_readable_fails_with_a_clear_message():
    sb = FakeSB()
    import_job.process_import(sb, {**JOB, "documents": JOB["documents"][2:3]}, fake_download)
    last = sb.log[-1]
    assert last[0] == "tender_imports" and last[2]["status"] == "failed"
    assert "Download them from eTenders" in last[2]["error"]


def test_import_without_documents():
    sb = FakeSB()
    import_job.process_import(sb, {**JOB, "documents": []}, fake_download)
    assert "listed no documents" in sb.log[-1][2]["error"]
