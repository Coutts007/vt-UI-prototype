"""Measurements keyed in by hand (D58): the client's POST /profiles/manual and the tailor's form."""

import uuid
from datetime import UTC, datetime
from typing import Any

import pytest
from app.models import AuditLog, Client, Consent, Measurement, MeasurementProfile
from app.services.exports import captures_csv
from httpx import AsyncClient
from ingest_support import FREE_CODE, SECRET, SEED, key, payload
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from support import bearer, sign_in
from test_authorisation import fits_contract

ROUTE = "/api/v1/profiles/manual"
SITES = ["stature", "shoulder", "chest", "waist", "hip", "sleeve", "outleg", "inleg", "neck"]
VALUES = {"stature": 1650, "chest": 920, "waist": 780, "hip": 1010, "inleg": 760}
HEADERS = {"X-App-Version": "9.9.9"}


def values(**changes: int | None) -> list[dict[str, Any]]:
    given = {**VALUES, **changes}
    return [{"site_code": site, "value_mm": given.get(site)} for site in SITES]


async def new_client(http: AsyncClient) -> dict[str, str]:
    """A client of Wanjiru's with no profiles and outside the study (every seed code has one)."""
    token = await sign_in(http, "wanjiru@vt.test")
    reply = await http.post("/api/v1/clients", json={}, headers=bearer(token))
    assert reply.status_code == 201, reply.text
    return {"client_id": reply.json()["client_id"], "client_code": reply.json()["client_code"]}


def manual(code: str, version: int = 1, **changes: Any) -> dict[str, Any]:
    capture = payload(FREE_CODE, version)
    body = {
        "profile_id": str(uuid.uuid4()),
        "client_code": code,
        "version": version,
        "captured_at": datetime.now(UTC).isoformat(),
        "covariates": capture["covariates"],
        "consent": capture["consent"],
        "values": values(),
    }
    return {**body, **changes}


async def send(http: AsyncClient, body: dict[str, Any], secret: str = SECRET) -> Any:
    return await http.post(ROUTE, json=body, headers={**key(body, secret), **HEADERS})


def seed_client(code: str) -> dict[str, Any]:
    return next(c for c in SEED["clients"] if c["client_code"] == code)


async def tailor_entry(
    http: AsyncClient, client_id: str, email: str = "wanjiru@vt.test", **changes: Any
) -> Any:
    token = await sign_in(http, email)
    body = {"profile_id": str(uuid.uuid4()), "values": values(), "consent_confirmed": True}
    return await http.post(
        f"/api/v1/clients/{client_id}/profiles/manual",
        json={**body, **changes},
        headers=bearer(token),
    )


async def rows_of(session: AsyncSession, profile_id: str) -> dict[str, Measurement]:
    found = await session.scalars(
        select(Measurement).where(Measurement.profile_id == uuid.UUID(profile_id))
    )
    return {row.site_code: row for row in found}


# --- The client ---


async def entered(http: AsyncClient, **changes: Any) -> tuple[dict[str, str], dict[str, Any], Any]:
    """A fresh client's first entry: the client, the body sent and the reply."""
    who = await new_client(http)
    body = manual(who["client_code"], **changes)
    return who, body, await send(http, body)


async def test_a_client_entry_is_stored_flagged_and_audited(
    client: AsyncClient, session: AsyncSession
) -> None:
    _, body, reply = await entered(client)
    assert reply.status_code == 201, reply.text
    fits_contract("ProfileAccepted", reply.json())
    row = await session.get(MeasurementProfile, uuid.UUID(body["profile_id"]))
    assert row and row.source == "client_entry" and row.status == "final"
    assert row.session_id is None and row.rules_version is None and row.landmarks_front is None
    rows = await rows_of(session, body["profile_id"])
    assert len(rows) == 9 and {r.method for r in rows.values()} == {"manual"}
    assert (rows["chest"].value_mm, rows["chest"].confidence_flag) == (920, "check")
    assert rows["chest"].flag_reasons == ["self_reported"]
    assert (rows["neck"].value_mm, rows["neck"].confidence_flag) == (None, "fail")
    assert rows["neck"].flag_reasons == ["not_entered"]
    audit = await session.scalar(select(AuditLog).where(AuditLog.entity_id == body["profile_id"]))
    assert audit and (audit.action, audit.actor_type) == ("profile_ingest", "client")
    assert audit.detail["source"] == "client_entry" and "920" not in str(audit.detail)


