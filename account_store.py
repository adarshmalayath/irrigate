"""Account and garden-profile store for the Irrigate web app.

Uses Postgres when DATABASE_URL is set (psycopg 3), otherwise a local SQLite
file. The same SQL runs on both: queries are written with "?" placeholders and
the connection wrapper converts them for Postgres.
"""

import os
import sqlite3
from contextlib import contextmanager
from typing import Any, Dict, Iterable, List, Optional

# Zones offered to new gardens. The second value marks zones that rain does not
# reach (they may still be watered by Auto mode while it rains).
DEFAULT_ZONES = (
    ("Front Garden", False),
    ("Back Garden", False),
    ("Side Bed", True),
    ("Greenhouse", True),
)


class DuplicateGardenNameError(ValueError):
    """Another garden on the same account already has this name."""


class DuplicateEmailError(ValueError):
    """An account with this email address already exists."""


SQLITE_SCHEMA = """
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE COLLATE NOCASE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        plant_type TEXT,
        soil_type TEXT,
        onboarding_complete INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS gardens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        location_label TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        postcode TEXT NOT NULL DEFAULT '',
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS zone_labels (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        zone_id TEXT NOT NULL,
        label TEXT NOT NULL,
        PRIMARY KEY (user_id, zone_id)
    );
    CREATE TABLE IF NOT EXISTS tank_settings (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        water_supplier TEXT NOT NULL DEFAULT '',
        catchment_area_m2 REAL NOT NULL DEFAULT 20,
        collection_efficiency REAL NOT NULL DEFAULT 0.8,
        water_tariff_gbp_per_m3 REAL
    );
    CREATE TABLE IF NOT EXISTS garden_zones (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        garden_id INTEGER NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        sheltered INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        plant_type TEXT,
        soil_type TEXT
    );
    CREATE INDEX IF NOT EXISTS gardens_user_id_idx ON gardens(user_id);
    CREATE INDEX IF NOT EXISTS garden_zones_garden_id_idx ON garden_zones(garden_id);
"""

# Same tables for Postgres. Emails are unique without regard to case, as
# with SQLite's COLLATE NOCASE; coordinates use double precision.
POSTGRES_SCHEMA = """
    CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        email TEXT NOT NULL,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        plant_type TEXT,
        soil_type TEXT,
        onboarding_complete INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_idx ON users (lower(email));
    CREATE TABLE IF NOT EXISTS gardens (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        location_label TEXT NOT NULL,
        latitude DOUBLE PRECISION NOT NULL,
        longitude DOUBLE PRECISION NOT NULL,
        postcode TEXT NOT NULL DEFAULT '',
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS zone_labels (
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        zone_id TEXT NOT NULL,
        label TEXT NOT NULL,
        PRIMARY KEY (user_id, zone_id)
    );
    CREATE TABLE IF NOT EXISTS tank_settings (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        water_supplier TEXT NOT NULL DEFAULT '',
        catchment_area_m2 DOUBLE PRECISION NOT NULL DEFAULT 20,
        collection_efficiency DOUBLE PRECISION NOT NULL DEFAULT 0.8,
        water_tariff_gbp_per_m3 DOUBLE PRECISION
    );
    CREATE TABLE IF NOT EXISTS garden_zones (
        id BIGSERIAL PRIMARY KEY,
        garden_id BIGINT NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        sheltered INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        plant_type TEXT,
        soil_type TEXT
    );
    CREATE INDEX IF NOT EXISTS gardens_user_id_idx ON gardens(user_id);
    CREATE INDEX IF NOT EXISTS garden_zones_garden_id_idx ON garden_zones(garden_id);
"""


