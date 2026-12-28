# Provider location

Where on-duty providers are, and each day's route. radix (Android) sends it, watchtower's `/provider-map` shows it. Play Store answers are in `radix/docs/PLAY_STORE_SUBMISSION.md`.

## Rules

- Collected **only while on duty**. Nothing is stored for a provider who is off duty, inactive or deleted.
- Radix needs the location permission and the phone's location switched on before a provider can go on duty (decided 28 December 2026). The server does not enforce this: older app versions and duty switched on by an admin still work, and the map shows "Location off".
- Duty, job offers and payments must never depend on MongoDB. If it is missing or down, location endpoints return 503 and the phone keeps its points for later.
- Deleted 30 days after capture, and when the account is deleted. The privacy policy and Play Store answers promise this: change them together.

## Storage

MongoDB, not Postgres. Names and duty state stay in Postgres and are joined by provider id.

| Collection | One document per | Contents |
|---|---|---|
| `provider_locations` | provider | Latest position, accuracy, time, status (`ACTIVE`, `PERMISSION_DENIED`, `GPS_OFF`) |
| `provider_routes` | provider per day (IST) | That day's points; one is kept after 50 m of movement or 10 minutes |

Both expire through a TTL index. The indexes are created by the code, so there is no migration.

## Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /api/me/location/session` | provider | Location-only token (7 days). 409 when off duty |
| `POST /api/me/location/status` | provider | Report `PERMISSION_DENIED` or `GPS_OFF` |
| `POST /api/provider-location/points` | that token, in the body | Upload up to 200 points. `tracking: false` tells the phone to stop |
| `GET /api/user/providers/locations` | admin | On-duty providers. A position older than 5 minutes counts as not updating |
| `GET /api/user/providers/:id/route?date=YYYY-MM-DD` | admin | One day's points |

The phone's native code uploads with the location-only token because JS may not be running. It can do nothing else in the API. Late (offline) points are accepted for 24 hours, only if they fall inside a duty session.

## Setup, per environment

1. Create an Atlas project with one free cluster (one project each for dev and prod), in Mumbai if offered.
2. Create a database user limited to read and write on one database, with a long random password.
3. Allow access from all IPs (`0.0.0.0/0`): Vercel has no fixed address by default, so the password is the protection.
4. Set `MONGODB_URI` in the Vercel project. Where config comes from Firebase Remote Config, use `DEV_MONGODB_URI` or `PROD_MONGODB_URI`. `MONGODB_DB_NAME` is optional (default `serwise_location`).

Free tier: 512 MB, 500 connections, 100 operations a second, and no backups to rely on. That is roughly 250 providers with 30 days of routes.

## Tests

`src/tests/provider-location/` uses a throwaway in-memory MongoDB. The first run downloads its binary.