async def test_a_replay_is_the_same_reply_and_stores_nothing_twice(client: AsyncClient) -> None:
    _, body, first = await entered(client)
    second = await send(client, body)
    assert (first.status_code, second.status_code) == (201, 201)
    assert first.json() == second.json()


@pytest.mark.parametrize(
    "change",
    [
        {"values": values(stature=None)},
        {"values": values(stature=900)},
        {"values": values()[:8]},
        {"values": values()[:8] + [{"site_code": "chest", "value_mm": 900}]},
        {"values": values(chest=50)},
        {"status": "final"},
        {"measurements": []},
        {"values": [{**row, "confidence_flag": "pass"} for row in values()]},
    ],
)
async def test_bad_entries_are_refused(client: AsyncClient, change: dict[str, Any]) -> None:
    _, _, reply = await entered(client, **change)
    assert reply.status_code == 422, reply.text


async def test_a_wrong_secret_is_refused(client: AsyncClient) -> None:
    who, _, first = await entered(client)
    assert first.status_code == 201
    reply = await send(client, manual(who["client_code"], version=2), secret="cd" * 32)
    assert reply.status_code == 403 and reply.json()["code"] == "client_secret_refused"


async def test_consent_is_needed(client: AsyncClient) -> None:
    who = await new_client(client)
    body = manual(who["client_code"])
    body["consent"]["scope"] = ["measurements_only"]
    reply = await send(client, body)
    assert reply.status_code == 422 and reply.json()["code"] == "consent_missing"


async def test_a_study_participant_cannot_enter_by_hand(client: AsyncClient) -> None:
    reply = await send(client, manual(FREE_CODE))
    assert reply.status_code == 422, reply.text
    assert reply.json()["errors"] == [{"field": "client_code", "code": "study_not_allowed"}]


async def test_an_older_version_is_a_conflict_like_a_capture(client: AsyncClient) -> None:
    who, _, first = await entered(client, version=2)
    assert first.status_code == 201
    reply = await send(client, manual(who["client_code"], version=2))
    assert reply.status_code == 409 and reply.json()["code"] == "profile_version_conflict"


async def test_the_tailor_sees_an_entered_profile(client: AsyncClient) -> None:
    who, body, reply = await entered(client)
    assert reply.status_code == 201
    token = await sign_in(client, "wanjiru@vt.test")
    listed = await client.get(f"/api/v1/clients/{who['client_id']}/profiles", headers=bearer(token))
    mine = next(p for p in listed.json() if p["profile_id"] == body["profile_id"])
    fits_contract("ProfileSummary", mine)
    assert (mine["source"], mine["capture_mode"]) == ("client_entry", None)
    shown = await client.get(f"/api/v1/profiles/{body['profile_id']}", headers=bearer(token))
    assert shown.status_code == 200, shown.text
    view = shown.json()
    assert (view["session"], view["source"], view["rules_version"]) == (None, "client_entry", None)
    assert view["landmarks_front"] is None and len(view["measurements"]) == 9


async def test_a_deletion_request_reaches_an_entered_profile(
    client: AsyncClient, session: AsyncSession
) -> None:
    who, body, first = await entered(client)
    assert first.status_code == 201
    reply = await client.post(
        "/api/v1/deletion-requests",
        json={"client_code": who["client_code"], "reason": "delete"},
        headers={"X-Client-Secret": SECRET},
    )
    assert reply.status_code == 202, reply.text
    session.expire_all()
    row = await session.get(MeasurementProfile, uuid.UUID(body["profile_id"]))
    assert row is None or row.status == "deleted"


