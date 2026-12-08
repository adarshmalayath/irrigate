#!/usr/bin/env python3
"""Create or refresh the usability-study account "Sam".

The account has no real name or email: it signs in with a study address and
holds one garden with a single outdoor zone, "Back garden" (Vegetables, Loamy,
not sheltered). Run it once on the machine that serves the app:

    STUDY_PASSWORD='choose-a-password' python scripts/seed_study_account.py

Without STUDY_PASSWORD a random password is generated and printed once.
STUDY_EMAIL changes the sign-in address (default sam@study.irrigate).
The app also creates the account on start-up when STUDY_MODE is on and
STUDY_PASSWORD is set, which suits hosts whose database is reset on deploy.
"""

import os
import secrets
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dotenv import load_dotenv  # noqa: E402
from werkzeug.security import generate_password_hash  # noqa: E402

from account_store import AccountStore  # noqa: E402

load_dotenv(ROOT / ".env")

ZONE_NAME = "Back garden"
PLANT_TYPE = "Vegetables"
SOIL_TYPE = "Loamy"


def main() -> None:
    email = os.getenv("STUDY_EMAIL", "sam@study.irrigate").strip().lower()
    password = os.getenv("STUDY_PASSWORD", "")
    generated = not password
    if generated:
        password = secrets.token_urlsafe(9)
    if len(password) < 8:
        sys.exit("STUDY_PASSWORD must be at least 8 characters.")
    db_path = os.getenv("DATABASE_PATH", str(ROOT / "instance" / "irrigate.sqlite3"))
    store = AccountStore(db_path)
    user_id = store.ensure_study_account(
        email,
        generate_password_hash(password),
        ZONE_NAME, PLANT_TYPE, SOIL_TYPE,
        os.getenv("STUDY_LABEL", "Test garden, Leicester LE1 7RH"),
        float(os.getenv("STUDY_LAT", "52.620665")),
        float(os.getenv("STUDY_LON", "-1.125526")),
        os.getenv("STUDY_POSTCODE", "LE1 7RH"),
    )
    print(f"Study account Sam is ready (user id {user_id}) in {db_path}.")
    print(f"Sign in with: {email}")
    if generated:
        print(f"Generated password (shown once): {password}")


if __name__ == "__main__":
    main()
