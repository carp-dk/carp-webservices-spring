# CAWS load tests

[k6](https://k6.io) scripts for checking CAWS before a large study (~50–100k participants). They cover
the three loads such a study puts on the server:

| Script | What it simulates | Main question |
|---|---|---|
| `signup-burst.js` | Many people scanning the self-signup QR code at once | How many signups/s before latency or errors climb? |
| `bulk-anonymous.js` | A researcher generating N anonymous accounts in one export | How long do 50k / 100k accounts take, and does it finish? |
| `participants.js` | Phones signing in together, deploying, then uploading data on a timer | Do sign-in, onboarding and uploads hold up at study scale? |

`setup-study.js` creates the live study with self-signup turned on that the others use.

## Before you run

- **Install k6:** `brew install k6`.
- **Start with the local stack**: `bash deployment.sh` for Postgres, Keycloak and RabbitMQ, plus CAWS on
  the `local` profile. Don't point these scripts at dev, test or prod until a local run is clean, and
  tell people first if you do.
- **Back up the Docker volumes** before a large run if your local database holds data you care about.
  Each run adds real Keycloak accounts, deployments and data, and there is no cleanup script.
- **Blank the `TEAMS_*` webhook variables** in the environment CAWS runs with. Otherwise every error
  under load posts to the real Teams channels.
  From the repo root, running CAWS with your local env file and no webhooks:

  ```bash
  set -a; source ./_.local.env; set +a
  export TEAMS_SERVER_WEBHOOK_URL= TEAMS_CLIENT_WEBHOOK_URL= TEAMS_HEARTBEAT_WEBHOOK_URL= TEAMS_DEV_WEBHOOK_URL=
  SPRING_PROFILES_ACTIVE=local ./gradlew bootRun
  ```
- **Self-signup rate limit:** CAWS allows 20 signups per IP per minute. The scripts send a random
  `X-Forwarded-For` per request, which CAWS honours when k6 connects from loopback or a private
  address (the local setup). Against a server behind a proxy, raise
  `SELF_SIGNUP_RATE_LIMIT_PER_IP_PER_MINUTE` on that server for the duration of the test.

## Settings

| Variable | Default | Used by |
|---|---|---|
| `BASE_URL` | `http://localhost:8080` | all |
| `KC_URL` / `KC_REALM` | `http://localhost:8090` / `Carp` | all |
| `RESEARCHER_USERNAME` / `RESEARCHER_PASSWORD` / `KC_CLIENT_ID` / `KC_CLIENT_SECRET` | – | setup, bulk: a researcher signed in with a password grant (client needs direct access grants); refreshed automatically |
| `RESEARCHER_TOKEN` | – | bulk: a researcher access token instead of the password grant. Not enough for `setup-study.js`, which needs a token issued *after* it creates the study |
| `APP_CLIENT_ID` / `APP_REDIRECT_URI` | – | the Keycloak client and redirect URI the study app signs in with |
| `PHONE_ROLE` / `PARTICIPANT_ROLE` | `Phone` / `Participant` | all |

Each script lists its own knobs at the top (`RATE`, `COUNT`, `PHONES`, `UPLOAD_INTERVAL`, ...).

## Running

```bash
cd load-test
source out/local.env        # see "Local researcher" below

k6 run setup-study.js                                   # writes out/study.json
k6 run -e RATE=20 -e HOLD=3m signup-burst.js
k6 run -e COUNT=50000 bulk-anonymous.js                 # writes out/links.csv
k6 run -e SIGNIN=links -e PHONES=2000 -e UPLOAD_INTERVAL=20 participants.js
```

The first run of each is worth doing at tiny scale (`PHONES=3`, `RATE=3`, `COUNT=20`) to check the
flow end to end; increase one variable at a time after that.

`participants.js` signs phones in with self-signup by default; `SIGNIN=links` uses the magic links from
`bulk-anonymous.js` instead (one link per phone, so `COUNT` must be at least `PHONES`).

### Local researcher

The local realm has no study-app client, so locally the magic links redirect through the public
`caws-dashboard-local` client. `out/local.env` (git-ignored) holds the settings, including a
`loadtest-researcher` account with the researcher role created in the local Keycloak:

```bash
export RESEARCHER_USERNAME=loadtest-researcher
export RESEARCHER_PASSWORD=...
export KC_CLIENT_ID=caws-dashboard-local
export APP_CLIENT_ID=caws-dashboard-local
export APP_REDIRECT_URI=http://localhost:3000/loadtest-callback
```

For another environment, use the client and redirect URI the study app really signs in with, and a
researcher account on that environment.

## Scaling the numbers to the real study

A laptop can't run 100k phones, but the server only sees the request rate:

```
upload requests/s = phones / upload interval (s)
```

100k phones uploading every 15 minutes is ~110 requests/s. `PHONES=2200` with `UPLOAD_INTERVAL=20`
produces the same rate. Use the upload interval and batch size the study app is actually configured
with when you know them. `BATCH_SIZE` (measurements per upload) controls request size.

For sign-ins, the risk is the opening burst: a lecture hall or a campaign email where hundreds of people
sign up within a minute. A burst of 500 people in a minute is ~8 signups/s, so find the rate where
`signup-burst.js` starts failing and make sure it's comfortably above that.

## What to watch while it runs

- **k6 output:** `http_req_duration` per request name, `http_req_failed`, `dropped_iterations` (the
  server can't keep up with the target rate), and the custom `participant_login_duration`,
  `participant_onboard_duration` and `bulk_export_duration`.
- **CAWS:** `/actuator/prometheus`, especially `hikaricp_connections_pending` (a pool of 20 that is
  saturated), JVM heap and GC, and `http_server_requests_seconds`. The Grafana in `deployment/monitoring`
  reads these.
- **Postgres:** `select state, wait_event_type, count(*) from pg_stat_activity group by 1, 2;` and
  slow queries. CAWS (20) and Keycloak (50) share Postgres's 100 connections.
- **Keycloak:** CPU and response times. Sign-in, token refresh and account creation all go through it,
  so it's often the first thing to saturate.
- **Logs:** CAWS errors and 5xx during the run.

## Notes

- The test protocol has one smartphone (`Phone`) with a step-count measure. CAWS opens each
  deployment's data streams from the protocol when the phone reports `DeviceDeployed`, so the phones
  only upload, as the app does.
- The phone's sign-in follows the magic link's redirects to the authorization code and exchanges it
  at the token endpoint, then refreshes the token before it expires (15 minutes locally).
- Uploads go to `/api/data-stream-service-zip` (gzip). Set `UPLOAD_GZIP=false` for the plain endpoint.
- `bulk_export_duration` is measured by polling every 5 seconds, so it's only accurate to about 5 seconds.
- `out/` holds study ids, the local researcher password and **live magic links**. It is git-ignored; don't share its contents.
