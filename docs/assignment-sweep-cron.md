# Assignment sweep — cron-job.org setup

The complaint-assignment sweep must run **every minute** in each environment. On Vercel nothing runs it by itself: `api/index.ts` never starts the `setInterval` in `server.ts`. Instead, [cron-job.org](https://cron-job.org) calls an endpoint every minute.

Without the sweep:
- unanswered job offers never expire,
- missed offers are never counted toward auto off-duty,
- the 9:00 IST pool release doesn't run, and
- waiting complaints only go out when a provider switches on duty or opens the app.

Background: `docs/complaint-assignment-algorithm.md` (§3.6, §7) and `docs/complaint.md` §5.1.

---

## 1. The endpoint

| | Production | Development |
|---|---|---|
| URL | `https://nexus.serwise.co.in/api/jobs/assignment-sweep` | `https://nexus.dev.serwise.co.in/api/jobs/assignment-sweep` |
| Method | `POST` (`GET` also works) | same |
| Header | `Authorization: Bearer <CRON_SECRET>` | same, with the dev secret |
| Vercel project | `nexus` (team `devops-serwises-projects`) | `nexus-dev` |

Code: `src/routes/jobs.route.ts` → `src/controllers/jobs.controller.ts` → `src/jobs/assignmentSweep.ts`.

One run does the following, in order:
1. Expires unanswered offers past their deadline.
2. Counts each expiry as a missed offer (3 in a row switches the provider off duty).
3. Runs the daily pool release (from 9:00 IST).
4. Matches the pool of waiting complaints to free providers.

The pushes and realtime events it sends are kept alive past the response with Vercel `waitUntil` (`src/utils/background.ts`).

Responses:

| Status | Meaning |
|---|---|
| `200` `{ skipped, expiredOffers, roundsStarted }` | Ran. `skipped: true` means a previous run on the same instance was still going, which is harmless |
| `401` | Wrong or missing `Authorization` header |
| `503` | `CRON_SECRET` isn't configured on that deployment, so the endpoint is disabled |
| `404` | The deployed nexus predates the sweep endpoint |

---

## 2. Where the secret lives

Each environment has its own 64-character hex secret.

| Place | Production | Development | Status |
|---|---|---|---|
| Local reference copy (gitignored) | `nexus/.env.prod` → `CRON_SECRET` | `nexus/.env.dev` → `CRON_SECRET` | ✅ created 2026-12-14 |
| Firebase Remote Config (nexus project) | `PROD_CRON_SECRET` | `DEV_CRON_SECRET` | ✅ published 2026-12-14 (template v26) |
| Vercel env | `nexus` → Production → `CRON_SECRET` | `nexus-dev` → Production → `CRON_SECRET` | ✅ added 2026-12-14 (Encrypted) — takes effect on the next deploy |

**Why Vercel env is required.** `ConfigLoader.init` skips the Remote Config fetch entirely when every *required* key already resolves from Vercel env, a cold-start optimisation. `CRON_SECRET` is optional, so it doesn't force that fetch. If the deployment has all its required keys in Vercel env, the Remote Config value is never read and the endpoint answers `503`. Setting it in Vercel env always works. Remote Config is only a fallback.

`.env.dev` / `.env.prod` are **not loaded** by nexus: ConfigLoader reads `.env.<NODE_ENV>`, i.e. `.env.development` / `.env.production`. They are only the place to copy the values from. Never commit them; `.env.*` is gitignored.

---

## 3. Add the secret to Vercel

**Already done on 2026-12-14** for both projects. Keep this section for rotation or a new environment.

You need the Vercel CLI logged in to an account in the `devops-serwises-projects` team (`npx vercel login`). Vercel env values in this team are write-only, so they can't be read back with `vercel env pull`.

From `nexus/`:

```bash
# Production — project "nexus"
node -e "process.stdout.write(require('dotenv').parse(require('fs').readFileSync('.env.prod')).CRON_SECRET)" \
  | npx vercel env add CRON_SECRET production --scope devops-serwises-projects --project nexus

# Development — project "nexus-dev" (its pre-prod branch deploys as that project's "production")
node -e "process.stdout.write(require('dotenv').parse(require('fs').readFileSync('.env.dev')).CRON_SECRET)" \
  | npx vercel env add CRON_SECRET production --scope devops-serwises-projects --project nexus-dev
```

If your CLI version doesn't support `--project`, link the folder first (`npx vercel link --project nexus --scope devops-serwises-projects`) and drop the flag. Alternatively, use the dashboard: Project → Settings → Environment Variables → `CRON_SECRET`, Production.

**Env vars only apply to new deployments.** Redeploy each project, or ship the next release, after adding them.

---

## 4. Create the cron jobs on cron-job.org

Do this once the nexus build that contains `/api/jobs/assignment-sweep` is deployed to that environment. Before then you'll get `404`.

For **each** environment, go to cron-job.org → **Create cronjob**:

1. **Title:** `nexus PROD assignment sweep` (or `nexus DEV …`).
2. **URL:** from the table in section 1.
3. **Execution schedule:** *Every minute*.
4. **Advanced:**
   - **Request method:** `POST`.
   - **Headers:** add `Authorization` with value `Bearer <secret>`. Copy the secret from `.env.prod` / `.env.dev`, and keep the space after `Bearer`.
   - **Timeout:** the default 30 s is plenty. A run normally takes well under a second.
5. **Notifications:** turn on *notify on failure* and *notify when the job is disabled automatically*. cron-job.org disables jobs that keep failing.
6. Save, then use **Test run**. The response should be `200` with `"success": true`.

Then watch the job's **History** for a few minutes: every row should be `200`.

---

## 5. Verify end to end (dev first)

1. On dev, raise a complaint from serwise while exactly one provider is on duty and in range.
2. Don't answer the popup on that provider's phone.
3. Within about 6 minutes (the 5-minute offer plus up to 1 minute until the next sweep), the ticket timeline in watchtower shows **"Provider did not answer the job offer in time"**, and the offer moves to the next provider, or the complaint goes back to waiting.
4. A cron-job.org history row from that minute shows `"expiredOffers": 1`.

---

## 6. Rotating the secret

1. Generate a new value: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. Update it in **all** places for that environment:
   - `.env.prod` / `.env.dev`,
   - Vercel env (`npx vercel env rm CRON_SECRET production …` then `add`, and redeploy),
   - Remote Config (`PROD_CRON_SECRET` / `DEV_CRON_SECRET`),
   - the cron-job.org header.
3. Expect `401`s between the redeploy and the cron-job.org update. That's harmless: the next minute catches up.

---

## 7. Troubleshooting

| Symptom | Check |
|---|---|
| `503 Scheduled jobs are not configured` | `CRON_SECRET` is missing in that project's Vercel env, or the deployment predates adding it, so redeploy |
| `401 Unauthorized` | The header must be exactly `Authorization: Bearer <secret>`. Check you didn't paste the dev secret into the prod job or vice versa |
| `404` | That environment's deployment doesn't include the sweep yet |
| `200` but offers never expire | Check the migrations ran on that DB: `20261207120000_provider_duty_assignment`, `20261214120000_assignment_rounds`, `20261214130000_provider_last_seen` |
| Popups after 17:00 never arrive | Expected unless the provider has radix open. Outside push hours only online providers are offered jobs (design doc §3.6). Check that radix's heartbeat build is installed |
| Job disabled by cron-job.org | It failed repeatedly. Fix the cause, then re-enable it in the dashboard |
