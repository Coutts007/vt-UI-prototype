"""measurements keyed in by hand: a profile without a capture (D58)

Revision ID: 0013
Revises: 0012
"""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0013"
down_revision = "0012"
branch_labels = None
depends_on = None

CAPTURE_ONLY = ("session_id", "landmarks_front", "landmarks_side", "rules_version")


def upgrade() -> None:
    op.add_column(
        "measurement_profile",
        sa.Column("source", sa.String(12), nullable=False, server_default="capture"),
    )
    op.create_check_constraint(
        "profile_source_allowed",
        "measurement_profile",
        "source IN ('capture', 'client_entry', 'tailor_entry')",
    )
    op.alter_column(
        "measurement_profile", "session_id", existing_type=postgresql.UUID(), nullable=True
    )
    op.alter_column(
        "measurement_profile", "landmarks_front", existing_type=postgresql.JSONB(), nullable=True
    )
    op.alter_column(
        "measurement_profile", "landmarks_side", existing_type=postgresql.JSONB(), nullable=True
    )
    op.alter_column(
        "measurement_profile", "rules_version", existing_type=sa.String(40), nullable=True
    )
    # A capture still has everything it had; an entered profile has none of it.
    op.create_check_constraint(
        "capture_fields_match_source",
        "measurement_profile",
        "(source = 'capture') = ("
        + " AND ".join(f"{column} IS NOT NULL" for column in CAPTURE_ONLY)
        + ") AND (source = 'capture' OR ("
        + " AND ".join(f"{column} IS NULL" for column in CAPTURE_ONLY)
        + "))",
    )
    op.drop_constraint("method_allowed", "measurement", type_="check")
    op.create_check_constraint(
        "method_allowed", "measurement", "method IN ('auto', 'override', 'manual')"
    )
    op.drop_constraint("source_allowed", "consent", type_="check")
    op.create_check_constraint(
        "source_allowed", "consent", "source IN ('app', 'study_paper', 'tailor')"
    )


def downgrade() -> None:
    # Entered profiles cannot exist in the older schema.
    op.execute("DELETE FROM measurement_profile WHERE source <> 'capture'")
    op.execute("DELETE FROM consent WHERE source = 'tailor'")
    op.drop_constraint("source_allowed", "consent", type_="check")
    op.create_check_constraint("source_allowed", "consent", "source IN ('app', 'study_paper')")
    op.drop_constraint("method_allowed", "measurement", type_="check")
    op.create_check_constraint("method_allowed", "measurement", "method IN ('auto', 'override')")
    op.drop_constraint("capture_fields_match_source", "measurement_profile", type_="check")
    op.alter_column(
        "measurement_profile", "rules_version", existing_type=sa.String(40), nullable=False
    )
    op.alter_column(
        "measurement_profile", "landmarks_side", existing_type=postgresql.JSONB(), nullable=False
    )
    op.alter_column(
        "measurement_profile", "landmarks_front", existing_type=postgresql.JSONB(), nullable=False
    )
    op.alter_column(
        "measurement_profile", "session_id", existing_type=postgresql.UUID(), nullable=False
    )
    op.drop_constraint("profile_source_allowed", "measurement_profile", type_="check")
    op.drop_column("measurement_profile", "source")
