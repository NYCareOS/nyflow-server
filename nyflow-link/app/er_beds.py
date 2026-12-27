"""Bed and point names for the ER triage page. IT lists them in LINK_ER_BEDS and staff press one.

Nobody types a bed, so a patient's name or HN cannot get in. A bed that is not in the list is dropped,
never an error: a wrong bed must not stop a patient from being saved.
"""
import re

MAX_BEDS, MAX_LEN = 40, 40  # app.encounter.bed_label holds 40 characters


def parse(raw: str | None) -> tuple[str, ...]:
    return tuple(name for part in (raw or "").split(",") if (name := " ".join(part.split())))


def problems(beds: tuple[str, ...]) -> list[str]:
    """Names the position, not the text: a number that looks like an HN must not reach the log."""
    out = []
    if len(beds) > MAX_BEDS:
        out.append(f"LINK_ER_BEDS ใส่ได้ไม่เกิน {MAX_BEDS} ชื่อ (ตอนนี้ {len(beds)})")
    for i, name in enumerate(beds, 1):
        if len(name) > MAX_LEN:
            out.append(f"LINK_ER_BEDS ชื่อที่ {i} ยาวเกิน {MAX_LEN} ตัวอักษร")
        if re.search(r"\d{5}", name):
            out.append(f"LINK_ER_BEDS ชื่อที่ {i} มีเลขติดกัน 5 ตัวขึ้นไป คล้าย HN ใส่ได้เฉพาะชื่อเตียงหรือจุด")
        if name in beds[:i - 1]:
            out.append(f"LINK_ER_BEDS ชื่อที่ {i} ซ้ำกับชื่อก่อนหน้า")
    return out


def pick(beds: tuple[str, ...], label) -> str | None:
    name = label.strip() if isinstance(label, str) else None
    return name if name in beds else None
