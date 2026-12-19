# Complaint assignment simulator

A virtual environment for testing **who gets offered a complaint, and when**, without phones, real providers or waiting for real time to pass.

You describe a situation in a small YAML file: providers (where they are, duty, app open or not, how much work they've done), complaints, and what happens (a customer raises a job, a provider rejects, an hour passes, someone switches off duty). The simulator plays it out through the **real nexus code** on a simulated clock and checks the outcome you expect. A full day takes under a second.

```
$ yarn sim C-01
✔ PASS  C-01  An unanswered offer moves to the next provider after 5 minutes

── Tue 2026-12-15 ────────────────────────────────
  11:00  c1    ▶ customer raises a complaint (air conditioner)
  11:00  c1    📨 offered to ravi — push + in-app · 5 km, 0 jobs/day, 0 open, 2 candidates
  11:06  c1    ⌛ ravi didn't answer in time — offer taken back
  11:06  c1    📨 offered to amit — push + in-app · 10 km, 0 jobs/day, 0 open, 1 candidate, pool
  11:06  c1    ✔ offered to amit
  11:06  ravi  ✔ 1 missed offers in a row
```

How this fits into testing overall: [`docs/testing/assignment-test-plan.md`](../docs/testing/assignment-test-plan.md). All predefined cases, in plain English: [`docs/testing/assignment-test-cases.md`](../docs/testing/assignment-test-cases.md).

---

## 1. What is real and what is virtual

| Real (production code) | Virtual |
|---|---|
| Eligibility: duty, skill, 15 km or same city, job limit, one offer at a time | **Clock.** Simulated, so 5 minutes or a whole night pass instantly |
| Ranking: jobs per day, open jobs, last job, distance | **Database.** A throwaway local Postgres database (`nexus_sim`), wiped before every case |
| Offers, 5-minute expiry, accept and reject | **Push, realtime and Telegram.** Recorded instead of sent; nothing leaves your machine |
| The every-minute sweep, run on the minute like cron-job.org | **Providers and customers.** Created from the YAML; "bots" can answer offers by themselves |
| The pool matching, daily 9:00 release, rounds | **Radix heartbeats.** "App open" providers are refreshed every simulated minute, like the real app |
| Duty switch, 3-missed-offers auto off duty | |
| Push hours 9:00–17:00, the online-only rule after hours | |

What the simulator does **not** test is anything on the phone or in the browser: the popup and ringer, the duty card, watchtower screens, real FCM delivery. Those are covered by the device checklist in the test plan.

---

## 2. One-time setup

1. **Install nexus dependencies:** `cd nexus && yarn install`.
2. **Have a local Postgres running.** The same one you use for `yarn test` is fine.
3. **Tell the simulator how to reach it.** Create `nexus/.env.sim`. It is gitignored; never commit it.
   ```
   SIM_DATABASE_URL=postgresql://postgres:<your-password>@localhost:5432/nexus_sim?schema=public
   ```
   If the file is missing, the simulator uses `postgres:postgres@localhost:5432/nexus_sim`.
4. **Check it works:** `yarn sim A-01`. The first run creates the `nexus_sim` database and its tables.

**Safety:** the simulator **refuses to run** unless the database is on `localhost` and its name contains `sim` or `test`. It deletes everything in that database before every case. It never talks to dev or prod.

---

## 3. The GUI (recommended)

```
cd nexus
yarn sim:ui
```
Then open **http://localhost:4600** in your browser.

- **Left:** every case, grouped by area, with ✓ pass / ✗ fail after it has run. Search by ID, name or tag. **▶ Run all cases** runs the whole set.
- **Run & watch** (opens automatically when you click a case):
  - the case plays out on a **map**: providers are circles, complaints are squares, a dashed blue line is an offer and a solid green line is an accepted job;
  - the **timeline** sits beside it. Click any line, or use ⏮ ◀ ▶ ▶| ⏭, the slider, or ← → and Space, to see the map at that moment. The dashed circle is the 15 km range of the complaint in focus;
  - below: pass/fail per check and the provider and complaint tables.
- **Build / edit:**
  - change a case, or create one with **＋ New case**, using forms instead of YAML:
    - providers: location, skills, duty, app open, workload, and how they answer offers;
    - complaints;
    - the steps in order, with **✔ Check** rows for what must be true;
  - **📍 place on map** then click the map to position someone;
  - errors show on the right as you type;
  - **▶ Run this case** runs your unsaved edits. **💾 Save** writes the YAML file. New cases go to `simulator/scenarios/z-team/`.
- **YAML:** the file behind the case, for full control. Saving from this tab keeps your comments; saving from the builder rewrites the file neatly.

Each case link can be bookmarked or shared (`http://localhost:4600/#case=c-offers/c01-offer-expires.yaml`). The GUI only listens on your own machine and uses the same local `nexus_sim` database as the command line.

## 3a. The shared online copy (for testers)

**https://assignment-simulator.vercel.app**: the same GUI hosted on Vercel, so testers need no setup. The browser asks for a password: any user name, plus the team password, which the nexus owner has (`nexus/.env.sim.hosted`, `SIM_UI_PASSWORD`).

Differences from the local one:
- **Read-only.** You can open, run, build and edit cases, but **💾 Save** becomes **⬇ Download .yaml**. To keep a case, a developer adds the downloaded file to `simulator/scenarios/z-team/` and redeploys.
- **One run at a time for everyone.** All testers share one simulator database (`nexus_sim`, separate from dev and prod, wiped on every run). If several people press Run together, the runs queue for a moment each.
- Nothing is sent to real people: no pushes, no Telegram, no realtime. Same as locally.

**Redeploying** after cases or simulator code change (developers, from `nexus/`, with the Vercel CLI logged in to the `devops-serwises-projects` team):
```
node simulator/deploy/build.mjs
cd .sim-deploy && npx vercel deploy --prod --yes --scope devops-serwises-projects
```
After a `prisma/schema.prisma` change, also sync the simulator database's tables first, using the URL in `.env.sim.hosted`:
```
DATABASE_URL=<SIM_DATABASE_URL> DIRECT_URL=<SIM_DATABASE_URL> npx prisma db push --skip-generate --accept-data-loss
```

How it's built:
- `simulator/deploy/build.mjs` bundles `simulator/ui/vercel.ts` and the nexus code it needs into one function, with esbuild.
- The function runs in region `sin1`, next to the Neon database.
- Vercel project: `assignment-simulator`. Env: `SIM_DATABASE_URL`, `SIM_UI_PASSWORD`.
- The simulator refuses any remote database whose name doesn't contain `sim`.

## 3b. Command line

| Command | What it does |
|---|---|
| `yarn sim` | Run **every** case and print one line each. Failed cases print their full timeline at the end |
| `yarn sim C-01` | Run one case and print its full timeline and summary |
| `yarn sim C` or `yarn sim e-pool` | Every case whose ID starts with `C`, or in the `e-pool` folder |
| `yarn sim expiry` | Every case with `expiry` in its file name |
| `yarn sim path/to/file.yaml` | Run a file anywhere, e.g. a draft outside `scenarios/` |
| `yarn sim --tag push-hours` | Only cases with that tag |
| `yarn sim --list` | List all cases |
| `yarn sim C-01 --verbose` | Also show every push, including the job popup pushes and the customer's, and every Telegram call |
| `yarn sim --md` | Also save a Markdown report per case in `simulator/reports/`, handy to attach to a ticket |
| `yarn sim:catalog` | Regenerate `docs/testing/assignment-test-cases.md` after adding or changing cases |
| `yarn test` | Runs every scenario too, as part of the normal test suite (against `nexus_test`) |

The exit code is 0 when everything passed and 1 when a case failed, so it works in CI.

### Reading the timeline

| Mark | Meaning |
|---|---|
| `▶` | Something a person did: a step in your file, or a bot answering |
| `📨 offered to X — push + in-app` | An offer during push hours (9:00–17:00): FCM push with the full-screen popup |
| `📨 offered to X — in-app (app open, after hours)` | An offer outside push hours, only possible because X had the app open |
| `… · 5 km, 1.5 jobs/day, 2 open, 3 candidates` | Why X was chosen: distance, jobs per day worked, open jobs, how many providers were eligible |
| `pool` / `round 2` / `declined it before` | Offered by the pool dispatcher / in a later round / X had said no in an earlier round |
| `⌛` `❌` `✅` `↩️` | Offer expired / rejected / accepted / withdrawn because the provider went off duty |
| `⏳ waiting in the pool` | Nobody can take it right now, with the reason (no provider vs providers busy) |
| `🌅 daily release` | The 9:00 release started a new round |
| `🚨 Telegram alert` | Admins would get the "no provider" alert |
| `📲 push: "…"` | A non-job push to a provider, e.g. "You are now off duty" |
| `✔` / `✘` | One of your `expect` checks passed / failed |

After the timeline come two tables: per provider (offers, accepted, rejected, missed, withdrawn, duty now) and per complaint (final state, how many offers, round, time from raised to accepted).

---

## 4. Writing a case

Copy [`TEMPLATE.yaml`](TEMPLATE.yaml) into the right folder under `scenarios/`, give it the next free ID, and edit it. Folders and ID letters:

| Letter | Folder | Area |
|---|---|---|
| A | `a-eligibility` | Who may be offered at all |
| B | `b-ranking` | Who is offered first |
| C | `c-offers` | Offers, expiry, accept/reject, missed offers |
| D | `d-duty` | Duty switch, admin actions |
| E | `e-pool` | Waiting complaints, matching, alerts |
| F | `f-release` | Rounds and the daily 9:00 release |
| G | `g-push-hours` | 9:00–17:00 push vs after-hours online-only |
| H | `h-full-day` | Long, realistic days |
| Z | `z-team` | Anything else, e.g. cases written from bug reports |

A case has five parts.

### 4.1 Header

```yaml
id: E-06
name: One sentence saying what must happen
description: |
  Why it matters, in plain words.
tags: [pool, alerts]
start: 2026-12-15 11:00      # IST
cron: true                   # optional; false = the sweep only runs on explicit `sweep: true` steps
center: { lat: 23.0225, lng: 72.5714, city: Ahmedabad }   # optional; default Ahmedabad
settings:                    # optional; overrides for this case only
  offerTimeoutMinutes: 5
```

`settings` keys and their production defaults:
- `maxDistanceKm` 15
- `maxOpenJobs` 4
- `offerTimeoutMinutes` 5
- `workloadWindowDays` 7
- `missedOffersBeforeOffDuty` 3
- `waitingMaxAgeDays` 7
- `poolReleaseHourIst` 9
- `poolMinRoundMinutes` 60
- `pushHoursStartIst` 9
- `pushHoursEndIst` 17
- `onlineWindowSeconds` 150

### 4.2 Providers

```yaml
providers:
  - name: ravi
    location: { north: 3 }                # see "Locations"
    skills: [air_conditioner, fridge]     # default [air_conditioner]
    onDuty: true                          # default true
    online: true                          # radix open; default true. Only matters 17:00–9:00
    active: true                          # account active; default true
    history: { jobs: 6, daysWorked: 3, lastJobHoursAgo: 5 }   # last 7 days; default 0 jobs, 1 day, 24h
    openJobs: 2                           # accepted but unfinished now; they count toward the limit of 4
    missedOffers: 0                       # missed offers in a row so far
    autoRespond: { action: accept, afterMinutes: 2 }          # optional bot
```

- **Jobs per day** = `history.jobs ÷ history.daysWorked`. `daysWorked` includes today when the provider is on duty. Examples: `{ jobs: 3, daysWorked: 2 }` is 1.5 jobs/day; a new provider has 0.
- **`openJobs`** are treated as accepted long ago, so they count toward the job limit but not toward jobs per day.
- **Skills:** `air_conditioner`, `fridge`, `washing_machine`, `geyser`, `master_purifier`.
- **Bots (`autoRespond`)** answer every offer by themselves:
  - `autoRespond: accept`: accept 1 minute after the offer.
  - `{ action: reject, afterMinutes: 3 }`.
  - `{ action: [accept, reject], afterMinutes: 2 }`: alternate per offer.
  - `ignore`: never answer, so every offer expires. Use this for "provider fell asleep".

### 4.3 Complaints

```yaml
complaints:
  - name: c1                              # raised later by a `raise:` step
    device: air_conditioner               # default
    location: { south: 2 }                # default: the centre
  - name: overnight
    raisedAt: "2026-12-14 22:00"          # or "-10h": already waiting when the case starts
    declinedBy: [ravi]                    # said no in an earlier round (needs raisedAt)
```

**Locations,** for both providers and complaints:

| Write | Means |
|---|---|
| `{ north: 5 }`, `{ south: 3, east: 2 }` | Kilometres from the centre, in the centre's city |
| `{ lat: 23.07, lng: 72.57, city: Ahmedabad }` | An exact map pin |
| `{ city: Surat }` | City only, no map pin. Tests the same-city fallback |
| `none` | No address at all |
| (omitted) | At the centre |

Distances between two things follow from their positions. A provider at `{ north: 5 }` and a complaint at `{ south: 3 }` are 8 km apart.

### 4.4 Steps

Steps run top to bottom.

| Step | What happens |
|---|---|
| `raise: c1` or `raise: [c1, c2]` | Customer raises it now. nexus immediately tries to offer it |
| `accept: ravi` / `reject: ravi` | Ravi answers **his current unanswered offer** (the case fails if he has none) |
| `dutyOn: ravi` / `dutyOff: ravi` | Ravi flips his duty switch in radix |
| `adminDutyOff: ravi` | An admin switches Ravi off in watchtower |
| `adminAssign: { complaint: c1, provider: ravi }` | An admin force-assigns from watchtower |
| `appOpen: ravi` / `appClose: ravi` | Ravi opens radix (online) / puts it in the background (offline signal sent) |
| `appKilled: ravi` | Phone dies or app is force-closed: heartbeats just stop, no offline signal |
| `complete: c1` | The job is finished, freeing a slot under the job limit |
| `advance: 6m` | Let time pass: `30s`, `5m`, `2h`, `1d`, `1h30m` |
| `advanceTo: "2026-12-16 09:00"` | Let time pass until then (IST) |
| `sweep: true` | Run the sweep right now, e.g. with `cron: false` |
| `note: "text"` | A comment shown in the timeline |
| `expect: …` | Check the state now (next section) |

**Time rules that trip people up**

- Offers last 5 minutes, and the sweep runs on the minute. So an offer made at 11:00 is taken back at **11:06**: `advance: 5m` is not enough, `advance: 6m` is.
- When time passes, the sweep runs every simulated minute, like cron-job.org. Minutes where nothing can change are skipped, which is why a night takes milliseconds.
- To answer an offer, `accept:` or `reject:` must come before it expires, i.e. within 5 minutes of it.
- Everything is IST. The push hours, 9:00 release and "days worked" all use IST days.

### 4.5 Expectations

```yaml
- expect:
    complaint: c1
    offeredTo: ravi              # unanswered offer held by ravi
    # assignedTo: ravi           # accepted by / force-assigned to ravi
    # waiting: true              # in the pool, or with a reason: no-provider | providers-busy
    # unassigned: true           # nobody holds it (offered or accepted)
    # round: 2
    # offerOrder: [ravi, amit]   # everyone offered so far, in order ([] = none)
    # neverOfferedTo: [amit]
    # pushedTo: ravi             # its latest job popup went out as a push to ravi
```

```yaml
- expect:
    provider: ravi
    onDuty: false
    # online: true
    # missedOffers: 3
    # pendingOffer: c2           # or none
    # offers: 4                  # offers received so far
    # accepted: 2
```

```yaml
- expect:
    telegramAlerts: 1            # "no provider" admin alerts so far
    # waitingCount: 0            # complaints waiting in the pool now
```

Put several checks under one `expect` as a list (`- complaint: …` / `- provider: …`).

**`waiting` reasons:**
- `no-provider`: nobody eligible at all. The cause is off duty, offline after hours, out of range, at the job limit, wrong skill, or already declined this round. Admins get **one** Telegram alert.
- `providers-busy`: eligible providers exist, but each is holding another unanswered offer. **No alert**, because it clears itself.

---

## 5. Turning a bug report into a case

1. **Write the situation down as a case**, with an `expect` for what *should* happen.
2. **Run it.** If it fails, you've reproduced the bug, and the timeline shows exactly where it went wrong.
3. **Give the case and the failing timeline to a developer.** `yarn sim Z-03 --md` writes a report to attach.
4. **After the fix the case passes.** It stays in `scenarios/`, so `yarn test` catches the bug if it ever comes back.

Real example: case **A-05** found that a provider who was only busy with another popup made admins get a "no provider" alert. It was fixed on 2026-12-19, and A-05 and E-05 now guard it.

---

## 6. Troubleshooting

| Problem | Fix |
|---|---|
| `Could not prepare the simulator database` | Postgres isn't running, or the credentials in `.env.sim` are wrong |
| `Refusing to run: … must be a LOCAL database` | `SIM_DATABASE_URL` must point at `localhost` and the database name must contain `sim` or `test` |
| `Invalid scenario …: providers.0.location: …` | The YAML doesn't match the format. The message names the field. Compare with `TEMPLATE.yaml` |
| `ravi has no unanswered offer to accept` | The offer already expired (more than 5 minutes passed) or went to someone else. Check the timeline above the error |
| `unknown provider "ravi"` | Names are case-sensitive and must be declared under `providers:` |
| Times look off by 5½ hours | All times in the file are IST. Don't write `Z` or UTC times |
| A few seconds before anything runs | Every `yarn sim` first syncs the simulator database's tables with `prisma/schema.prisma` (`prisma db push`). Skip it with `--no-push` when the schema hasn't changed |
| Want to see why someone wasn't picked | `--verbose`, and compare the `· km, jobs/day, open, candidates` details on each offer |

---

## 7. For developers

Files:
- `simulator/engine.ts`: the world, the steps, time, checks.
- `scenario.ts`: the YAML format (zod).
- `stubs.ts`: push, realtime and Telegram recorders.
- `time.ts`: simulated clock, IST parsing.
- `report.ts`, `catalog.ts`, `cli.ts`.

How it works:
- Only `Date` is faked (`@sinonjs/fake-timers`), so Prisma and timers run normally.
- Steps call the same service functions the API routes call: `ComplaintService.autoAssignProvider`, `acceptAssignment`, `rejectAssignment`, `assignProvider`, `ProviderDutyService.setDuty` and `heartbeat`, and `runAssignmentSweep`.
- When you add a step or check, extend all three: `scenario.ts`, `engine.ts` and `catalog.ts`.
- `src/tests/simulator/scenarios.test.ts` runs every case under Jest.
