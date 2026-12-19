# Complaint assignment — test cases

> **Generated** from `nexus/simulator/scenarios/*.yaml` by `yarn sim:catalog` — do not edit by hand.
> Each case runs automatically: `yarn sim <ID>` shows its timeline, `yarn sim` runs them all.
> How the cases fit into testing overall: `docs/testing/assignment-test-plan.md`.

41 cases. Times are IST. Distances are from the customer unless stated.

| ID | Case | Tags |
|---|---|---|
| A-01 | [Only providers within 15 km are offered the job](#a-01--only-providers-within-15-km-are-offered-the-job) | eligibility, distance |
| A-02 | [Without map pins, only providers in the same city are offered](#a-02--without-map-pins-only-providers-in-the-same-city-are-offered) | eligibility, distance, city |
| A-03 | [An off-duty provider is never offered a job](#a-03--an-off-duty-provider-is-never-offered-a-job) | eligibility, duty, waiting |
| A-04 | [A provider with 4 open jobs is skipped](#a-04--a-provider-with-4-open-jobs-is-skipped) | eligibility, workload |
| A-05 | [A provider holds only one unanswered offer at a time](#a-05--a-provider-holds-only-one-unanswered-offer-at-a-time) | eligibility, pool |
| A-06 | [Only providers with the right skill are offered](#a-06--only-providers-with-the-right-skill-are-offered) | eligibility, skills |
| A-07 | [A deactivated provider is never offered, even if on duty](#a-07--a-deactivated-provider-is-never-offered-even-if-on-duty) | eligibility |
| A-08 | [A complaint with no location at all is still offered](#a-08--a-complaint-with-no-location-at-all-is-still-offered) | eligibility, distance |
| B-01 | [Fewest jobs per day worked wins, not fewest jobs in total](#b-01--fewest-jobs-per-day-worked-wins-not-fewest-jobs-in-total) | ranking, fairness |
| B-02 | [With equal workload, the nearest provider wins](#b-02--with-equal-workload-the-nearest-provider-wins) | ranking, distance |
| B-03 | [A brand-new provider is offered before a busy veteran](#b-03--a-brand-new-provider-is-offered-before-a-busy-veteran) | ranking, fairness |
| B-04 | [The design doc's ranking example (D → B → A → E → C)](#b-04--the-design-docs-ranking-example-d--b--a--e--c) | ranking, reject |
| C-01 | [An unanswered offer moves to the next provider after 5 minutes](#c-01--an-unanswered-offer-moves-to-the-next-provider-after-5-minutes) | offers, expiry, sweep |
| C-02 | [Three ignored offers in a row switch a provider off duty](#c-02--three-ignored-offers-in-a-row-switch-a-provider-off-duty) | offers, expiry, duty, missed-offers |
| C-03 | [Answering an offer resets the missed-offer count](#c-03--answering-an-offer-resets-the-missed-offer-count) | offers, missed-offers |
| C-04 | [A rejected job goes straight to the next provider, never back the same day](#c-04--a-rejected-job-goes-straight-to-the-next-provider-never-back-the-same-day) | offers, reject, expiry, rounds |
| C-05 | [An accepted job is never taken away by the sweep](#c-05--an-accepted-job-is-never-taken-away-by-the-sweep) | offers, expiry |
| C-06 | [Provider bots — accept after 2 minutes](#c-06--provider-bots--accept-after-2-minutes) | offers, bots |
| D-01 | [Going off duty hands an unanswered offer to someone else, no penalty](#d-01--going-off-duty-hands-an-unanswered-offer-to-someone-else-no-penalty) | duty, offers |
| D-02 | [Switching ON duty immediately offers a waiting job](#d-02--switching-on-duty-immediately-offers-a-waiting-job) | duty, pool, waiting |
| D-03 | [Going off duty keeps jobs already accepted](#d-03--going-off-duty-keeps-jobs-already-accepted) | duty |
| D-04 | [Admin switches a provider off duty from watchtower](#d-04--admin-switches-a-provider-off-duty-from-watchtower) | duty, admin |
| D-05 | [Admin force-assign ignores duty and skips the popup](#d-05--admin-force-assign-ignores-duty-and-skips-the-popup) | admin, duty |
| E-01 | [The pool is matched so both complaints get a provider](#e-01--the-pool-is-matched-so-both-complaints-get-a-provider) | pool, matching |
| E-02 | [A backlog is handed out one job at a time, oldest first](#e-02--a-backlog-is-handed-out-one-job-at-a-time-oldest-first) | pool, duty, backlog |
| E-03 | [Admins are alerted once per waiting spell, not every minute](#e-03--admins-are-alerted-once-per-waiting-spell-not-every-minute) | pool, waiting, alerts |
| E-04 | [Finishing a job frees a slot and the waiting job goes out](#e-04--finishing-a-job-frees-a-slot-and-the-waiting-job-goes-out) | pool, workload |
| E-05 | [A burst of jobs larger than the team spreads out without alert spam](#e-05--a-burst-of-jobs-larger-than-the-team-spreads-out-without-alert-spam) | pool, burst, bots, alerts |
| F-01 | [A job declined yesterday is offered again at the 9:00 release](#f-01--a-job-declined-yesterday-is-offered-again-at-the-900-release) | release, rounds, pool |
| F-02 | [In the new round, someone who never declined goes before the decliner](#f-02--in-the-new-round-someone-who-never-declined-goes-before-the-decliner) | release, rounds, ranking |
| F-03 | [A job declined just before 9:00 is not re-offered at 9:00, but the next day](#f-03--a-job-declined-just-before-900-is-not-re-offered-at-900-but-the-next-day) | release, rounds |
| F-04 | [A complaint older than 7 days is left for an admin](#f-04--a-complaint-older-than-7-days-is-left-for-an-admin) | pool, release |
| F-05 | [Overnight backlog with yesterday's decliners, released to the morning crew](#f-05--overnight-backlog-with-yesterdays-decliners-released-to-the-morning-crew) | release, pool, push-hours, matching |
| G-01 | [9:00–17:00 — an on-duty provider gets the job even with the app closed](#g-01--9001700--an-on-duty-provider-gets-the-job-even-with-the-app-closed) | push-hours |
| G-02 | [After 17:00 — only providers with the app open are offered](#g-02--after-1700--only-providers-with-the-app-open-are-offered) | push-hours, online |
| G-03 | [After 17:00 — opening the app delivers the waiting job straight away](#g-03--after-1700--opening-the-app-delivers-the-waiting-job-straight-away) | push-hours, online, pool |
| G-04 | [A job raised at night goes out by push at 9:00](#g-04--a-job-raised-at-night-goes-out-by-push-at-900) | push-hours, pool |
| G-05 | [After 17:00 — closing the app takes the provider offline at once](#g-05--after-1700--closing-the-app-takes-the-provider-offline-at-once) | push-hours, online |
| G-06 | [After 17:00 — a phone that dies counts as offline within 150 seconds](#g-06--after-1700--a-phone-that-dies-counts-as-offline-within-150-seconds) | push-hours, online |
| G-07 | [The 17:00 boundary — 16:59 goes by push, 17:00 needs the app open](#g-07--the-1700-boundary--1659-goes-by-push-1700-needs-the-app-open) | push-hours, boundary |
| H-01 | [A full working day with five providers and ten complaints](#h-01--a-full-working-day-with-five-providers-and-ten-complaints) | full-day, bots, pool, push-hours, missed-offers |

---

## A-01 — Only providers within 15 km are offered the job

A customer raises an AC complaint. One provider lives 40 km away, one 10 km
away. Only the one within the 15 km limit may be offered the job.

File: `simulator/scenarios/a-eligibility/a01-nearest-in-range.yaml` · starts 2026-12-15 11:00

**Providers**

- **far** — 40 km north, air_conditioner, on duty
- **near** — 10 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to near; never offered to far; popup pushed to near

---

## A-02 — Without map pins, only providers in the same city are offered

The customer's address has a city but no map pin (typed by hand, not picked
from the map). Distance can't be measured, so nexus falls back to matching
the city name (case and spaces don't matter). The Surat provider must never
get it.

File: `simulator/scenarios/a-eligibility/a02-city-fallback.yaml` · starts 2026-12-15 11:00

**Providers**

- **surat** — Surat, no map pin, air_conditioner, on duty
- **local** —  ahmedabad , no map pin, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, Ahmedabad, no map pin

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to local; never offered to surat

---

## A-03 — An off-duty provider is never offered a job

The only nearby provider has switched OFF duty. The complaint must not go
to them — it waits in the pool and admins get one Telegram alert.

File: `simulator/scenarios/a-eligibility/a03-off-duty-never-offered.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, **off duty**

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: waiting (no-provider); never offered to ravi · 1 admin "no provider" alert(s)

---

## A-04 — A provider with 4 open jobs is skipped

The nearest provider already has 4 accepted, unfinished jobs (the limit).
The job goes to the next provider even though they are further away.

File: `simulator/scenarios/a-eligibility/a04-open-job-cap.yaml` · starts 2026-12-15 11:00

**Providers**

- **busy** — 2 km north, air_conditioner, on duty, 4 open jobs
- **free** — 10 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to free; never offered to busy

---

## A-05 — A provider holds only one unanswered offer at a time

Two complaints arrive together and there is one provider. They get the
first popup only; the second complaint waits ("providers busy", no admin
alert). Once they accept the first, the next sweep offers them the second.

File: `simulator/scenarios/a-eligibility/a05-one-offer-at-a-time.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre
- **c2** — air conditioner, at the centre

**Steps**

1. Customer raises c1, c2
2. **Expect:** c1: offered to ravi · c2: waiting (providers-busy) · 0 admin "no provider" alert(s)
3. ravi accepts
4. Wait 1m
5. **Expect:** c1: assigned to ravi · c2: offered to ravi

---

## A-06 — Only providers with the right skill are offered

The nearest provider only services fridges. An AC complaint must go to the
AC provider further away.

File: `simulator/scenarios/a-eligibility/a06-skill-mismatch.yaml` · starts 2026-12-15 11:00

**Providers**

- **fridge_guy** — 1 km north, fridge, on duty
- **ac_guy** — 12 km north, air_conditioner/fridge, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to ac_guy; never offered to fridge_guy

---

## A-07 — A deactivated provider is never offered, even if on duty

An admin deactivated this provider's account but their duty switch is still
on. They must not get jobs.

File: `simulator/scenarios/a-eligibility/a07-inactive-provider.yaml` · starts 2026-12-15 11:00

**Providers**

- **blocked** — 2 km north, air_conditioner, on duty, **inactive**

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: waiting (no-provider); never offered to blocked

---

## A-08 — A complaint with no location at all is still offered

Old or incomplete address: no map pin and no city. nexus can't check
distance, so it doesn't strand the complaint — any on-duty provider with the
skill can be offered it.

File: `simulator/scenarios/a-eligibility/a08-complaint-without-location.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 30 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, no address

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to ravi

---

## B-01 — Fewest jobs per day worked wins, not fewest jobs in total

Xavier did 2 jobs in the 1 day he worked (2.0 jobs/day). Yash did 3 jobs
over 3 days (1.0 jobs/day). Yash has done more jobs in total but works at a
slower pace, so Yash gets the next job — even though Xavier is nearer.

File: `simulator/scenarios/b-ranking/b01-jobs-per-day.yaml` · starts 2026-12-15 11:00

**Providers**

- **xavier** — 5 km north, air_conditioner, on duty, 2 jobs in 1 day(s)
- **yash** — 10 km north, air_conditioner, on duty, 3 jobs in 3 day(s)

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to yash

---

## B-02 — With equal workload, the nearest provider wins

Both providers have no jobs yet and no open jobs, so the last tie-break —
distance to the customer — decides.

File: `simulator/scenarios/b-ranking/b02-tie-nearest.yaml` · starts 2026-12-15 11:00

**Providers**

- **further** — 10 km north, air_conditioner, on duty
- **nearer** — 4 km south, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to nearer

---

## B-03 — A brand-new provider is offered before a busy veteran

A new provider has 0 jobs per day, so they rank first. The 4-open-jobs limit
is what stops them being flooded (see A-04).

File: `simulator/scenarios/b-ranking/b03-new-provider-first.yaml` · starts 2026-12-15 11:00

**Providers**

- **veteran** — 2 km north, air_conditioner, on duty, 10 jobs in 5 day(s)
- **newbie** — 12 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to newbie

---

## B-04 — The design doc's ranking example (D → B → A → E → C)

The five providers from docs/complaint-assignment-algorithm.md §5.2. Every
provider rejects, so the complaint walks down the whole ranking and the
order it was offered in is exactly the ranking:
- D first (1.5 jobs/day)
- A and B tie on 2.0 — B goes ahead with 0 open jobs vs A's 1
- E (2.33) before C (2.4)
After the last one rejects, nobody is left and it waits.

File: `simulator/scenarios/b-ranking/b04-worked-example.yaml` · starts 2026-12-15 11:00

**Providers**

- **a** — 3 km north, air_conditioner, on duty, 8 jobs in 4 day(s), 1 open jobs, auto-reject
- **b** — 8 km north, air_conditioner, on duty, 6 jobs in 3 day(s), auto-reject
- **c** — 2 km north, air_conditioner, on duty, 12 jobs in 5 day(s), auto-reject
- **d** — 12 km north, air_conditioner, on duty, 3 jobs in 2 day(s), 2 open jobs, auto-reject
- **e** — 5 km north, air_conditioner, on duty, 14 jobs in 6 day(s), 3 open jobs, auto-reject

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to d
3. Wait 10m
4. **Expect:** c1: waiting (no-provider); offered in order d → b → a → e → c

---

## C-01 — An unanswered offer moves to the next provider after 5 minutes

Ravi gets the popup and doesn't answer. The offer lasts 5 minutes; the
every-minute sweep takes it back at the first run after that (minute 6) and
offers it to Amit. Ravi's missed-offer count goes to 1 but he stays on duty.

File: `simulator/scenarios/c-offers/c01-offer-expires.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 5 km north, air_conditioner, on duty
- **amit** — 10 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to ravi
3. Wait 5m
4. _11:05 — the 5 minutes are up, but the sweep only acts on the next run_
5. **Expect:** c1: offered to ravi
6. Wait 1m
7. **Expect:** c1: offered to amit; offered in order ravi → amit · ravi: on duty; 1 missed in a row

---

## C-02 — Three ignored offers in a row switch a provider off duty

Sleepy forgot to switch off and ignores every popup. Each ignored offer
counts as a miss; after the 3rd in a row nexus switches him off duty and
pushes "You are now off duty". Each complaint he ignored waits (he can't be
offered the same complaint again today).

File: `simulator/scenarios/c-offers/c02-three-misses-off-duty.yaml` · starts 2026-12-15 11:00

**Providers**

- **sleepy** — 3 km north, air_conditioner, on duty, auto-ignore

**Complaints**

- **c1** — air conditioner, at the centre
- **c2** — air conditioner, at the centre
- **c3** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. Wait 6m
3. **Expect:** sleepy: on duty; 1 missed in a row
4. Customer raises c2
5. Wait 6m
6. **Expect:** sleepy: 2 missed in a row
7. Customer raises c3
8. Wait 6m
9. **Expect:** sleepy: off duty; 3 missed in a row · c3: waiting (no-provider) · 3 complaint(s) waiting

---

## C-03 — Answering an offer resets the missed-offer count

Ravi had missed 2 offers in a row. He accepts the next one, so the count
goes back to 0 — a later miss starts a fresh run of 3.

File: `simulator/scenarios/c-offers/c03-answer-resets-misses.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, 2 missed in a row

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. ravi accepts
3. **Expect:** c1: assigned to ravi · ravi: on duty; 0 missed in a row

---

## C-04 — A rejected job goes straight to the next provider, never back the same day

Ravi taps Reject, so Amit is offered the job immediately (no 5-minute wait).
Amit then ignores it. When Amit's offer expires, the job is NOT offered
back to Ravi — a "no" lasts for the rest of the round (until the next
morning's release, see F cases). It waits, and admins are alerted.

File: `simulator/scenarios/c-offers/c04-reject-moves-on.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty
- **amit** — 9 km north, air_conditioner, on duty, auto-ignore

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. ravi rejects
3. **Expect:** c1: offered to amit
4. Wait 6m
5. **Expect:** c1: waiting (no-provider); offered in order ravi → amit · ravi: 0 missed in a row · amit: 1 missed in a row · 1 admin "no provider" alert(s)

---

## C-05 — An accepted job is never taken away by the sweep

Once Ravi accepts, the 5-minute offer timer no longer applies — hours later
the job is still his.

File: `simulator/scenarios/c-offers/c05-accepted-never-expires.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty
- **amit** — 9 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. ravi accepts
3. Wait 3h
4. **Expect:** c1: assigned to ravi; offered in order ravi · amit: 0 offers received

---

## C-06 — Provider bots — accept after 2 minutes

Shows the autoRespond "bot" feature: Ravi answers every offer by himself,
2 minutes after it arrives, without explicit accept steps.

File: `simulator/scenarios/c-offers/c06-bot-accepts.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, auto-accept

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. Wait 1m
3. **Expect:** c1: offered to ravi
4. Wait 1m
5. **Expect:** c1: assigned to ravi · ravi: 1 accepted

---

## D-01 — Going off duty hands an unanswered offer to someone else, no penalty

Ravi has a popup showing and switches OFF duty instead of answering. The
offer is withdrawn and given to Amit right away. It doesn't count as a miss
for Ravi.

File: `simulator/scenarios/d-duty/d01-off-duty-withdraws-offer.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty
- **amit** — 9 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to ravi
3. ravi switches OFF duty
4. **Expect:** c1: offered to amit; offered in order ravi → amit · ravi: off duty; 0 missed in a row; pending offer: none

---

## D-02 — Switching ON duty immediately offers a waiting job

Nobody is on duty when the complaint comes in, so it waits. The moment Ravi
switches ON duty he gets the popup — no need to wait for the sweep.

File: `simulator/scenarios/d-duty/d02-on-duty-picks-waiting.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, **off duty**

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: waiting (no-provider)
3. Wait 20m
4. ravi switches ON duty
5. **Expect:** c1: offered to ravi; popup pushed to ravi

---

## D-03 — Going off duty keeps jobs already accepted

Ravi accepted a job, then switches off duty for the day. Work in progress
stays his; only unanswered offers are withdrawn.

File: `simulator/scenarios/d-duty/d03-off-duty-keeps-accepted.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty
- **amit** — 9 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. ravi accepts
3. ravi switches OFF duty
4. Wait 10m
5. **Expect:** c1: assigned to ravi · amit: 0 offers received

---

## D-04 — Admin switches a provider off duty from watchtower

Ravi called in sick; an admin flips his switch off in watchtower while he
has a popup open. Same effect as Ravi doing it himself: the offer moves to
Amit with no penalty.

File: `simulator/scenarios/d-duty/d04-admin-switches-off.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty
- **amit** — 9 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. Admin switches ravi off duty
3. **Expect:** c1: offered to amit · ravi: off duty; 0 missed in a row

---

## D-05 — Admin force-assign ignores duty and skips the popup

Nobody is on duty, so the complaint waits. An admin assigns it directly to
Ravi (off duty) from watchtower. It's accepted on his behalf — no popup, no
5-minute timer — and stays his.

File: `simulator/scenarios/d-duty/d05-admin-force-assign.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, **off duty**

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: waiting (no-provider)
3. Admin force-assigns c1 to ravi
4. Wait 30m
5. **Expect:** c1: assigned to ravi; offered in order (none) · ravi: off duty

---

## E-01 — The pool is matched so both complaints get a provider

Two waiting complaints, two free providers:
- A (older, at the centre) — both P1 (5 km) and P2 (10 km) can reach it; P1 is nearer.
- B (newer, 15 km north) — only P1 can reach it (P2 is 25 km away).
Oldest-first, one at a time, would give A to P1 and leave B with nobody.
The pool matching gives A to P2 and B to P1, so both are served.

File: `simulator/scenarios/e-pool/e01-matching-beats-greedy.yaml` · starts 2026-12-15 11:00

**Providers**

- **p1** — 5 km north, air_conditioner, on duty
- **p2** — 10 km south, air_conditioner, on duty

**Complaints**

- **a** — air conditioner, at the centre, already in the pool (raised -1h)
- **b** — air conditioner, 15 km north, already in the pool (raised -30m)

**Steps**

1. Wait 1m
2. **Expect:** a: offered to p2 · b: offered to p1

---

## E-02 — A backlog is handed out one job at a time, oldest first

Three complaints are waiting when Ravi switches on duty. He gets only the
oldest; the others wait ("providers busy" — no admin alert). Each time he
accepts, the next sweep offers him the next oldest.

File: `simulator/scenarios/e-pool/e02-backlog-spread.yaml` · starts 2026-12-15 10:00

**Providers**

- **ravi** — 3 km north, air_conditioner, **off duty**

**Complaints**

- **oldest** — air conditioner, at the centre, already in the pool (raised -3h)
- **middle** — air conditioner, at the centre, already in the pool (raised -2h)
- **newest** — air conditioner, at the centre, already in the pool (raised -1h)

**Steps**

1. ravi switches ON duty
2. **Expect:** oldest: offered to ravi · middle: waiting (providers-busy) · newest: waiting (providers-busy) · 0 admin "no provider" alert(s)
3. ravi accepts
4. Wait 1m
5. **Expect:** middle: offered to ravi
6. ravi accepts
7. Wait 1m
8. **Expect:** newest: offered to ravi · 0 complaint(s) waiting

---

## E-03 — Admins are alerted once per waiting spell, not every minute

Nobody can take the complaint for an hour. The sweep retries every minute,
but admins get exactly one Telegram alert.

File: `simulator/scenarios/e-pool/e03-alert-once.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, **off duty**

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. Wait 1h
3. **Expect:** c1: waiting (no-provider) · 1 admin "no provider" alert(s)

---

## E-04 — Finishing a job frees a slot and the waiting job goes out

Ravi has 3 open jobs and accepts a 4th — he's at the limit, so the next
complaint waits. When he completes one job, the next sweep offers it to him.

File: `simulator/scenarios/e-pool/e04-finishing-a-job-frees-a-slot.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, 3 open jobs

**Complaints**

- **c1** — air conditioner, at the centre
- **c2** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. ravi accepts
3. Customer raises c2
4. **Expect:** c2: waiting (no-provider)
5. Wait 30m
6. c1 is completed
7. Wait 1m
8. **Expect:** c2: offered to ravi

---

## E-05 — A burst of jobs larger than the team spreads out without alert spam

Five complaints arrive within 2 minutes; three providers are free and accept
after 2 minutes. Each provider holds one popup at a time; the rest wait as
"providers busy" (no admin alerts), and go out as providers accept.
Everything is accepted within a few minutes and every provider gets work.

File: `simulator/scenarios/e-pool/e05-burst-more-jobs-than-providers.yaml` · starts 2026-12-15 11:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, auto-accept
- **amit** — 6 km east, air_conditioner, on duty, auto-accept
- **sara** — 8 km south, air_conditioner, on duty, auto-accept

**Complaints**

- **c1** — air conditioner, at the centre
- **c2** — air conditioner, at the centre
- **c3** — air conditioner, at the centre
- **c4** — air conditioner, at the centre
- **c5** — air conditioner, at the centre

**Steps**

1. Customer raises c1, c2, c3
2. Wait 1m
3. Customer raises c4, c5
4. **Expect:** c4: waiting (providers-busy) · 0 admin "no provider" alert(s)
5. Wait 10m
6. **Expect:** 0 complaint(s) waiting · 0 admin "no provider" alert(s) · ravi: 2 accepted · amit: 2 accepted · sara: 1 accepted

---

## F-01 — A job declined yesterday is offered again at the 9:00 release

Ravi declined this complaint last evening and he is the only provider
nearby, so it sat in the pool all night. At 9:00 the daily release starts
round 2: Ravi may be offered it again.

File: `simulator/scenarios/f-release/f01-declined-yesterday-reoffered.yaml` · starts 2026-12-16 08:50

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre, already in the pool (raised 2026-12-15 19:00), declined earlier by ravi

**Steps**

1. Wait 2m
2. **Expect:** c1: waiting (no-provider); in round 1
3. Wait until 2026-12-16 09:00
4. **Expect:** c1: offered to ravi; in round 2

---

## F-02 — In the new round, someone who never declined goes before the decliner

Ravi declined this job yesterday. Today Amit is also around. Ravi is nearer
and has less work, but he already said no once — so Amit is asked first.
Only when Amit also rejects does it go back to Ravi.

File: `simulator/scenarios/f-release/f02-fresh-provider-before-decliner.yaml` · starts 2026-12-16 09:30

**Providers**

- **ravi** — 2 km north, air_conditioner, on duty
- **amit** — 12 km north, air_conditioner, on duty, 3 jobs in 1 day(s)

**Complaints**

- **c1** — air conditioner, at the centre, already in the pool (raised 2026-12-15 19:00), declined earlier by ravi

**Steps**

1. Wait 1m
2. **Expect:** c1: offered to amit; in round 2
3. amit rejects
4. **Expect:** c1: offered to ravi; offered in order amit → ravi

---

## F-03 — A job declined just before 9:00 is not re-offered at 9:00, but the next day

The complaint is raised at 08:20 and Ravi declines it at 08:23. The 9:00
release only restarts rounds that began more than 60 minutes earlier, so he
isn't asked again half an hour later. It stays in the pool until the next
morning's release.

File: `simulator/scenarios/f-release/f03-fresh-decline-waits-a-day.yaml` · starts 2026-12-16 08:20

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. Wait 3m
3. ravi rejects
4. **Expect:** c1: waiting (no-provider)
5. Wait until 2026-12-16 09:05
6. **Expect:** c1: waiting in the pool; in round 1
7. Wait until 2026-12-17 09:01
8. **Expect:** c1: offered to ravi; in round 2

---

## F-04 — A complaint older than 7 days is left for an admin

The pool only covers the last 7 days. A complaint raised 8 days ago is not
auto-offered any more, even with a free provider next door — an admin has to
handle it (force-assign or close).

File: `simulator/scenarios/f-release/f04-older-than-7-days-left-for-admin.yaml` · starts 2026-12-16 11:00

**Providers**

- **ravi** — 1 km north, air_conditioner, on duty

**Complaints**

- **old** — air conditioner, at the centre, already in the pool (raised -8d)

**Steps**

1. Wait until 2026-12-17 10:00
2. **Expect:** old: has no provider; offered in order (none) · ravi: 0 offers received

---

## F-05 — Overnight backlog with yesterday's decliners, released to the morning crew

Overnight, 4 complaints piled up; the night provider Nikhil declined two of
them. At 9:00 the release puts those two in round 2, push hours start, and
the whole pool is matched to the morning providers in one pass. Nikhil is
only asked about his two again if nobody else is free.

File: `simulator/scenarios/f-release/f05-night-decline-morning-crowd.yaml` · starts 2026-12-16 08:55

**Providers**

- **nikhil** — 2 km north, air_conditioner, on duty, app closed
- **asha** — 4 km east, air_conditioner, on duty, app closed
- **bala** — 5 km west, air_conditioner, on duty, app closed
- **chitra** — 6 km south, air_conditioner, on duty, app closed

**Complaints**

- **n1** — air conditioner, at the centre, already in the pool (raised 2026-12-15 21:00), declined earlier by nikhil
- **n2** — air conditioner, at the centre, already in the pool (raised 2026-12-15 23:30), declined earlier by nikhil
- **n3** — air conditioner, at the centre, already in the pool (raised 2026-12-16 02:00)
- **n4** — air conditioner, at the centre, already in the pool (raised 2026-12-16 06:15)

**Steps**

1. _Before 9:00 nobody has the app open, so nothing can be offered_
2. Wait 2m
3. **Expect:** 4 complaint(s) waiting
4. Wait until 2026-12-16 09:00
5. **Expect:** n1: in round 2 · n2: in round 2 · n1: never offered to nikhil · n2: never offered to nikhil · 0 complaint(s) waiting · nikhil: pending offer: n3

---

## G-01 — 9:00–17:00 — an on-duty provider gets the job even with the app closed

During push hours, being on duty is enough. Ravi's app is closed; he still
gets the offer, as a push notification with the full-screen popup.

File: `simulator/scenarios/g-push-hours/g01-daytime-app-closed-gets-push.yaml` · starts 2026-12-15 10:30

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, app closed

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to ravi; popup pushed to ravi

---

## G-02 — After 17:00 — only providers with the app open are offered

At 20:00, Ravi is nearer but his app is closed; Amit has the app open. Only
Amit is offered the job.

File: `simulator/scenarios/g-push-hours/g02-evening-only-online.yaml` · starts 2026-12-15 20:00

**Providers**

- **ravi** — 2 km north, air_conditioner, on duty, app closed
- **amit** — 10 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to amit; never offered to ravi

---

## G-03 — After 17:00 — opening the app delivers the waiting job straight away

At 21:00 nobody has the app open, so the complaint waits. When Ravi (on
duty) opens radix 25 minutes later, nexus offers it to him immediately.

File: `simulator/scenarios/g-push-hours/g03-evening-open-app-gets-job.yaml` · starts 2026-12-15 21:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, app closed

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: waiting (no-provider)
3. Wait 25m
4. ravi opens the app
5. **Expect:** c1: offered to ravi · ravi: online

---

## G-04 — A job raised at night goes out by push at 9:00

Raised at 22:00 with nobody online, the complaint waits overnight. At 9:00
push hours begin, and Ravi (on duty, app closed) gets it as a push.

File: `simulator/scenarios/g-push-hours/g04-overnight-job-pushed-at-9.yaml` · starts 2026-12-15 22:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, app closed

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. Wait until 2026-12-16 08:59
3. **Expect:** c1: waiting in the pool
4. Wait until 2026-12-16 09:00
5. **Expect:** c1: offered to ravi; popup pushed to ravi

---

## G-05 — After 17:00 — closing the app takes the provider offline at once

Ravi had the app open in the evening, then puts it in the background (radix
sends an "offline" heartbeat). A job raised a minute later is not offered to
him.

File: `simulator/scenarios/g-push-hours/g05-closing-app-goes-offline.yaml` · starts 2026-12-15 19:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. ravi closes the app
2. Wait 1m
3. Customer raises c1
4. **Expect:** ravi: offline · c1: waiting (no-provider)

---

## G-06 — After 17:00 — a phone that dies counts as offline within 150 seconds

Ravi's phone battery dies, so radix never sends "offline" — the heartbeats
just stop. nexus treats him as online for up to 150 seconds after the last
heartbeat, then offline. A job raised 5 minutes later isn't offered to him.

File: `simulator/scenarios/g-push-hours/g06-phone-dies.yaml` · starts 2026-12-15 19:00

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty

**Complaints**

- **c1** — air conditioner, at the centre

**Steps**

1. ravi's phone dies / app is force-closed (no offline signal)
2. Wait 5m
3. Customer raises c1
4. **Expect:** ravi: offline · c1: waiting (no-provider)

---

## G-07 — The 17:00 boundary — 16:59 goes by push, 17:00 needs the app open

Ravi's app is closed all afternoon. A job at 16:59 still reaches him by
push. He accepts it. A second job at 17:00 is after push hours, so with the
app closed he isn't offered it — it waits until he opens the app.

File: `simulator/scenarios/g-push-hours/g07-five-pm-boundary.yaml` · starts 2026-12-15 16:59

**Providers**

- **ravi** — 3 km north, air_conditioner, on duty, app closed

**Complaints**

- **c1** — air conditioner, at the centre
- **c2** — air conditioner, at the centre

**Steps**

1. Customer raises c1
2. **Expect:** c1: offered to ravi; popup pushed to ravi
3. ravi accepts
4. Wait 1m
5. Customer raises c2
6. **Expect:** c2: waiting (no-provider)
7. ravi opens the app
8. **Expect:** c2: offered to ravi

---

## H-01 — A full working day with five providers and ten complaints

End-to-end day. Providers are bots with different habits:
- asha, bala — accept quickly; app closed (daytime push only)
- chirag — alternates accept / reject
- dev — nearest to everyone but ignores every popup (forgot to switch off)
- esha — accepts; keeps the app open into the evening
One complaint waits from last night; eight arrive through the day; one in
the evening. Expected: dev is switched off duty after 3 misses, every
complaint ends up accepted, and work is spread across the others. Run it
with `yarn sim H-01` to read the whole day.

File: `simulator/scenarios/h-full-day/h01-busy-day.yaml` · starts 2026-12-15 08:45

**Providers**

- **asha** — 4 km east, air_conditioner, on duty, app closed, auto-accept
- **bala** — 6 km west, air_conditioner, on duty, app closed, auto-accept
- **chirag** — 5 km south, air_conditioner, on duty, app closed, auto-accept→reject
- **dev** — 1 km north, air_conditioner, on duty, app closed, auto-ignore
- **esha** — 8 km north, air_conditioner, on duty, auto-accept

**Complaints**

- **night1** — air conditioner, at the centre, already in the pool (raised 2026-12-14 23:10)
- **m1** — air conditioner, at the centre
- **m2** — air conditioner, at the centre
- **m3** — air conditioner, at the centre
- **m4** — air conditioner, 9 km south
- **m5** — air conditioner, at the centre
- **m6** — air conditioner, 10 km east
- **m7** — air conditioner, at the centre
- **m8** — air conditioner, at the centre
- **eve1** — air conditioner, at the centre

**Steps**

1. _08:45 — only esha has the app open, so the overnight job goes to her before 9:00_
2. Wait until 2026-12-15 09:00
3. Wait until 2026-12-15 09:30
4. Customer raises m1
5. Wait until 2026-12-15 10:15
6. Customer raises m2
7. Wait until 2026-12-15 10:40
8. Customer raises m3, m4
9. Wait until 2026-12-15 11:30
10. Customer raises m5
11. Wait until 2026-12-15 12:00
12. **Expect:** dev: off duty; 3 missed in a row
13. Customer raises m6
14. Wait until 2026-12-15 13:30
15. night1 is completed
16. Customer raises m7, m8
17. Wait until 2026-12-15 15:00
18. _17:00 push hours end; only esha keeps the app open_
19. Wait until 2026-12-15 19:30
20. Customer raises eve1
21. Wait until 2026-12-15 20:00
22. **Expect:** 0 complaint(s) waiting · eve1: assigned to esha · dev: 0 accepted