class _Connection:
    """One database connection with the same small API for both backends."""

    def __init__(self, raw, postgres: bool):
        self.raw = raw
        self.postgres = postgres

    def _sql(self, sql: str) -> str:
        # Queries use "?" placeholders; Postgres (psycopg) wants "%s".
        return sql.replace("%", "%%").replace("?", "%s") if self.postgres else sql

    def execute(self, sql: str, params=()):
        if self.postgres:
            cursor = self.raw.cursor()
            cursor.execute(self._sql(sql), tuple(params))
            return cursor
        return self.raw.execute(sql, tuple(params))

    def executemany(self, sql: str, rows):
        rows = [tuple(r) for r in rows]
        if not rows:
            return
        if self.postgres:
            with self.raw.cursor() as cursor:
                cursor.executemany(self._sql(sql), rows)
        else:
            self.raw.executemany(sql, rows)

    def executescript(self, script: str):
        if self.postgres:
            with self.raw.cursor() as cursor:
                for statement in (part.strip() for part in script.split(";")):
                    if statement:
                        cursor.execute(statement)
        else:
            self.raw.executescript(script)

    def insert(self, sql: str, params=()) -> int:
        """Run an INSERT and return the new row's id."""
        if self.postgres:
            row = self.execute(sql + " RETURNING id", params).fetchone()
            return int(row["id"])
        return int(self.raw.execute(sql, tuple(params)).lastrowid)

    def table_columns(self, table: str) -> set:
        if self.postgres:
            rows = self.execute(
                "SELECT column_name AS name FROM information_schema.columns "
                "WHERE table_schema = current_schema() AND table_name = ?", (table,),
            ).fetchall()
        else:
            rows = self.raw.execute(f"PRAGMA table_info({table})").fetchall()
        return {r["name"] for r in rows}


SCHEMA_LOCK_ID = 7215504   # any fixed number; identifies the schema-setup lock


