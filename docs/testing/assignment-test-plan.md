# Test plan — complaint assignment

**Scope:** the new way complaints reach providers:
- duty switch;
- 15 km and same-city matching;
- jobs-per-day ranking;
- 5-minute offers;
- the pool and the daily 9:00 release;
- 9:00–17:00 push hours versus online-only after hours;
- the every-minute sweep (cron-job.org).

Spans nexus, radix and watchtower.

**Design:** [`complaint-assignment-algorithm.md`](../complaint-assignment-algorithm.md). **As built:** [`complaint.md`](../complaint.md) §5.1.

---

## 1. Why this needs a plan

Assignment depends on **people and time**: several providers in different places, who accept, reject, ignore, switch off, or close the app, over minutes, evenings and the next morning. Testing that by hand would need several phones, several people, and waiting hours for an evening or a 9:00 release.

Most of it is decision logic, though, and logic doesn't need phones. So the plan splits the work:

| Level | What | Where | Who | How long |
|---|---|---|---|---|
| **L1 Unit tests** | Each rule in isolation | Local, `yarn test` | Developers, on every change | ~2 min, automatic |
| **L2 Simulator** | Whole situations over simulated time: 41 predefined cases plus your own | Local, `yarn sim` | QA and developers | Seconds |
| **L3 Dev smoke test** | Only what needs a real app: popup, ringer, push, heartbeat, watchtower screens, cron | nexus-dev with radix on emulators or phones | QA, with one helper | ~2 hours |
| **L4 Production watch** | The first days live | Production | Ops / admin on duty | 15 min per day for 3 days |

**Rule of thumb:** if the question is *"who should get this job, and when?"*, answer it in the simulator (L2). If the question is *"does the phone ring, does the screen update?"*, answer it on dev (L3).

---

## 2. L1 — Unit and integration tests (automatic)

- **Run with:** `cd nexus && yarn test`. It uses a local `nexus_test` database; see `docs/authentication.md` for the one-time setup.
- **What it covers:**
  - 46 assignment tests in `src/tests/complaint/assignment-algorithm.test.ts`;
  - all 41 simulator cases, run again as tests (`src/tests/simulator/scenarios.test.ts`);
  - the rest of nexus.
- **Exit criterion:** all green before any merge to `pre-prod`.

---

## 3. L2 — The simulator (virtual environment)

Full guide: [`nexus/simulator/README.md`](../../simulator/README.md).

The simulator runs the **real nexus assignment code** on a throwaway local database with a **simulated clock**:
- providers and customers are virtual;
- push notifications, realtime and Telegram are recorded instead of sent.

A case is a short YAML file: the people, what happens, and what you expect. A whole day runs in under a second and prints a readable timeline.

### 3.1 Predefined cases

41 cases ship with it, one or more per rule. The full list in plain English is [`assignment-test-cases.md`](assignment-test-cases.md), generated from the files.

| Area | IDs | Covers |
|---|---|---|
| Eligibility | A-01 … A-08 | 15 km limit, city fallback, off duty, job limit, one popup at a time, skills, inactive account, no location |
| Ranking | B-01 … B-04 | Jobs per day versus total, nearest on a tie, new providers first, the design doc's worked example |
| Offers | C-01 … C-06 | 5-minute expiry, 3 misses → off duty, answering resets misses, reject → next provider, accepted jobs stay, bots |
| Duty and admin | D-01 … D-05 | Off duty withdraws offers, on duty picks up waiting jobs, accepted work kept, admin switch, admin force-assign |
| Pool | E-01 … E-05 | Matching beats one-at-a-time, backlog spread, one alert per spell, finishing a job frees a slot, bursts without alert spam |
| Daily release | F-01 … F-05 | Declined yesterday → offered at 9:00, fresh provider before decliner, no instant re-offer, 7-day cutoff, overnight backlog |
| Push hours | G-01 … G-07 | Daytime push with app closed, evening online-only, opening the app delivers, 9:00 push of overnight jobs, closing the app, dead phone, the 17:00 boundary |
| Full day | H-01 | Five provider "bots", ten complaints, morning to evening |

### 3.2 How QA uses it

1. **Open it:** https://assignment-simulator.vercel.app (team password from the nexus owner). No setup needed. Developers can also run it locally (`yarn sim:ui`, §2 of the simulator README), which can save cases straight into the repo.
2. **Press ▶ Run all cases.** All 41 must pass.
3. **Watch a few cases play out on the map** to get a feel for the rules: B-04, E-01, F-05, G-07, H-01.
4. **Add your own cases** for situations you care about. Ideas to start with:
   - two complaints at the edge of 15 km;
   - a provider with an exactly-tied ranking;
   - a provider who switches off at 16:58;
   - a busy morning with more jobs than providers.

   In the GUI: **＋ New case**, fill in the forms, then **▶ Run this case**. Online, **⬇ Download .yaml** and send the file to a developer, who adds it to `simulator/scenarios/z-team/` (IDs `Z-01`, `Z-02`, …). Locally, **💾 Save** does that directly.
