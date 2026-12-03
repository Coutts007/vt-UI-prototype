"""markers may be absent: a capture without the printed sheet (scale from stated height)

Revision ID: 0012
Revises: 0011
"""

from alembic import op
from sqlalchemy.dialects import postgresql

revision = "0012"
down_revision = "0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for column in ("marker_front", "marker_side"):
        op.alter_column(
            "measurement_profile", column, existing_type=postgresql.JSONB(), nullable=True
        )
        # A JSON null stored earlier by the ORM reads the same as SQL NULL; make them one thing.
        op.execute(f"UPDATE measurement_profile SET {column} = NULL WHERE {column} = 'null'::jsonb")


def downgrade() -> None:
    for column in ("marker_front", "marker_side"):
        op.alter_column(
            "measurement_profile", column, existing_type=postgresql.JSONB(), nullable=False
        )
