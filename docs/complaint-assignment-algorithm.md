# Complaint Assignment Algorithm

**Status:** Phase 1 built (2026-12-07); pool + daily release built (2026-12-14); Phase 2 (batches of 3) not started · **Date:** 2026-12-14 · **Module:** nexus `ComplaintService`, radix, watchtower

---

## 1. Summary

When a customer raises a complaint, nexus picks providers to offer the job to. The new approach:

1. **Duty switch + push hours.** Each provider has an **On duty / Off duty** switch in radix. Only **on-duty** providers are offered complaints.
   - **9:00–17:00 IST (push hours):** every on-duty provider is offered complaints and gets the push, **even with the app closed**.
   - **Outside those hours:** only on-duty providers who have **the app open (online)** are offered complaints. Others get the waiting complaints as soon as they open the app.
2. **Filter.** Among on-duty providers, keep only those who have the right skill, are **within 15 km** of the customer (same city if coordinates are missing), haven't already been offered this job, and aren't overloaded.
3. **Rank for equal work.** The provider with the **fewest jobs per day worked** over the last 7 days comes first, so part-timers and providers back from leave are treated fairly.
4. **Offer in batches of 3.** The job goes to 3 providers at once and the first to accept gets it. If all three reject, or nobody accepts within **5 minutes**, the next 3 get the offer.
5. **The pool.** A complaint nobody has accepted goes into the **pool**. Whenever providers are free, the whole pool is matched to them at once: each provider gets at most **one unanswered offer at a time**, older complaints come first, and as many complaints as possible get an offer.
6. **Next-day release.** A provider who declines or ignores a complaint is skipped for the rest of that **round**. Every morning at **9:00 IST**, pooled complaints someone declined start a new round, so they can go to anyone again. Providers who declined before are offered it last.

---

## 2. How assignment works today

Code: `autoAssignProvider` in `src/services/complaint.service.ts`.

- Eligible providers are those who are active, have a skill group matching the complaint, and haven't rejected this complaint.
- The one with the **fewest open jobs** is picked, and **only that one provider** gets the popup.
- A reject triggers another auto-assign, skipping everyone who rejected.
- Outside 9am–6pm IST, the popup is held until the provider opens the app. If they don't open it by 6pm the next day, a sweep job (every 5 min) reassigns the complaint.

### Problems

| # | Problem | Impact |
|---|---|---|
| 1 | **No city or location check** | A complaint in one city can go to a provider in another city |
| 2 | **No way to say "I'm not working"** | Providers on leave, busy, or asleep still get popups, which they ignore |
| 3 | Ties are never settled on purpose (no sort order in the query) | The same provider tends to win every tie |
| 4 | **Daytime popups never expire** | If the provider ignores the popup, the complaint waits forever |
| 5 | Ranking uses only **open** jobs | Fast providers always show 0 open jobs, so they keep getting more and total work isn't equal |
| 6 | Only one provider is offered at a time | Each silent provider adds delay for the customer |
| 7 | **Fixed 9am–6pm window** | Providers who want to work outside those hours can't get jobs, and complaints raised after hours wait until the provider opens the app |

---

## 3. Duty switch (On / Off)

The duty switch decides **who gets complaints**: a provider who is off duty is never offered one. Between 9:00 and 17:00 IST being on duty is enough; outside those hours the provider must also have the app open (section 3.6).

### 3.1 How it works for the provider (radix)
- A clear **On duty / Off duty** switch on the home screen, showing the current state.
- **Going on duty:** they start receiving offers, and any complaints waiting nearby are offered to them right away (see 3.3).
- **Going off duty:**
  - No new offers.
  - Any **pending offers** (popups not yet answered) are withdrawn with **no penalty**, and those complaints move on to the next provider.
  - **Jobs already accepted stay theirs.** Going off duty doesn't drop work in progress.
- Providers can switch at any time.

### 3.2 Automatic switching
| Rule | Behaviour |
|---|---|
| **Missed offers** | A provider who **ignores 3 offers in a row** (lets the popup expire without answering) is switched **off** automatically and gets a push: *"You were set off duty because you missed 3 jobs. Switch on when you're available."* Tapping Reject doesn't count toward this; only ignoring the popup does. |

There is **no automatic switch-off at a fixed time**. The provider decides when they're working. The missed-offers rule is the safety net: a provider who forgets to switch off and falls asleep is switched off after 3 missed popups, so complaints don't keep going to them.

