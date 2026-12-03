"""Measurements keyed in by hand instead of the camera (D58).

The client's path follows POST /profiles for the secret, replays, versions, conflicts, consent and
rate limit. Neither path re-derives anything (there is nothing to re-derive) and neither is ever
study data: a code enrolled in the study is refused, and every study query reads captures only.
"""

import uuid
from datetime import UTC, datetime
from typing import Any

import structlog
from fastapi import Request
from fastapi.responses import JSONResponse
from sqlalchemy import exists, func, select
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncSession

from app.errors import ApiError
from app.models import (
    Client,
    Conflict,
    Consent,
    DeletedProfile,
    Measurement,
    MeasurementProfile,
    Participant,
    ServerCheck,
    UserAccount,
)
from app.schemas import ManualProfilePayload, ManualValue, TailorManualEntry
from app.security.client_secret import matches, well_formed
from app.security.ip_hash import ip_hash, keyed_hash
from app.services import audit
from app.services.ingest import (
    CHANGE_WINDOW,
    CODE_LIMIT,
    HOUR,
    KNOWN_CONSENT_VERSIONS,
    _claim,
    _payload_at_fault,
    _reply,
    _rows_this_round,
    _stored_values,
    _this_round,
    canonical_hash,
    holds_tailor_entries,
    invalid,
    older_app,
)
from app.services.profile_checks import (
    Check,
    change_since_last,
    height_mismatch,
    reference_checks,
    static_bounds,
)
from app.services.rules import lookup_rules
from app.services.settings import read_settings

log = structlog.get_logger()


async def _refuse_study(session: AsyncSession, client: Client) -> None:
    enrolled = await session.scalar(
        select(exists().where(Participant.client_id == client.client_id))
    )
    if enrolled:
        raise invalid("client_code", "study_not_allowed")


async def _withdrawn(session: AsyncSession, client: Client) -> bool:
    return bool(
        await session.scalar(
            select(
                exists().where(
                    Consent.client_id == client.client_id, Consent.withdrawn_at.isnot(None)
                )
            )
        )
    )


async def _newest_final(session: AsyncSession, *where: Any) -> MeasurementProfile | None:
    return await session.scalar(
        select(MeasurementProfile)
        .where(*where, MeasurementProfile.status == "final")
        .order_by(MeasurementProfile.version.desc())
        .limit(1)
    )


def _rows(profile_id: uuid.UUID, values: list[ManualValue], entered_flag: str) -> list[Measurement]:
    """The server sets every flag: a blank site fails, an entered one is entered_flag."""
    rows = []
    for item in values:
        blank = item.value_mm is None
        reasons = (
            ["not_entered"] if blank else (["self_reported"] if entered_flag == "check" else [])
        )
        rows.append(
            Measurement(
                profile_id=profile_id,
                site_code=item.site_code,
                value_mm=item.value_mm,
                method="manual",
                confidence_flag="fail" if blank else entered_flag,
                flag_reasons=reasons,
            )
        )
    return rows


async def _store_checks(
    request: Request,
    session: AsyncSession,
    client: Client,
    row: MeasurementProfile,
    values: dict[str, int | None],
    sex: str,
    previous: MeasurementProfile | None,
    current_rules: str,
) -> None:
    """Warnings only, as for a capture, less the ones about a capture (re-derivation, rules)."""
    try:
        async with session.begin_nested():
            found: list[Check] = []
            rules = await lookup_rules(request.app.state.rules, session, current_rules)
            if rules is not None:
                anomaly = rules.get("anomaly", {})
                if anomaly.get("per_sex"):
                    found += reference_checks(values, sex, anomaly)
                else:
                    found += static_bounds(values, anomaly.get("static_ratio_bounds", {}))
            if (
                previous is not None
                and abs(previous.captured_at - row.captured_at) <= CHANGE_WINDOW
            ):
                found += change_since_last(
                    values, await _stored_values(session, previous.profile_id)
                )
            found += height_mismatch(values.get("stature"), client.height_mm)
            for item in found:
                session.add(ServerCheck(profile_id=row.profile_id, **item))
            await session.flush()
    except Exception as error:
        log.error("server_checks_failed", error_type=type(error).__name__)