5. **For every case, decide the expected result *before* running it**, from the rules in the design doc. If the simulator disagrees, decide with the product owner which one is right:
   - the rule is wrong → it's a design change;
   - the code is wrong → it's a bug. Attach the `--md` report.
6. **After adding cases:** run `yarn sim:catalog`, then commit the new YAML and the updated catalog.

**Exit criterion:** all predefined cases pass. Every QA-added case passes, or is linked to an open bug with an agreed priority.

### 3.3 Example of what the simulator already caught

While the predefined cases were being written, **A-05** showed that when a provider was only busy with another popup, nexus told admins *"no provider available"* (Telegram). A burst of complaints would have spammed the admin chat. It was fixed on 2026-12-19, and A-05 and E-05 now guard against it.

---

## 4. L3 — Dev smoke test (real apps, minimal devices)

This only checks what the simulator can't: what people **see and hear**, and that the pieces are wired together on a real deployment.

### 4.1 Prerequisites

Owner: developers. Each must be done before L3 starts.

- [ ] **nexus-dev** is deployed with the assignment changes and its database migrated. Done 2026-12-14.
- [ ] **radix dev build** with the duty card and heartbeat is installed: an OTA release on the `development` channel, or a dev APK.
- [ ] **cron-job.org dev job** is calling `https://nexus.dev.serwise.co.in/api/jobs/assignment-sweep` every minute, and its history shows `200`. Setup: [`assignment-sweep-cron.md`](../assignment-sweep-cron.md).
- [ ] **Two dev provider accounts and one dev customer account.** Both providers have the AC skill and a **current address picked from the map** in watchtower-dev, within 15 km of the customer's address.
- [ ] **Telegram dev chat** access, to see the "no provider" alerts.

### 4.2 No spare phones? Use emulators

You don't need physical phones for L3. Use **Android Studio emulators**, which are virtual phones on a laptop:
- **Provider A:** radix on emulator 1. Pick a system image **with Google Play**, otherwise push notifications don't arrive.
- **Provider B:** radix on emulator 2, or the same emulator later. Provider B can also be "simulated" by an admin flipping their duty in watchtower.
- **Customer:** serwise on emulator 3, or a real phone.
- **Admin:** watchtower-dev in a browser.

**Optional, to speed up dev testing:** shorten the timers on **nexus-dev only**. In Vercel project `nexus-dev` → Environment Variables, add the settings below, then redeploy. **Remove them afterwards.**

| Setting | Value | Effect |
|---|---|---|
| `ASSIGNMENT_OFFER_TIMEOUT_MINUTES` | `1` | Offers expire after 1 minute instead of 5 |
| `ASSIGNMENT_PUSH_HOURS_END_IST` | the current hour | "After hours" starts now, so you don't have to wait for 17:00 |

### 4.3 Checklist

Mark each row ✅ or ❌. For ❌, note the time, the account, and a screenshot of the watchtower ticket timeline (Ticket → Activity).

| # | Do | Expect |
|---|---|---|
| **Duty switch** | | |
| 1 | Provider A turns the duty card **On** in radix | Card shows On. In watchtower → Providers, A shows **On duty** within a few seconds without reload |
| 2 | Admin turns A **Off** in watchtower | A's radix card flips to Off without reopening the app |
| 3 | Open A in watchtower's provider drawer | The duty section shows on-duty since, days worked, missed offers, and the session list including the admin change |
| **Daytime offer (9:00–17:00)** | | |
| 4 | A on duty, **app closed or phone locked**. The customer raises an AC complaint | A gets the **full-screen popup and ringer** within seconds |
| 5 | A taps **Accept** on the popup | Ringer stops. The job is in A's list. The customer sees the provider in serwise. Watchtower timeline: *Provider assigned → Provider accepted* |
| 6 | New complaint. A **ignores** the popup | Within timeout + 1 minute (6 min, or 2 min with the dev setting) the **popup and ringer close by themselves**, B gets the offer, and the timeline shows *did not answer the job offer in time* |
| 7 | New complaint. A taps **Reject** | B gets the popup **within seconds**, with no 5-minute wait |
| 8 | New complaint. While A's popup is showing, A switches **Off duty** | A's popup closes. B gets the offer. Timeline: *Job offer withdrawn — provider went off duty* |
| 9 | With an accepted job, A switches Off duty | The accepted job stays in A's list |
| 10 | Let A miss **3 offers in a row** (only A on duty, ignore 3 complaints) | A gets the push "You are now off duty" and the radix card flips to Off |
| 11 | Everyone off duty. The customer raises a complaint | Telegram dev chat gets **one** "no provider" alert. Ticket timeline: *Waiting in the pool* |
| 12 | Then A switches **On duty** | A gets the popup **immediately**, without waiting for the sweep |
| **After hours (17:00–9:00, or the dev setting)** | | |
| 13 | A on duty, **radix closed**. Raise a complaint | **No popup** for A. The ticket waits |
| 14 | A **opens radix** | The popup appears within a few seconds |
| 15 | A has radix open. Raise a complaint | Popup in the app |
| 16 | A puts radix in the background, waits 1 minute, then a complaint is raised | No popup. It waits |
| **Next morning** (only if testing overnight, or with a temporary release hour on dev) | | |
| 17 | A rejects a complaint in the evening; nobody else takes it | Next day at 9:00, the timeline shows *Daily pool release*, then a new offer |
| **Customer side** | | |
| 18 | Throughout | Serwise shows "assigning" until a provider accepts. It never shows a provider who only had the popup |
| **Cron** | | |
| 19 | cron-job.org history for the dev job | A row every minute, all `200` |

