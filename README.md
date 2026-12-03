# Virtual Tailor

A phone measures nine tailoring sites from two views, inside the browser. Photos never leave the phone and only numbers reach the server. A tailor dashboard turns profiles into orders and WhatsApp specification sheets.

## Quick start

You need Git, Node 22, [uv](https://docs.astral.sh/uv/), Docker and Make.

```bash
make setup
make lint && make typecheck && make test && make build
```

Run the app and API while developing:

```bash
make dev-web   # http://localhost:5173
make dev-api   # http://localhost:8000/api/v1/health
```

### Run everything locally with one command

From the repository root (`compose.yaml`), with Docker running:

```bash
docker compose up -d --build --wait   # or: make up
```

This starts Postgres, runs the migrations, starts the API, loads the demo data and serves the web app through Caddy:

| What                          | Address                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------ |
| Web app and API on one origin | http://localhost:8080 (also https://localhost:8443, Caddy's local certificate) |
| API alone                     | http://localhost:8000/api/v1/health, docs at http://localhost:8000/api/v1/docs |

`localhost` counts as a secure context, so the camera works over plain HTTP on this machine. Change the ports in `deploy/.env` (`VT_HTTP_PORT`, `VT_HTTPS_PORT`, `VT_API_PORT`); the tailor directory needs `DIRECTORY_ENABLED=true` and `VITE_FEATURE_DIRECTORY=true` there. Stop with `docker compose down` (or `make down`); the database volume is kept unless you also pass the volumes flag.

### Run on a phone

1. Start the stack as above, so the API answers on `localhost:8000`.
2. Connect the phone with USB debugging or wireless debugging (`adb devices` shows it as `device`).
3. Build and serve the app for the phone (Ctrl+C stops it). Choose one:

   ```bash
   make phone-web   # real body detection: production build on http://localhost:5174
   make dev-web     # simulated vision on http://localhost:5173 (screens only, no real measuring)
   ```

   `make phone-web` warns when no API answers on `localhost:8000` and sets up `adb reverse tcp:5174 tcp:5174` when exactly one phone is connected. For `make dev-web`, run `adb reverse tcp:5173 tcp:5173` yourself.

4. Open `http://localhost:5174/` (or `:5173`) in Chrome on the phone. Use `localhost`, not the laptop's network address: Chrome only allows the camera on `localhost` or HTTPS. Run `adb reverse` again after the phone reconnects (`adb reverse --list` shows what is forwarded).

`make dev-web` cannot run the real MediaPipe and OpenCV workers, so on the dev server a capture stops at "Measuring could not start". It never completes on simulated numbers unless a tab opts into the replay on `/dev/capture-tuning`, and then the capture screen says so. Measure with `make phone-web`. Run it again after a code change, since it serves a build.

## Commands

| Target                                                   | What it does                                                                                                   |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `make setup`                                             | Installs Node and Python dependencies and the git hooks                                                        |
| `make dev-web`, `make dev-api`, `make phone-web`         | The web app on 5173 (proxies `/api` to 8000; mock with `VITE_API_MODE=mock`) and the API on 8000               |
| `make up`, `make down`, `make seed`                      | The whole local stack (`compose.yaml`): web and API on localhost:8080, API on localhost:8000, demo seed loaded |
| `make lint`, `make typecheck`, `make test`               | Checks; `test-web` and `test-api` run one side                                                                 |
| `make parity`                                            | Regenerates the parity fixtures from `vt_measure` and runs them in Python and TypeScript                       |
| `make contract`                                          | Validates `packages/contracts/openapi.yaml`, regenerates the types and the seed, fails on drift                |
| `make e2e`, `make e2e-real-api`, `make stack-check`      | Playwright on the mock, on the real API through Caddy, and on the production build with rate limits            |
| `make fuzz`, `make load`                                 | Schemathesis on every endpoint; the Locust load test on a 2 vCPU limit                                         |
| `make licences`, `make build`, `node scripts/budget.mjs` | Licence gate, production web build, bundle budgets                                                             |
| `make lighthouse`                                        | Lighthouse CI on the built app (accessibility, time to interactive, weight)                                    |
| `make study-*`                                           | The study laptop profile (`docs/study-site.md`)                                                                |
| `make prod-*`                                            | The production VM profile (`docs/runbook.md`)                                                                  |

## Configuration

Copy `.env.example` to `.env` for local settings. Never commit `.env`. Every setting is documented there; the important ones:

| Variable                                                                                    | Meaning                                                                                                                                             |
| ------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ENV`                                                                                       | `development`, `staging` or `production`. Production refuses default secrets, the demo seed and `RATE_LIMITS_OFF`, and keeps the approvals guard on |
| `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `RETENTION_DATABASE_URL`                          | The API connects as `vt_app`, migrations as the owner, the nightly job as `vt_retention`                                                            |
| `JWT_SECRET`, `IP_PEPPER`, `SIGNED_URL_SECRET`                                              | Tokens, address hashing, sheet links. At least 32 characters in production                                                                          |
| `VT_APP_DB_PASSWORD`, `VT_RETENTION_DB_PASSWORD`, `POSTGRES_PASSWORD`                       | Role passwords, set by the migration                                                                                                                |
| `TRUSTED_PROXIES`                                                                           | Networks whose `X-Forwarded-For` is believed (Caddy's)                                                                                              |
| `DIRECTORY_ENABLED`, `DIRECTORY_CODES_*`                                                    | The tailor directory and its daily code limits                                                                                                      |
| `VITE_API_MODE`, `VITE_API_BASE_URL`                                                        | `mock` or `http`; the API prefix                                                                                                                    |
| `VITE_FEATURE_FRONT_CAMERA`, `VITE_FEATURE_TORCH_CUE`, `VITE_FEATURE_DIRECTORY`             | Flags, off in production builds                                                                                                                     |
| `VT_SITE_ADDRESS`, `VT_ACME_EMAIL`, `VT_DATA_DIR`, `BACKUP_AGE_RECIPIENT`, `VT_API_WORKERS` | Production only, in `deploy/prod.env`                                                                                                               |

## Deploy

- **Study site (no cloud):** `docs/study-site.md`. The whole stack on the encrypted study laptop and a local router.
- **Production VM:** `docs/runbook.md`. One VM, Docker Compose, Caddy with a public certificate, firewall, nightly `age`-encrypted backups with a restore drill, two API workers.

## Calibrate, freeze, analyse

- `docs/calibration.md`: export the calibration bundle, fit a draft with `vt-ml`, review the model card, register and freeze through the admin API (only the owner freezes), bundle the frozen file.
- `docs/analysis.md`: `vt-analysis` on the test-cohort export under the frozen rules; deterministic tables, plots and `results.md`.
- `docs/handover.md`: what is ready, what waits for study data, and the calibration-day commands.

## Documents

`docs/api-contract.md`, `docs/architecture.md` (private), `docs/data-inventory.md`, `docs/dpia-technical-annex.md`, `docs/retention-schedule.md`, `docs/incident-response.md`, `docs/integration-report.md`, `docs/LICENSES.md`, `docs/PROGRESS.md`, `docs/reports/` (synthetic samples and model cards).
