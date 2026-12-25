import pymupdf
import pytest

from extract import Cancelled, extract_pdf


def _pdf(pages: int) -> bytes:
    doc = pymupdf.open()
    for i in range(pages):
        doc.new_page().insert_text((72, 72), f"Page {i + 1} returnable documents SBD 4")
    return doc.tobytes()


def test_stops_when_removed():
    calls = []

    def cancelled():
        calls.append(1)
        return len(calls) > 1   # removed after the first check

    with pytest.raises(Cancelled):
        extract_pdf(_pdf(25), ocr=False, cancelled=cancelled)


def test_keeps_going_when_present():
    r = extract_pdf(_pdf(25), ocr=False, cancelled=lambda: False)
    assert r.page_count == 25 and len(r.pages) == 25


def test_removed_check_throttles_and_survives_errors():
    import worker

    class Q:
        def __init__(self, rows, boom=False): self.rows, self.boom = rows, boom
        def select(self, *_): return self
        def eq(self, *_): return self
        def limit(self, *_): return self
        def execute(self):
            if self.boom: raise RuntimeError("network")
            return type("R", (), {"data": self.rows})()

    class SB:
        def __init__(self, q): self.q, self.n = q, 0
        def table(self, _): self.n += 1; return self.q

    sb = SB(Q([]))
    c = worker._removed_check(sb, "f1", every=1000)
    assert c() is True and sb.n == 1
    assert c() is False and sb.n == 1      # throttled: no second query
    assert worker._removed_check(SB(Q([{"id": "f1"}])), "f1")() is False
    assert worker._removed_check(SB(Q([], boom=True)), "f1")() is False