### 3.3 Complaints waiting for a provider
If a complaint finds no eligible provider (everyone off duty, out of range, or overloaded), it is marked **waiting**:
- An admin gets a Telegram alert.
- **When a provider goes on duty**, or finishes a job and drops back under the open-job limit, nexus matches the whole pool of waiting complaints to the free providers (section 7.3).
- Complaints that everyone nearby declined get a fresh round at the next morning's release (section 7.2).

### 3.4 Admin (watchtower)
- The provider list shows each provider's duty status and when it last changed.
- An admin can switch a provider on or off, for example on a phone call. This is recorded in the duty history with the admin as the actor.
- **Force-assign ignores duty status.** An admin can still give a job directly to any provider.

### 3.6 Push hours and "online" (added 2026-12-14)
The duty switch says a provider is working. The time of day decides how far nexus goes to reach them:

| Time (IST) | Who is offered complaints | How they hear about it |
|---|---|---|
| **9:00–17:00** (push hours) | Every on-duty provider | Push notification with the full-screen popup, even with the app closed, plus the in-app popup if it's open |
| **17:00–9:00** | Only on-duty providers who are **online** (radix open) | In-app popup (and the push) |

- **Online** means radix is in the foreground. While the app is open, radix sends a heartbeat to nexus every minute (`POST /me/heartbeat`). When it goes to the background, it sends one "offline" heartbeat. nexus counts a provider as online if it heard from them in the last **150 seconds**, so one missed beat on a bad connection doesn't knock them offline.
- **After hours, opening the app is the trigger.** When an on-duty provider comes online outside push hours, nexus immediately matches the waiting pool to them (section 7.3), and they get the popup in the app.
- **At 9:00** the sweep's next run (within a minute) includes every on-duty provider again, so complaints that waited overnight go out by push.
- Offers still expire after 5 minutes. After hours, an online provider who ignores 3 offers in a row is still switched off duty (section 3.2).
- The hours are settings (`ASSIGNMENT_PUSH_HOURS_START_IST` / `_END_IST`). A start later than the end wraps past midnight.

This replaces the earlier rule from 2026-12-07 that on-duty providers were offered jobs at any hour, app open or not.

### 3.5 Duty history
Every switch is recorded as a **duty session** (start time, end time, and who switched it: provider, admin, or automatic). This gives the **days worked** figure used for ranking (section 5) and lets watchtower show attendance.

---

## 4. Step 1: Eligibility

A provider can be offered the complaint only if **all** of these are true:

| Rule | Detail |
|---|---|
| Active provider | `role = PROVIDER`, `isActive`, not deleted |
| **On duty** | The duty switch is **On** |
| **Reachable** | Inside push hours (9:00–17:00 IST): always. Outside them: the app is open (heartbeat in the last 150 s), see section 3.6 |
| Right skill | `providerProfile.skillGroups` contains the complaint's `groupId` |
| In range | Distance from the provider's `currentAddress` to the complaint address is **≤ 15 km**, using the latitude and longitude already stored on `Address` |
| City fallback | If either address has no coordinates, the provider must be in the **same city** (case-insensitive match on `city`) |
| Not already offered | Not offered this complaint in its **current round**, whether they rejected, ignored, or had the offer withdrawn. In a later round they are eligible again, but ranked last (section 7) |
| Not overloaded | Fewer than **4 open jobs** (any stage except `COMPLETED` or `REJECTED`) |

If nobody qualifies, the complaint is marked **waiting** (section 3.3). It is **never** sent to a provider who is off duty, out of range, or without the right skill.

---

## 5. Step 2: Ranking for equal work

Eligible providers are sorted by these keys in order. Each key only matters when everything above it is tied.

| # | Sort by | Why |
|---|---|---|
| 0 | **Hasn't declined this complaint before** (only matters from round 2) | Someone who said no yesterday is the last resort, not the first pick |
| 1 | **Fewest jobs per day worked** in the last 7 days | Equal work, taking leave and part-time days into account |
| 2 | **Fewest open jobs right now** | Between equals, prefer whoever is free to go now |
| 3 | **Longest time since their last job** | Fair rotation when still tied |
| 4 | **Nearest to the customer** | Final tie-break |

### 5.1 Jobs per day worked

```
jobs per day = jobs accepted in last 7 days ÷ days worked in last 7 days
```

- **Jobs accepted:** complaints with `providerAcceptedAt` in the last 7 days, including admin force-assignments. Rejected or ignored offers don't count.
- **Days worked:** the number of separate days (IST) in the last 7 with any on-duty time, from the duty history. The minimum is 1, to avoid dividing by zero.