async def test_study_exports_never_hold_an_entered_profile(
    client: AsyncClient, session: AsyncSession
) -> None:
    _, body, reply = await entered(client)
    assert reply.status_code == 201
    text, _ = await captures_csv(session, None)
    assert body["profile_id"] not in text


# --- The tailor ---


async def test_a_tailor_entry_is_the_newest_version_and_passes(
    client: AsyncClient, session: AsyncSession
) -> None:
    seeded = seed_client("AB1001")
    reply = await tailor_entry(client, seeded["client_id"])
    assert reply.status_code == 201, reply.text
    fits_contract("ProfileAccepted", reply.json())
    before = max(p["version"] for p in SEED["profiles"] if p["client_id"] == seeded["client_id"])
    assert reply.json()["version"] == before + 1
    row = await session.get(MeasurementProfile, uuid.UUID(reply.json()["profile_id"]))
    assert row and (row.source, row.status) == ("tailor_entry", "final")
    assert row.covariates["height_mm_entered"] == 1650
    rows = await rows_of(session, reply.json()["profile_id"])
    assert (rows["chest"].confidence_flag, rows["chest"].flag_reasons) == ("pass", [])
    assert rows["neck"].confidence_flag == "fail"
    consent = await session.scalar(
        select(Consent).where(Consent.client_id == row.client_id, Consent.source == "tailor")
    )
    assert consent and "measure" in consent.scope
    audit = await session.scalar(
        select(AuditLog).where(AuditLog.entity_id == reply.json()["profile_id"])
    )
    assert audit and (audit.action, audit.actor_type) == ("profile_ingest", "user")
    assert audit.user_id is not None


async def test_the_tailor_must_confirm_consent(client: AsyncClient) -> None:
    who = await new_client(client)
    for confirmed in (False, None):
        reply = await tailor_entry(client, who["client_id"], consent_confirmed=confirmed)
        assert reply.status_code == 422


async def test_a_tailor_reaches_only_their_own_clients(client: AsyncClient) -> None:
    reply = await tailor_entry(client, seed_client("CD2001")["client_id"])
    assert reply.status_code == 403


async def test_a_tailor_retry_stores_nothing_twice(client: AsyncClient) -> None:
    who = await new_client(client)
    token = await sign_in(client, "wanjiru@vt.test")
    body = {"profile_id": str(uuid.uuid4()), "values": values(), "consent_confirmed": True}
    route = f"/api/v1/clients/{who['client_id']}/profiles/manual"
    first = await client.post(route, json=body, headers=bearer(token))
    second = await client.post(route, json=body, headers=bearer(token))
    assert (first.status_code, second.status_code) == (201, 201), first.text
    assert first.json()["version"] == second.json()["version"]


async def test_a_tailor_entry_does_not_lock_out_the_clients_phone(
    client: AsyncClient, session: AsyncSession
) -> None:
    """D45 holds phone data for its tailor; the tailor's own entry must not hold the code."""
    who = await new_client(client)
    assert (await tailor_entry(client, who["client_id"])).status_code == 201
    unclaimed = await session.scalar(select(Client).where(Client.client_code == who["client_code"]))
    assert unclaimed and unclaimed.secret_hash is None
    capture = payload(who["client_code"], version=5)
    reply = await client.post("/api/v1/profiles", json=capture, headers=key(capture))
    assert reply.status_code == 201, reply.text
    # The claim reaches the tailor's entry, so it is audited as a claim over data (D45).
    claim = await session.scalar(
        select(AuditLog).where(
            AuditLog.action == "client_code_claim",
            AuditLog.client_id == uuid.UUID(who["client_id"]),
        )
    )
    assert claim and claim.detail == {"over_data": True}


async def test_a_tailor_cannot_enter_for_a_study_participant(client: AsyncClient) -> None:
    reply = await tailor_entry(client, seed_client(FREE_CODE)["client_id"])
    assert reply.status_code == 422, reply.text
    assert reply.json()["errors"] == [{"field": "client_code", "code": "study_not_allowed"}]
