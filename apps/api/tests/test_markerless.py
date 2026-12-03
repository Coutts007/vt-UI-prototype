"""A capture without the printed sheet: scale from the stated height (sheet-free capture)."""

import json
import uuid
from pathlib import Path
from typing import Any

from app.models import MeasurementProfile
from httpx import AsyncClient
from ingest_support import ROUTE, key, payload
from sqlalchemy.ext.asyncio import AsyncSession
from vt_measure.derive import derive

RULES = json.loads(
    (Path(__file__).parents[3] / "packages/rules/rules-0.1-uncalibrated.json").read_text()
)


def derived_rows(body: dict[str, Any]) -> list[dict[str, Any]]:
    """What a phone that computed these numbers would have sent."""
    data = {**body, "session": {**body["session"]}}
    sites = derive(data, RULES).sites
    return [
        {
            "site_code": code,
            "value_mm": row.value_mm,
            "method": "auto",
            "confidence_flag": row.flag,
            "flag_reasons": row.reasons,
        }
        for code, row in sites.items()
    ]


async def test_null_markers_are_accepted_and_rederive_from_height(
    client: AsyncClient, session: AsyncSession
) -> None:
    body = payload(marker_front=None, marker_side=None, rules_version=RULES["rules_version"])
    body["session"]["free_arm"] = None
    body["session"]["front_checks"]["marker"] = "skipped"
    body["session"]["side_checks"]["marker"] = "skipped"
    body["measurements"] = derived_rows(body)
    stature = next(m for m in body["measurements"] if m["site_code"] == "stature")
    assert stature["flag_reasons"] == ["scale_from_height"]
    assert all(
        "scale_from_height" in m["flag_reasons"] for m in body["measurements"] if m["value_mm"]
    )
    reply = await client.post(ROUTE, json=body, headers=key(body))
    assert reply.status_code == 201, reply.text
    kinds = [c["kind"] for c in reply.json()["server_checks"]]
    assert "client_server_mismatch" not in kinds and "rederive_failed" not in kinds
    row = await session.get(MeasurementProfile, uuid.UUID(body["profile_id"]))
    assert row and row.marker_front is None and row.marker_side is None


async def test_a_profile_with_markers_derives_as_before(client: AsyncClient) -> None:
    body = payload(rules_version=RULES["rules_version"])
    rows = derived_rows(body)
    assert not any("scale_from_height" in row["flag_reasons"] for row in rows)
    assert body["marker_front"] is not None and body["marker_side"] is not None