**Why per day and not a plain count?** A plain 7-day count is unfair to anyone who took days off. A provider back from 4 days of leave would have a low count and get flooded. Dividing by days worked compares everyone's actual pace.

| Provider | Jobs (7 days) | Days worked | **Jobs per day** |
|---|---|---|---|
| X | 6 | 3 | **2.0** |
| Y | 10 | 7 | **1.4** |

Y has done more jobs in total, but **X works at a faster pace per day**, so **Y gets the next job**.

**New providers** start at 0 jobs per day, so they rank first. The 4-open-jobs limit stops them being flooded, and their rate evens out within a few days.

### 5.2 Example

Five on-duty providers near the customer:

| Provider | Jobs (7d) | Days worked | Jobs per day | Open now | Last job | Distance |
|---|---|---|---|---|---|---|
| A | 8 | 4 | 2.0 | 1 | 2 days ago | 3 km |
| B | 6 | 3 | 2.0 | 0 | 5 hrs ago | 8 km |
| C | 12 | 5 | 2.4 | 0 | 1 day ago | 2 km |
| D | 3 | 2 | 1.5 | 2 | 3 hrs ago | 12 km |
| E | 14 | 6 | 2.33 | 3 | 6 hrs ago | 5 km |

- **D** is first, with the lowest rate (1.5).
- **A and B** are tied on 2.0. **B** goes ahead because B has 0 open jobs.
- **E** (2.33) comes before **C** (2.4).

**Ranking: D → B → A → E → C**

- **Batch 1:** D, B, A
- **Batch 2,** if nobody in batch 1 accepts: E, C

---

## 6. Step 3: Batched offers

```
Batch 1 = top 3 from the ranking → all 3 get the popup at the same time
   ├─ someone accepts  → job is theirs; the other 2 popups close ("Job taken")
   ├─ all 3 reject     → start batch 2 immediately
   └─ 5 minutes pass   → remaining offers expire, start batch 2
Batch 2 = re-rank, take the next 3 (everyone already offered is excluded)
...
Nobody left → complaint is "waiting" (section 3.3) + Telegram alert to admin
```

### Rules
1. **The ranking is recalculated for each batch,** because workloads and duty status can change in 5 minutes.
2. **One reject ends only that provider's offer.** The other two can still accept. The next batch starts only when all three have answered or the 5 minutes are up.
3. **First accept wins.** The accept must be atomic: it succeeds only if the complaint is still unassigned. If two providers tap Accept in the same second, exactly one gets the job and the other sees "Job already taken".
4. **The losing popups are cancelled.** As soon as someone accepts, the other offers are marked cancelled and those providers get a "job taken" push that closes the popup and stops the ringer.
5. **A provider is never offered the same complaint twice in one round.** After the next day's release they can be, but only after everyone else (section 7.2).
6. **Going off duty withdraws that provider's pending offers** with no penalty. If that leaves the batch with no pending offers, the next batch starts.
7. **One unanswered offer per provider at a time.** A provider who already has an unanswered popup is skipped for that batch and can be offered the complaint in a later batch. This way providers never get several popups at once, and a backlog spreads across everyone on duty.

---

## 7. The pool and next-day allocation

### 7.1 What goes into the pool
The **pool** is every complaint that is still unassigned and not yet accepted (stage `ENTRANCE`, no provider holding an offer), raised in the last 7 days. A complaint lands there when:
- nobody suitable is on duty (common at night),
- every eligible provider already holds another unanswered offer, or
- every nearby provider has **declined or ignored** it today.

Each pooled complaint is in a **waiting** state with a reason:

| Reason | Meaning | Admin alert |
|---|---|---|
| `no-provider` | Nobody eligible at all: off duty, out of range, at the job limit, or already declined this round | Telegram, once per waiting spell |
| `providers-busy` | Eligible providers exist, but each is holding another offer | None, because it clears as soon as they answer |

Complaints older than 7 days leave the pool and are left for an admin.

### 7.2 Rounds: "no" means "not today", not "never"
Before this change, a provider who declined a complaint was never offered it again. A complaint every nearby provider declined sat unassigned until the 7-day cutoff.

Now each complaint has an **assignment round**, starting at 1:
- A provider who **rejects, ignores, or has the offer withdrawn** is skipped for the **rest of the current round**.
- At the **daily release** (default **9:00 IST**, the start of push hours), every pooled complaint that someone declined in its current round **starts the next round**. Everyone is eligible again.
- In the new round, providers who declined it earlier are **ranked last** (section 5, key 0). A provider who never saw it gets the first chance. The decliner is the fallback, not the first pick.
- A round that started less than **60 minutes** before the release is left until the next day, so a complaint declined at 8:55 isn't offered straight back at 9:00.
- A complaint is released **at most once a day**. Starting a new round clears its waiting state, so if it still finds nobody, admins get one fresh alert that day.