class AccountStore:
    def __init__(self, path: str, database_url: Optional[str] = None):
        """`database_url` (or the DATABASE_URL environment variable) selects
        Postgres; without it the store uses the SQLite file at `path`."""
        self.database_url = (database_url if database_url is not None
                             else os.getenv("DATABASE_URL", "")).strip()
        self.postgres = bool(self.database_url)
        self.path = path
        if self.postgres:
            try:
                import psycopg  # noqa: F401
            except ImportError as exc:  # pragma: no cover - depends on install
                raise RuntimeError(
                    "DATABASE_URL is set but psycopg is not installed. Run: pip install -r requirements.txt"
                ) from exc
        else:
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.initialize()

    @property
    def backend(self) -> str:
        return "postgres" if self.postgres else "sqlite"

    @contextmanager
    def connect(self):
        if self.postgres:
            import psycopg
            from psycopg.rows import dict_row
            raw = psycopg.connect(self.database_url, row_factory=dict_row, connect_timeout=15)
        else:
            raw = sqlite3.connect(self.path, timeout=15)
            raw.row_factory = sqlite3.Row
            raw.execute("PRAGMA foreign_keys = ON")
        conn = _Connection(raw, self.postgres)
        try:
            yield conn
            raw.commit()
        except Exception:
            raw.rollback()
            raise
        finally:
            raw.close()

    def initialize(self):
        with self.connect() as conn:
            if self.postgres:
                # Two services sharing one database (study site + full app) may start
                # together; "CREATE TABLE IF NOT EXISTS" can still collide in Postgres,
                # so the second one waits here until the first has set up the schema.
                conn.execute("SELECT pg_advisory_xact_lock(?)", (SCHEMA_LOCK_ID,))
            conn.executescript(POSTGRES_SCHEMA if self.postgres else SQLITE_SCHEMA)
            # Migration: per-zone plant and soil types were added later.
            columns = conn.table_columns("garden_zones")
            for column in ("plant_type", "soil_type"):
                if column not in columns:
                    # IF NOT EXISTS (Postgres): two services sharing one database may
                    # start at the same time and both run this migration.
                    if_missing = "IF NOT EXISTS " if self.postgres else ""
                    conn.execute(f"ALTER TABLE garden_zones ADD COLUMN {if_missing}{column} TEXT")
            self._seed_missing_zones(conn)

    @staticmethod
    def _seed_missing_zones(conn):
        """Give gardens saved before per-garden zones existed the default zones,
        keeping any names the user had already given the fixed zones."""
        rows = conn.execute(
            "SELECT g.id, g.user_id FROM gardens g "
            "WHERE NOT EXISTS (SELECT 1 FROM garden_zones z WHERE z.garden_id = g.id)"
        ).fetchall()
        for row in rows:
            labels = {
                r["zone_id"]: r["label"]
                for r in conn.execute(
                    "SELECT zone_id, label FROM zone_labels WHERE user_id = ?", (row["user_id"],)
                )
            }
            conn.executemany(
                "INSERT INTO garden_zones (garden_id, name, sheltered, sort_order) VALUES (?, ?, ?, ?)",
                [
                    (row["id"], labels.get(name, name), 1 if sheltered else 0, index)
                    for index, (name, sheltered) in enumerate(DEFAULT_ZONES)
                ],
            )

    @staticmethod
    def _zones_for(conn, garden_id: int) -> List[Dict[str, Any]]:
        # A zone without its own plant/soil type uses the account's main choice.
        rows = conn.execute(
            "SELECT z.id, z.name, z.sheltered, "
            "COALESCE(z.plant_type, u.plant_type) AS plant_type, "
            "COALESCE(z.soil_type, u.soil_type) AS soil_type "
            "FROM garden_zones z JOIN gardens g ON g.id = z.garden_id JOIN users u ON u.id = g.user_id "
            "WHERE z.garden_id = ? ORDER BY z.sort_order, z.id",
            (garden_id,),
        ).fetchall()
        return [
            {
                "id": r["id"],
                "name": r["name"],
                "sheltered": bool(r["sheltered"]),
                "plant_type": r["plant_type"],
                "soil_type": r["soil_type"],
            }
            for r in rows
        ]

    @staticmethod
    def _insert_zones(conn, garden_id: int, zones: Iterable[Dict[str, Any]]) -> None:
        conn.executemany(
            "INSERT INTO garden_zones (garden_id, name, sheltered, sort_order, plant_type, soil_type) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            [
                (
                    garden_id,
                    zone["name"],
                    1 if zone.get("sheltered") else 0,
                    index,
                    zone.get("plant_type") or None,
                    zone.get("soil_type") or None,
                )
                for index, zone in enumerate(zones)
            ],
        )

    def _with_zones(self, conn, rows) -> List[Dict[str, Any]]:
        gardens = []
        for row in rows:
            garden = dict(row)
            garden["zones"] = self._zones_for(conn, garden["id"])
            gardens.append(garden)
        return gardens

    def create_user(self, email: str, display_name: str, password_hash: str) -> int:
        try:
            with self.connect() as conn:
                if conn.execute("SELECT 1 FROM users WHERE lower(email) = lower(?)", (email,)).fetchone():
                    raise DuplicateEmailError(email)
                return conn.insert(
                    "INSERT INTO users (email, display_name, password_hash) VALUES (?, ?, ?)",
                    (email, display_name, password_hash),
                )
        except DuplicateEmailError:
            raise
        except Exception as exc:
            # A concurrent sign-up with the same email hits the unique index.
            if _is_integrity_error(exc):
                raise DuplicateEmailError(email) from exc
            raise

    def get_user_by_email(self, email: str) -> Optional[Dict[str, Any]]:
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM users WHERE lower(email) = lower(?)", (email,)).fetchone()
        return dict(row) if row else None

    def get_user(self, user_id: int) -> Optional[Dict[str, Any]]:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT id, email, display_name, plant_type, soil_type, onboarding_complete "
                "FROM users WHERE id = ?", (user_id,),
            ).fetchone()
        return dict(row) if row else None

    def save_onboarding(
        self,
        user_id: int,
        plant_type: str,
        soil_type: str,
        gardens: Iterable[Dict[str, Any]],
    ) -> List[Dict[str, Any]]:
        with self.connect() as conn:
            conn.execute(
                "UPDATE users SET plant_type = ?, soil_type = ?, onboarding_complete = 0 WHERE id = ?",
                (plant_type, soil_type, user_id),
            )
            conn.execute("DELETE FROM gardens WHERE user_id = ?", (user_id,))
            for index, garden in enumerate(gardens):
                garden_id = conn.insert(
                    """INSERT INTO gardens
                       (user_id, name, location_label, latitude, longitude, postcode, is_primary)
                       VALUES (?, ?, ?, ?, ?, ?, ?)""",
                    (
                        user_id,
                        garden["name"],
                        garden["location_label"],
                        garden["latitude"],
                        garden["longitude"],
                        garden.get("postcode", ""),
                        1 if index == 0 else 0,
                    ),
                )
                zones = garden.get("zones") or [
                    {"name": name, "sheltered": sheltered} for name, sheltered in DEFAULT_ZONES
                ]
                self._insert_zones(conn, garden_id, zones)
            conn.execute("UPDATE users SET onboarding_complete = 1 WHERE id = ?", (user_id,))
            rows = conn.execute(
                "SELECT id, name, location_label, latitude, longitude, postcode, is_primary "
                "FROM gardens WHERE user_id = ? ORDER BY id", (user_id,),
            ).fetchall()
            return self._with_zones(conn, rows)

    def list_gardens(self, user_id: int) -> List[Dict[str, Any]]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT id, name, location_label, latitude, longitude, postcode, is_primary "
                "FROM gardens WHERE user_id = ? ORDER BY is_primary DESC, id", (user_id,),
            ).fetchall()
            return self._with_zones(conn, rows)

    def get_garden(self, user_id: int, garden_id: int) -> Optional[Dict[str, Any]]:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT id, name, location_label, latitude, longitude, postcode, is_primary "
                "FROM gardens WHERE user_id = ? AND id = ?", (user_id, garden_id),
            ).fetchone()
            return self._with_zones(conn, [row])[0] if row else None

    def save_garden_zones(
        self, user_id: int, garden_id: int, zones: Iterable[Dict[str, Any]]
    ) -> Optional[Dict[str, Any]]:
        """Replace a garden's zones. Returns the updated garden, or None if it is not the user's."""
        with self.connect() as conn:
            owned = conn.execute(
                "SELECT 1 FROM gardens WHERE id = ? AND user_id = ?", (garden_id, user_id),
            ).fetchone()
            if not owned:
                return None
            conn.execute("DELETE FROM garden_zones WHERE garden_id = ?", (garden_id,))
            self._insert_zones(conn, garden_id, zones)
        return self.get_garden(user_id, garden_id)

    def add_garden(self, user_id: int, garden: Dict[str, Any], max_gardens: int) -> Optional[Dict[str, Any]]:
        """Add a garden (with its zones) to an account after onboarding.
        Returns the new garden, or None when the account already has `max_gardens`.
        Raises DuplicateGardenNameError if the account has a garden with that name
        (case-insensitive)."""
        with self.connect() as conn:
            count = conn.execute(
                "SELECT COUNT(*) AS n FROM gardens WHERE user_id = ?", (user_id,),
            ).fetchone()["n"]
            if count >= max_gardens:
                return None
            if conn.execute(
                "SELECT 1 FROM gardens WHERE user_id = ? AND lower(name) = lower(?)", (user_id, garden["name"]),
            ).fetchone():
                raise DuplicateGardenNameError(garden["name"])
            garden_id = conn.insert(
                """INSERT INTO gardens
                   (user_id, name, location_label, latitude, longitude, postcode, is_primary)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (user_id, garden["name"], garden["location_label"], garden["latitude"],
                 garden["longitude"], garden.get("postcode", ""), 1 if count == 0 else 0),
            )
            self._insert_zones(conn, garden_id, garden["zones"])
        return self.get_garden(user_id, garden_id)

    def rename_garden(self, user_id: int, garden_id: int, name: str) -> Optional[Dict[str, Any]]:
        """Rename one of the user's gardens. Returns the garden, or None if it is not
        the user's. Raises DuplicateGardenNameError if another of the user's gardens
        already has that name (case-insensitive)."""
        with self.connect() as conn:
            owned = conn.execute(
                "SELECT 1 FROM gardens WHERE id = ? AND user_id = ?", (garden_id, user_id),
            ).fetchone()
            if not owned:
                return None
            clash = conn.execute(
                "SELECT 1 FROM gardens WHERE user_id = ? AND id <> ? AND lower(name) = lower(?)",
                (user_id, garden_id, name),
            ).fetchone()
            if clash:
                raise DuplicateGardenNameError(name)
            conn.execute("UPDATE gardens SET name = ? WHERE id = ?", (name, garden_id))
        return self.get_garden(user_id, garden_id)

    def delete_garden(self, user_id: int, garden_id: int) -> str:
        """Remove one of the user's gardens and its zones.
        Returns "deleted", "missing" (not the user's garden) or "last" (the account's
        only garden, which is kept). If the primary garden goes, the oldest remaining
        garden becomes primary."""
        with self.connect() as conn:
            row = conn.execute(
                "SELECT is_primary FROM gardens WHERE id = ? AND user_id = ?", (garden_id, user_id),
            ).fetchone()
            if row is None:
                return "missing"
            count = conn.execute(
                "SELECT COUNT(*) AS n FROM gardens WHERE user_id = ?", (user_id,),
            ).fetchone()["n"]
            if count <= 1:
                return "last"
            conn.execute("DELETE FROM garden_zones WHERE garden_id = ?", (garden_id,))
            conn.execute("DELETE FROM gardens WHERE id = ? AND user_id = ?", (garden_id, user_id))
            if row["is_primary"]:
                nxt = conn.execute(
                    "SELECT id FROM gardens WHERE user_id = ? ORDER BY id LIMIT 1", (user_id,),
                ).fetchone()
                conn.execute("UPDATE gardens SET is_primary = 1 WHERE id = ?", (nxt["id"],))
        return "deleted"

    def get_zone_labels(self, user_id: int) -> Dict[str, str]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT zone_id, label FROM zone_labels WHERE user_id = ?", (user_id,),
            ).fetchall()
        return {row["zone_id"]: row["label"] for row in rows}

    def save_zone_labels(self, user_id: int, labels: Dict[str, str]) -> None:
        with self.connect() as conn:
            conn.execute("DELETE FROM zone_labels WHERE user_id = ?", (user_id,))
            conn.executemany(
                "INSERT INTO zone_labels (user_id, zone_id, label) VALUES (?, ?, ?)",
                [(user_id, zone_id, label) for zone_id, label in labels.items()],
            )

    def get_tank_settings(self, user_id: int) -> Optional[Dict[str, Any]]:
        with self.connect() as conn:
            row = conn.execute(
                "SELECT water_supplier, catchment_area_m2, collection_efficiency, water_tariff_gbp_per_m3 "
                "FROM tank_settings WHERE user_id = ?", (user_id,),
            ).fetchone()
        return dict(row) if row else None

    def save_tank_settings(self, user_id: int, settings: Dict[str, Any]) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO tank_settings
                   (user_id, water_supplier, catchment_area_m2, collection_efficiency, water_tariff_gbp_per_m3)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(user_id) DO UPDATE SET
                     water_supplier = excluded.water_supplier,
                     catchment_area_m2 = excluded.catchment_area_m2,
                     collection_efficiency = excluded.collection_efficiency,
                     water_tariff_gbp_per_m3 = excluded.water_tariff_gbp_per_m3""",
                (
                    user_id,
                    settings["water_supplier"],
                    settings["catchment_area_m2"],
                    settings["collection_efficiency"],
                    settings["water_tariff_gbp_per_m3"],
                ),
            )

    def ensure_study_account(
        self,
        email: str,
        password_hash: str,
        zone_name: str,
        plant_type: str,
        soil_type: str,
        location_label: str,
        latitude: float,
        longitude: float,
        postcode: str = "",
    ) -> int:
        """Create (or refresh) the usability-study account "Sam": one garden
        with one outdoor zone. Returns the user id. Existing gardens are kept;
        a garden is only added when the account has none."""
        with self.connect() as conn:
            row = conn.execute("SELECT id FROM users WHERE lower(email) = lower(?)", (email,)).fetchone()
            if row is None:
                user_id = conn.insert(
                    "INSERT INTO users (email, display_name, password_hash, plant_type, soil_type, "
                    "onboarding_complete) VALUES (?, 'Sam', ?, ?, ?, 1)",
                    (email, password_hash, plant_type, soil_type),
                )
            else:
                user_id = int(row["id"])
                conn.execute(
                    "UPDATE users SET display_name = 'Sam', password_hash = ?, plant_type = ?, "
                    "soil_type = ?, onboarding_complete = 1 WHERE id = ?",
                    (password_hash, plant_type, soil_type, user_id),
                )
            has_garden = conn.execute(
                "SELECT 1 FROM gardens WHERE user_id = ?", (user_id,),
            ).fetchone()
            if not has_garden:
                garden_id = conn.insert(
                    """INSERT INTO gardens
                       (user_id, name, location_label, latitude, longitude, postcode, is_primary)
                       VALUES (?, 'Study garden', ?, ?, ?, ?, 1)""",
                    (user_id, location_label, latitude, longitude, postcode),
                )
                self._insert_zones(conn, garden_id, [{
                    "name": zone_name, "sheltered": False,
                    "plant_type": plant_type, "soil_type": soil_type,
                }])
        return user_id


def _is_integrity_error(exc: Exception) -> bool:
    if isinstance(exc, sqlite3.IntegrityError):
        return True
    try:
        import psycopg
    except ImportError:
        return False
    return isinstance(exc, psycopg.IntegrityError)