def _values(values: list[ManualValue]) -> dict[str, int | None]:
    return {item.site_code: item.value_mm for item in values}


async def ingest_manual(
    request: Request,
    session: AsyncSession,
    raw: dict[str, Any],
    body: ManualProfilePayload,
    secret: str | None,
    sending_version: str | None,
) -> JSONResponse:
    """POST /profiles/manual: the guard order of POST /profiles (9.2), with no capture."""
    settings = await read_settings(session)
    client = await session.scalar(
        select(Client)
        .where(Client.client_code == body.client_code, Client.deleted_at.is_(None))
        .with_for_update(key_share=True)
    )
    if not client:
        raise ApiError("code_not_found")
    claimed = client.secret_hash is not None
    if not (matches(secret, client.secret_hash) if claimed else well_formed(secret)):
        raise ApiError("client_secret_refused")

    payload_hash = canonical_hash(raw)
    existing = await session.get(MeasurementProfile, body.profile_id)
    if (
        existing
        and existing.client_id == client.client_id
        and existing.payload_sha256 == payload_hash
    ):
        if (
            not claimed
            and existing.claim_round == client.claim_round
            and await _rows_this_round(session, client) == 1
        ):
            assert secret is not None
            _claim(request, session, client, secret, over_data=True)
        reply = await _reply(session, existing)
        await session.commit()
        return reply
    if not claimed and await _rows_this_round(session, client):
        raise ApiError("client_secret_refused")
    deleted = await session.get(DeletedProfile, body.profile_id)
    if deleted and deleted.client_id not in (None, client.client_id):
        raise invalid("profile_id", "profile_id_reused")
    if deleted:
        raise ApiError("profile_deleted")
    if existing:
        raise invalid("profile_id", "profile_id_reused")

    if older_app(sending_version or "", settings["min_app_version"]):
        raise ApiError("stale_app_version")
    consent = body.consent
    known = consent.consent_version in KNOWN_CONSENT_VERSIONS or (
        consent.consent_version == settings["consent_version"]
    )
    if (
        "measure" not in consent.scope
        or not known
        or consent.withdrawn_at
        or await _withdrawn(session, client)
    ):
        raise ApiError("consent_missing")
    await _refuse_study(session, client)

    await request.app.state.limiter.hit(
        "profile-code", keyed_hash(request, body.client_code), CODE_LIMIT, HOUR
    )

    newest = await _newest_final(session, MeasurementProfile.client_id == client.client_id)
    is_final = newest is None or body.version > newest.version
    previous = await _newest_final(session, *_this_round(client))
    try:
        seen = await session.scalar(
            select(Consent).where(
                Consent.client_id == client.client_id,
                Consent.consent_version == consent.consent_version,
                Consent.given_at == consent.given_at,
            )
        )
        if seen:
            seen.claim_round = client.claim_round
        else:
            session.add(
                Consent(
                    client_id=client.client_id,
                    consent_version=consent.consent_version,
                    language=consent.language,
                    scope=list(consent.scope),
                    given_at=consent.given_at,
                    claim_round=client.claim_round,
                    source="app",
                )
            )
        row = MeasurementProfile(
            profile_id=body.profile_id,
            client_id=client.client_id,
            source="client_entry",
            version=body.version,
            captured_at=body.captured_at,
            status="final" if is_final else "conflict",
            covariates={**raw["covariates"], "code_verified": True},
            payload_sha256=payload_hash,
            claim_round=client.claim_round,
        )
        session.add(row)
        if not claimed:
            assert secret is not None
            over = await holds_tailor_entries(session, client)
            _claim(request, session, client, secret, over_data=over)
        await session.flush()
        session.add_all(_rows(row.profile_id, body.values, "check"))
        if not is_final:
            assert newest is not None
            session.add(
                Conflict(
                    client_id=client.client_id,
                    server_profile_id=newest.profile_id,
                    incoming_profile_id=row.profile_id,
                )
            )
        audit.record(
            session,
            actor_type="client",
            action="profile_ingest",
            entity_type="measurement_profile",
            entity_id=row.profile_id,
            client_id=client.client_id,
            ip_hash=ip_hash(request),
            detail={"version": body.version, "status": row.status, "source": row.source},
        )
        await session.flush()
    except DBAPIError as error:
        if not _payload_at_fault(error):
            raise
        log.warning("profile_refused_by_database", error_type=type(error).__name__)
        await session.rollback()
        raise invalid("body", "not_storable") from None

    await _store_checks(
        request,
        session,
        client,
        row,
        _values(body.values),
        body.covariates.sex,
        previous,
        settings["current_rules_version"],
    )
    reply = await _reply(session, row)
    await session.commit()
    return reply