This only changes who can be offered an old complaint. New complaints still go out immediately to whoever is on duty and reachable (section 3.6).

### 7.3 Allocating the pool efficiently
The pool is dispatched whenever:
- a provider **goes on duty**,
- the sweep runs (every minute), which also follows expired offers and the daily release, or
- a provider **finishes a job** and drops under the open-job limit (picked up by the next sweep).

Before this change, the pool was offered **oldest first, one complaint at a time**, each to its best provider. That wastes providers. For example:

| | Provider P1 (5 km) | Provider P2 (10 km) |
|---|---|---|
| Complaint A (older) | in range, best | in range |
| Complaint B (newer) | in range | **out of range** |

Oldest-first gives A to P1 because P1 is nearer, which leaves **B with nobody**. Giving A to P2 and B to P1 serves both.

So the pool is now allocated **as a matching**, all at once:
1. **Snapshot.** Load every on-duty provider who can take an offer now: under the job limit, with no unanswered offer. Load their workload numbers once.
2. **Rank.** For each pooled complaint, rank its eligible providers with the normal rules (sections 4 and 5).
3. **Match, oldest complaint first:**
   - Give the complaint its **best-ranked free provider**.
   - If all its candidates are taken, try to **move an older complaint to that complaint's next candidate**, freeing a provider for this one. This is an augmenting path, the standard bipartite-matching step.
   - If that isn't possible either, the complaint stays in the pool as `providers-busy` (or `no-provider` if it had no candidates).
4. **Offer.** Send each matched complaint to its provider. Each provider gets at most one offer.

What this guarantees:
- **Most complaints served.** The number of complaints that get an offer is the maximum possible with the providers available.
- **Older first.** An older complaint is never left out so that a newer one can be served.
- **Best provider where possible.** An older complaint only moves off its best-ranked provider when that's the only way to serve another complaint as well.
- **Fair spread.** Each provider gets one offer at a time. When they accept, their jobs per day rise, so the next round of matching favours others.

### 7.4 Example: the morning after
Overnight, 5 complaints come in and 2 are declined at 10pm by the only provider online. At 9:00:
1. The sweep runs the daily release. The 2 declined complaints start round 2.
2. Push hours start at 9:00, so every on-duty provider counts again, app open or not. The whole pool is matched to them in one pass, by push: one complaint per provider, oldest first, and providers who can only reach some of the complaints get those ones.
3. Whatever is left (more complaints than free providers) is matched again each time a provider answers an offer or another one switches on duty.
4. Each offer still expires after 5 minutes, which puts the complaint back into the pool for the next matching.
5. The 10pm decliner, if on duty, is only offered their 2 complaints if nobody else in range is free.

This replaces the old behaviour: hold the popup outside 9am–6pm until the provider opens the app, with a deadline of 6pm the next day.

---

## 8. Admin force-assign

This doesn't change. An admin can force-assign from watchtower to any provider, on or off duty. It skips offers entirely and cancels any open offers for that complaint.

---

## 9. Settings

All of these go in Remote Config so they can change without a release.

| Setting | Value |
|---|---|
| Batch size | 3 |
| Wait before next batch | 5 min |
| Max distance | 15 km |
| Max open jobs per provider | 4 |
| Workload window | 7 days |
| Missed offers in a row before auto off-duty | 3 |
| Unanswered offers per provider at a time | 1 |
| Daily pool release (IST hour) | 9 (`ASSIGNMENT_POOL_RELEASE_HOUR_IST`), the start of push hours |
| Push hours (IST) | 9–17 (`ASSIGNMENT_PUSH_HOURS_START_IST`, `ASSIGNMENT_PUSH_HOURS_END_IST`) |
| Online window | 150 s (`ASSIGNMENT_ONLINE_WINDOW_SECONDS`); radix beats every 60 s |
| Min. age of a round before it can be released | 60 min (`ASSIGNMENT_POOL_MIN_ROUND_MINUTES`) |
| Max age in the pool | 7 days (`ASSIGNMENT_WAITING_MAX_AGE_DAYS`) |

Push hours don't stop complaints going out at night. They only decide whether a provider must have the app open to be offered one. The daily release only decides when declined complaints can go back to the providers who declined them.