**Exit criterion:** rows 1–16, 18 and 19 pass. Row 17 passes, or is accepted on simulator evidence (F-01 to F-05).

---

## 5. L4 — Production rollout and watch

**Before release** (developers):
1. Back up prod and run the 3 migrations on the prod `nexus` database:
   - `20261207120000_provider_duty_assignment`
   - `20261214120000_assignment_rounds`
   - `20261214130000_provider_last_seen`
2. Release radix (OTA `production` channel) **before** nexus, so heartbeats exist when the after-hours rule starts.
3. Release nexus and watchtower (`pre-prod` → `production`).
4. Create the cron-job.org **production** job.
5. Tell providers about the duty switch, and that after 17:00 they must keep the app open to get jobs.

**For 3 days after release** (admin on duty, about 15 minutes a day):

| Check | Where | Healthy |
|---|---|---|
| Sweep runs | cron-job.org history | `200` every minute |
| Providers use the switch | watchtower → Providers, Duty column | Most active providers On during the day |
| Jobs get accepted | watchtower → Tickets, timeline | Mostly *assigned → accepted* within minutes |
| Expiry and re-offers | Ticket timelines | Some *did not answer in time*, followed by a new offer |
| Admin alerts | Telegram | Only when truly nobody is around, not a burst for each complaint |
| Delivery funnel | watchtower → Notifications | Offers delivered / shown / accepted |

**Rollback:** in nexus, set `ASSIGNMENT_PUSH_HOURS_START_IST=0` and `ASSIGNMENT_PUSH_HOURS_END_IST=24`, then redeploy. That makes every on-duty provider reachable at any hour, if the after-hours rule causes trouble. Admins can always force-assign from watchtower.

---

## 6. Coverage map

Where each rule is tested:

| Rule | L1 (unit) | L2 (simulator) | L3 (dev checklist) |
|---|---|---|---|
| Only on-duty providers | ✅ | A-03, D-02 | 1, 11, 12 |
| Within 15 km, else same city | ✅ | A-01, A-02, A-08 | — |
| Right skill, active account | ✅ | A-06, A-07 | — |
| At most 4 open jobs | ✅ | A-04, E-04 | — |
| One unanswered offer at a time | ✅ | A-05, E-02, E-05 | — |
| Ranking: jobs/day → open → last job → distance | ✅ | B-01 … B-04, H-01 | — |
| 5-minute offer, then next provider | ✅ | C-01, C-04 | 6 |
| Reject → next provider immediately | ✅ | C-04, B-04 | 7 |
| 3 missed in a row → off duty + push | ✅ | C-02, C-03, H-01 | 10 |
| Off duty withdraws offers, keeps accepted jobs | ✅ | D-01, D-03, D-04 | 8, 9 |
| Admin force-assign | ✅ | D-05 | — |
| Pool matching, oldest first | ✅ | E-01, E-02, F-05 | — |
| One admin alert per waiting spell; none when only busy | ✅ | E-03, A-05, E-05 | 11 |
| Rounds and daily 9:00 release | ✅ | F-01 … F-05 | 17 |
| 7-day cutoff | — | F-04 | — |
| 9:00–17:00 push even with app closed | ✅ | G-01, G-04, G-07 | 4 |
| After hours only when the app is open | ✅ | G-02, G-03, G-05, G-06, G-07 | 13–16 |
| Popup, ringer and their closing | — | — | 4–8 |
| Duty card / watchtower live updates | — | — | 1–3 |
| Sweep scheduled on Vercel | ✅ (auth) | — | 19 |

---

## 7. Suggested order

1. **Day 1:** QA sets up the simulator, runs all cases, and reads the timelines. QA and the product owner review the case list together and add `Z-` cases for anything missing.
2. **Day 2:** developers finish the L3 prerequisites (radix dev build, cron-job.org dev job). QA runs the L3 checklist with emulators.
3. **Day 3:** fix what failed. Every fixed bug gets a simulator case. Re-run L1, L2 and the failed L3 rows.
4. **Release, then 3 days of L4 watch.**

---

## 8. Reporting a problem

Include:
- **What you did and what you expected**, with the rule from the design doc.
- **Evidence:**
  - simulator: `yarn sim <ID> --md`, and attach `simulator/reports/<ID>.md`;
  - dev/prod: the watchtower ticket timeline (Ticket → Activity), plus the time and the accounts used.
- **Whether you can reproduce it in the simulator.** If yes, add the case: it becomes the regression test.