async def enter_by_tailor(
    request: Request,
    session: AsyncSession,
    user: UserAccount,
    client: Client,
    raw: dict[str, Any],
    body: TailorManualEntry,
) -> JSONResponse:
    """POST /clients/{client_id}/profiles/manual: the tailor's own measurements, newest version."""
    settings = await read_settings(session)
    # The same row lock as an upload, so the version below cannot be taken twice.
    await session.refresh(client, with_for_update={"key_share": True})
    payload_hash = canonical_hash(raw)
    existing = await session.get(MeasurementProfile, body.profile_id)
    if existing:
        if (
            existing.client_id == client.client_id
            and existing.source == "tailor_entry"
            and existing.payload_sha256 == payload_hash
        ):
            reply = await _reply(session, existing)
            await session.commit()
            return reply
        raise invalid("profile_id", "profile_id_reused")
    if await session.get(DeletedProfile, body.profile_id):
        raise invalid("profile_id", "profile_id_reused")
    if await _withdrawn(session, client):
        raise ApiError("consent_missing")
    await _refuse_study(session, client)

    top = await session.scalar(
        select(func.max(MeasurementProfile.version)).where(
            MeasurementProfile.client_id == client.client_id
        )
    )
    previous = await _newest_final(session, MeasurementProfile.client_id == client.client_id)
    now = datetime.now(UTC)
    values = _values(body.values)
    sex = client.sex if client.sex in ("female", "male") else "unspecified"
    row = MeasurementProfile(
        profile_id=body.profile_id,
        client_id=client.client_id,
        source="tailor_entry",
        version=(top or 0) + 1,
        captured_at=now,
        status="final",
        covariates={
            "height_mm_entered": values["stature"],
            "sex": sex,
            "clothing_fit": client.clothing_fit if client.clothing_fit == "loose" else "fitted",
            "code_verified": True,
        },
        payload_sha256=payload_hash,
        claim_round=client.claim_round,
    )
    session.add(
        Consent(
            client_id=client.client_id,
            consent_version=settings["consent_version"],
            language=user.locale if user.locale in ("en", "sw") else "en",
            scope=["measure", "measurements_only"],
            given_at=now,
            claim_round=client.claim_round,
            source="tailor",
        )
    )
    session.add(row)
    await session.flush()
    session.add_all(_rows(row.profile_id, body.values, "pass"))
    audit.record(
        session,
        actor_type="user",
        user_id=user.user_id,
        action="profile_ingest",
        entity_type="measurement_profile",
        entity_id=row.profile_id,
        client_id=client.client_id,
        ip_hash=ip_hash(request),
        detail={"version": row.version, "status": row.status, "source": row.source},
    )
    await session.flush()
    await _store_checks(
        request,
        session,
        client,
        row,
        values,
        sex,
        previous,
        settings["current_rules_version"],
    )
    reply = await _reply(session, row)
    await session.commit()
    return reply