---

## 10. Implementation plan

### Phase 1: Duty switch, location filter, new ranking
**nexus**
- `ProviderProfile.isOnDuty` (Boolean) and `dutyChangedAt`.
- New `ProviderDutySession` model: `id`, `providerId`, `startedAt`, `endedAt`, `startedBy` / `endedBy` (`PROVIDER` / `ADMIN` / `AUTO`), `isDeleted`, timestamps, and an index on `providerId`.
- `PATCH /me/duty` for the provider and an admin endpoint to switch a provider on or off. Going off duty withdraws pending offers. Going on duty dispatches waiting complaints in range.
- The migration sets **all currently active providers to on duty**, so assignment keeps working on release day.
- Add a distance calculation from latitude and longitude, plus the 15 km filter with the city fallback.
- Add the on-duty filter, the open-job limit, and the 4-key ranking (jobs per day worked, open jobs, last job, distance).
- Still offer to **one provider at a time**, but with a **5-minute expiry** (handled by the sweep, which now runs every 1 minute) and auto off-duty after 3 missed offers in a row.
- Waiting complaints are offered when a provider goes on duty or finishes a job (section 7).
- **Remove the 9am–6pm business hours**: `isWithinBusinessHours`, `nextAssignmentDeadline`, the `assignmentPending` / `assignmentDeadline` deferral, and `claimPendingAssignments`. Offers and force-assign notifications go out at any hour to on-duty providers.
- Pre-check: count how many providers have `currentAddress` with coordinates, and fill in the missing ones.

**radix**
- On duty / Off duty switch on the home screen, plus handling for the "set off duty" push.

**watchtower**
- Duty status column and switch on the provider list, plus a duty history (attendance) view.

**Phase 1 as built (2026-12-07).** Details in `docs/complaint.md` §5.1. Decisions made while building it:
- If the **customer's address has no coordinates and no city**, location isn't checked, so the complaint isn't stranded.
- Waiting complaints older than **7 days** are left for an admin instead of being auto-offered (`ASSIGNMENT_WAITING_MAX_AGE_DAYS`).
- **On Vercel the sweep needs a scheduler** calling `GET|POST /jobs/assignment-sweep` every minute with `Authorization: Bearer <CRON_SECRET>`. Without one, offers never expire in production. Going on duty still offers waiting complaints.
- The old `GET /complaint/assignment/pending` endpoint stays for installed radix builds and only drains rows deferred before the change.

**Pool + daily release as built (2026-12-14).** Migration `20261214120000_assignment_rounds` (run after `20261207120000`): `Complaint.assignmentRound`, `Complaint.assignmentRoundStartedAt`, `ComplaintRejection.round`, log event `ASSIGNMENT_ROUND_STARTED`. Code: `matchPool`, `rankForComplaint` and `loadProviderSnapshot` in `assignment-ranking.service.ts`; `startNewAssignmentRounds` and `dispatchUnassignedComplaints` in `complaint.service.ts`; the release step runs in the sweep, so **it also needs the scheduler** on Vercel. Watchtower shows the new log event in the ticket timeline.

### Phase 2: Batched offers
**nexus**
- New `ComplaintOffer` model: `id`, `complaintId`, `providerId`, `batch`, `status` (`PENDING` / `ACCEPTED` / `REJECTED` / `EXPIRED` / `CANCELLED` / `WITHDRAWN`), `expiresAt`, `respondedAt`, `isDeleted`, timestamps, and indexes on `complaintId` and `providerId`. A complaint can have several open offers, which a single `providerId` column can't represent.
- `dispatchNextBatch(complaintId)`: rank, take the next 3, create the offers, send the pushes and realtime events.
- Accept: an atomic `updateMany({ where: { id, providerId: null } })`, then cancel the other offers and send the "job taken" events.
- Reject or withdraw: update the offer. If no offers are still `PENDING`, dispatch the next batch.

**radix**
- Handle the `complaint_offer_cancelled` push or realtime event: close the in-app popup and the native floating popup, and stop the ringer.
- Show "Job already taken" when an accept loses the race.

**watchtower**
- Offer history on each complaint: who was offered it, in which batch, and how they responded.

**radix (Phase 2)**
- Remove the call to the claim-pending-assignments endpoint on app open, since that endpoint goes away.

### Phase 3: Tuning
- Watch time-to-accept, missed-offer rates, and work distribution, and adjust the settings in Remote Config.
- Update `docs/complaint.md` (Change Log and Known Gaps) as each phase ships.
