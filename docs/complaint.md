# Complaint Module — Feature Reference

Living reference for the service-request lifecycle — creation, provider matching, on-site QR entry, quoting, payment, and reopening — shared by **serwise** (customer), **radix** (provider), and **watchtower** (admin). Read this before touching complaint code; same purpose as `docs/authentication.md` and `docs/device.md`.

Last verified against the codebase: 2026-12-14 (assignment sections).

---

## 1. Scope & Design

A **`Complaint`** is a single service ticket. It moves through a fixed 6-stage state machine, optionally references a `Device`, always references an `Address`, and gets assigned to a `Provider` (auto-matched or admin-assigned). Quotes, entry QR tokens, payment, and a reopen chain all hang off this one model.

Three distinct actor surfaces:
- **Customer** (serwise): creates complaints, generates entry QR, responds to quotes, can reopen a closed complaint.
- **Provider** (radix): switches **on/off duty** (only on-duty providers are offered jobs, at any hour — §5.1), accepts/rejects assignment, validates entry QR, submits quotes, links a device, completes payment.
- **Admin** (watchtower): full visibility, manual assignment, can act on a customer's behalf (`asAdmin`) for quote response and reopen, and (added 2026-09-13) can enter a quote on the assigned provider's behalf (`asAdmin` on `addQuote` too — see §6).

Every complaint carries a dated audit trail (`ComplaintLog`, see §6.5) of every stage change, assignment, and quote event — added 2026-09-13, surfaced in watchtower's ticket detail "Ticket Activity" tab.

---

## 2. The State Machine

```
ENTRANCE ──► QR_VALIDATED ──► ESTIMATION ──► APPROVAL ──► IN_PROGRESS ──► PAYMENT ──► COMPLETED
    │              │               │             │             │             │
    └──────────────┴───────────────┴─────────────┴─────────────┴─────────────┴──► REJECTED
```

`PATCH /:id/stage` (`updateStage`) only performs `→ REJECTED` and ADMIN's `ENTRANCE → QR_VALIDATED` (since 2026-12-14); every other edge is owned by the endpoint in the table below.

Defined in `STAGE_TRANSITIONS` (`src/services/complaint.service.ts:50-58`), enforced by `updateStage`. **`COMPLETED` and `REJECTED` are terminal** — no transition leaves them (a closed complaint can only move again via `POST /:id/reopen`, which creates a brand-new complaint row, not a stage change on the old one).

Not every stage change goes through `updateStage`/`STAGE_TRANSITIONS` — several endpoints have their own ad hoc stage-mutation logic with their own guards, listed here so nobody assumes the transition table is the single source of truth:

| Stage change | Endpoint | Own guard |
|---|---|---|
| `ENTRANCE → QR_VALIDATED` | `POST /:id/qr/validate` | token match + not expired |
| `QR_VALIDATED → ESTIMATION` | `PATCH /:id/device` | only if currently `QR_VALIDATED` |
| `* → APPROVAL` | `POST /:id/quote` | must be `QR_VALIDATED`/`ESTIMATION` |
| `APPROVAL → IN_PROGRESS` or `COMPLETED` | `PATCH /:id/quote/respond` | guarded on `APPROVAL` + `PENDING` quote; zero-amount quotes skip straight to `COMPLETED` |
| `IN_PROGRESS → PAYMENT` | `completeService` | must be `IN_PROGRESS` |
| `APPROVAL → REJECTED` | `PATCH /:id/quote/respond` (declined) | must be `APPROVAL` |
| `PAYMENT → COMPLETED` | `PATCH /:id/complete-payment` | must be `PAYMENT` |

**Fixed 2026-09-12**: the Swagger doc on `PATCH /:id/stage` used to claim `APPROVAL → ESTIMATION` was valid — it never was in `STAGE_TRANSITIONS`. Docs corrected to match the code, not the other way around.

---

## 3. Endpoint Reference

Mounted at `/api/complaint` (singular — not `/complaints`). All in `src/routes/complaint.route.ts`.

| Method + Path | Auth | Controller |
|---|---|---|
| `POST /` | `auth`, `[CUSTOMER, ADMIN]` | `createComplaint` |
| `GET /` | `auth`, `[ADMIN]` | `listComplaints` |
| `GET /my` | `auth`, `[CUSTOMER]` | `myComplaints` |
| `GET /assigned` | `auth`, `[PROVIDER]` | `assignedComplaints` |
| `GET /assignment/pending` | `auth`, `[PROVIDER]` | `pendingAssignment` — **legacy**: drains popups deferred by the removed 9am-6pm rule (§5.1); nothing new is deferred |
| `GET /:id` | `auth` only — ownership checked in-service | `getComplaint` |
| `DELETE /:id` | `auth` only — ownership checked in-service | `deleteComplaint` |
| `PATCH /:id/stage` | `auth`, `[PROVIDER, ADMIN]` | `updateStage` |
| `PATCH /:id/assign` | `auth`, `[ADMIN]` | `assignProvider` |
| `PATCH /:id/accept` | `auth`, `[PROVIDER]` | `acceptAssignment` |
| `PATCH /:id/reject-assignment` | `auth`, `[PROVIDER]` | `rejectAssignment` |
| `POST /:id/quote` | `auth`, `[PROVIDER, ADMIN]` (ADMIN added 2026-09-13) | `addQuote` |
| `PATCH /:id/quote/respond` | `auth`, `[CUSTOMER, ADMIN]` | `respondToQuote` |
| `PATCH /:id/device` | `auth`, `[CUSTOMER, PROVIDER, ADMIN]` | `linkDevice` |
| `PATCH /:id/complete-payment` | `auth`, `[PROVIDER]` | `completePayment` |
| `POST /:id/payment-qr` | `auth`, `[PROVIDER]` | `getPaymentQr` (§7.2) |
| `POST /:id/record-cash` | `auth`, `[ADMIN]` | `recordCashPayment` (§7.3) |
| `GET /:id/payment-status` | `auth`, `[CUSTOMER, PROVIDER]` | `getPaymentStatus` (§7.5) |
| `POST /:id/pay-wallet` | `auth`, `[CUSTOMER]` | `payFromWallet` (§7.5) |
| `POST /:id/qr/generate` | `auth`, `[CUSTOMER]` | `generateEntryQr` |
| `POST /:id/qr/validate` | `auth`, `[PROVIDER]` | `validateEntryQr` |
| `POST /:id/qr/request-scan` | `auth`, `[PROVIDER]` | `requestEntranceScan` |
| `POST /:id/reopen` | `auth`, `[CUSTOMER, ADMIN]` | `reopenComplaint` |
| `PATCH /:id/dev/advance` | `auth` only, **route registered only when `NODE_ENV !== 'production'`** | `devAdvanceStage` |

Related, outside `/api/complaint` (added 2026-12-07, §5.1): `GET|PATCH /api/me/duty` (`[PROVIDER]`), `POST /api/me/heartbeat` (`[PROVIDER]`, added 2026-12-14), `GET|PATCH /api/user/providers/:id/duty` (`[ADMIN]`), `GET|POST /api/jobs/assignment-sweep` (scheduler, `Authorization: Bearer <CRON_SECRET>`).

### 3.1 Ownership pattern — now consistent (fixed 2026-09-12)
Every provider-scoped service method filters its `findFirst` by `providerId`, returning **404** `"Complaint not found or not assigned to you"` for both "doesn't exist" and "not yours" (non-leaking). `getById`, `deleteComplaint`, and `linkDevice` used to return **403** `"Forbidden"` for the ownership case instead — standardized to 404 across the board so no endpoint tells an unrelated caller "this exists but isn't yours." `authorize([...])` role gates (wrong role entirely) still correctly 403 — that's a different, legitimate signal from `authorize.middleware.ts`, not a leak.

### 3.2 The one real authorization bug found here (fixed 2026-09-12)
`updateStage` had **no ownership check at all** before this fix — every other provider-facing method filters by `providerId` in its `findFirst`, but this one only checked `{ id: complaintId, isDeleted: false }`. Any authenticated `PROVIDER` (not just the assigned one) could transition *any* complaint's stage, including forcing someone else's job to `REJECTED`. Fixed by adding the same `providerId`-scoping pattern, gated on `requesterRole === Role.PROVIDER` (ADMIN stays unrestricted by design). If you ever add a new stage-mutating endpoint, copy this pattern, not the old code.

---

## 4. Creation (`createComplaint`, `service.ts:128-199`)

- Validates `addressId` belongs to the caller (404 if not).
- `deviceId` (single) or `deviceIds` (batch) — each validated to belong to the caller (404 if not); device pre-must exist, none is auto-created.
- **Fixed 2026-09-12 — multi-device creation is now atomic.** Previously validation and creation were interleaved in one loop: device 2 of 3 failing ownership left device 1's complaint already committed. Now every device in the batch is validated up front, then all complaints are created in a single `prisma.$transaction([...])` — either the whole batch exists or none of it does. Side effects (realtime, notification, auto-assign, Telegram) only fire after the transaction commits.
- ADMIN must pass `customerId` (raising a ticket on a customer's behalf) — 400 if omitted.

---

## 5. Provider Assignment & Auto-Matching

`autoAssignProvider` — **rewritten 2026-12-07**, see §5.1 and `docs/complaint-assignment-algorithm.md`. Eligibility and ranking live in `assignment-ranking.service.ts`. Zero eligible providers → the complaint is marked waiting (`waitingSince`), admins are Telegram-alerted once, and it is re-offered when a provider goes on duty and by the sweep.

**Two places call this and are meant to keep a complaint moving toward a provider — both had the same bug, both fixed 2026-09-12:**
- `rejectAssignment` (`service.ts:466-503`) — clears `providerId`, records a `ComplaintRejection` row (was the `rejectedProviderIds` array until 2026-11-27), sends a notification promising *"we are finding another [provider]."* Previously never actually called `autoAssignProvider` — the complaint just silently stalled unassigned until an admin manually reassigned it. Now re-runs `autoAssignProvider` right after, excluding every provider with a `ComplaintRejection` row.
- `reopenComplaint` (`service.ts:809-863`) — creates a fresh complaint via a raw `prisma.complaint.create`, **not** the `createComplaint()` path, so it never went through the auto-assign side effect either, despite its own notification promising *"we are finding a provider."* Same fix, same reasoning.

If you add a third path that creates or re-queues a complaint, check whether it needs the same `emit(() => ComplaintService.autoAssignProvider(...))` call — this bug shape has now appeared twice.

`assignProvider` (admin, manual) blocks assigning to a `COMPLETED`/`REJECTED` complaint (400) and resets `providerAccepted`. `acceptAssignment` 400s on double-accept. Both are `providerId`-scoped, 404 for a non-assigned provider. `assignProvider`'s `AssignProviderInput` optionally carries `actorId`/`actorRole` (added 2026-09-13) — the admin route passes the caller's own id/role; `autoAssignProvider`'s system-triggered calls leave both unset, recorded as `null` on the audit log (§6.5).

### 5.1 Duty switch, ranking and offer expiry (replaced the business-hours rule 2026-12-07)

Design: `docs/complaint-assignment-algorithm.md` (Phase 1 is what's built: one provider offered at a time; batches of 3 are Phase 2).

- **No business hours.** The old 9am-6pm IST popup deferral (`isWithinBusinessHours`, `nextAssignmentDeadline`) is gone. Whether a provider is offered jobs depends on `ProviderProfile.isOnDuty` plus, outside the push hours, being online (next bullet). `assignmentPending` is never set any more; `claimPendingAssignments` only drains rows deferred before the change (and gives each a normal offer deadline).
- **Push hours / online (added 2026-12-14, design doc §3.6).** Inside `ASSIGNMENT_PUSH_HOURS_START_IST`–`_END_IST` (9–17, `[start, end)`, wraps when start > end; `isWithinPushHours`) every on-duty provider is eligible and pushed even with the app closed. Outside them `loadProviderSnapshot` only takes providers with `ProviderProfile.lastSeenAt` within `ASSIGNMENT_ONLINE_WINDOW_SECONDS` (150). Radix's `useOnlineHeartbeat` sends `POST /me/heartbeat {active: true}` every 60 s while the app is in the foreground and `{active: false}` on background (clears `lastSeenAt`). `ProviderDutyService.heartbeat`: an on-duty provider coming online (stale/null → fresh) outside push hours triggers `dispatchUnassignedComplaints`. Offers record `metadata.ranking.onlineOnly`. Test fixtures create providers online by default (`online: false` to opt out), so suites don't depend on the clock.
- **Duty switch** (`provider-duty.service.ts`): `PATCH /me/duty` (radix home screen) or `PATCH /user/providers/:id/duty` (watchtower). Idempotent, guarded flip. Every on-duty stretch is a `ProviderDutySession` row (`startedBy`/`endedBy`: `PROVIDER`/`ADMIN`/`AUTO`). Going **on** clears the missed-offer count and offers waiting complaints (`dispatchUnassignedComplaints`). Going **off** withdraws every un-accepted `ENTRANCE` offer (`withdrawPendingOffers` → `ComplaintRejection` row, `ASSIGNMENT_OFFER_WITHDRAWN` log, `complaint:unassigned` to the provider) and re-offers it; accepted jobs stay. Emits `duty:changed` to `provider:{id}` (and watchtower). The migration put every active provider on duty.
- **Eligibility** (`AssignmentRankingService.rankCandidates`): active PROVIDER, on duty, skill group covers `groupId`, not offered this complaint in its **current round** (`ComplaintRejection` rows with `round` = `Complaint.assignmentRound` — rejected, expired or withdrawn; earlier-round decliners are eligible but ranked last, see "Pool" below), fewer than `ASSIGNMENT_MAX_OPEN_JOBS` (4) open jobs, no other unanswered offer, and in range: haversine distance from `currentAddress` ≤ `ASSIGNMENT_MAX_DISTANCE_KM` (15) when both sides have coordinates; otherwise same `city` (trimmed, case-insensitive); if the complaint address has neither, location is not checked.
- **Ranking**: earlier-round decliners last → jobs accepted in the last `ASSIGNMENT_WORKLOAD_WINDOW_DAYS` (7) ÷ distinct IST days with duty in that window (min 1) → open jobs → oldest last accepted job (never = first) → nearest → id. The winner's numbers are stored on the `PROVIDER_ASSIGNED` log (`metadata.ranking`).
- **Offers expire.** Every non-forced assignment sets `assignmentDeadline = now + ASSIGNMENT_OFFER_TIMEOUT_MINUTES` (5). Offers are always pushed/broadcast immediately (`complaint_assigned` data push + `complaint:assigned`).
- **Concurrency.** Auto-assign writes with `onlyIfUnassigned` (`updateMany … providerId: null`), so two dispatchers can't double-assign. Accept/reject are guarded on `providerId` + `providerAccepted: false` (409 `"This job is no longer assigned to you"` if the sweep or a withdrawal got there first). The sweep's take-back is guarded the same way, so an accept landing first wins.
- **Assignment sweep** (`src/jobs/assignmentSweep.ts` → `runAssignmentSweep`): `expireUnansweredOffers` (take back offers past their deadline, `ASSIGNMENT_OFFER_EXPIRED` log), `ProviderDutyService.recordMissedOffer` per miss (at `ASSIGNMENT_MISSED_OFFERS_BEFORE_OFF_DUTY` (3) in a row → switched off duty by `AUTO` + a push), then `startNewAssignmentRounds` (daily pool release, below), then `dispatchUnassignedComplaints` (pool matching, below). Any accept/reject resets the missed count. **Triggers:** `setInterval` every minute on a long-running server (`server.ts`), and `GET|POST /jobs/assignment-sweep` with `Authorization: Bearer <CRON_SECRET>` — **required on Vercel**, where `api/index.ts` never starts the interval (the old 5-minute sweep never ran in production for this reason).
- **Waiting.** No offer possible → `waitingSince` set once per waiting spell with an `ASSIGNMENT_WAITING` log (`metadata.reason`: `no-provider` = nobody eligible, or `providers-busy` = eligible providers all hold another unanswered offer — from this dispatch or an earlier one). Only `no-provider` sends the Telegram alert. Busy providers stay in `loadProviderSnapshot` flagged `busy` so both `autoAssignProvider` (`rankCandidatesWithBusy`) and the pool (`eligibleFor`) can tell the two apart (fixed 2026-12-19; before, a provider busy with another popup produced `no-provider` + an alert). Cleared on assignment.
- **Pool (added 2026-12-14, design doc §7).** The pool = unassigned `ENTRANCE` complaints created in the last `ASSIGNMENT_WAITING_MAX_AGE_DAYS` (7).
  - **Rounds.** `Complaint.assignmentRound` (starts at 1) + `assignmentRoundStartedAt` (null = `createdAt`). `ComplaintRejection.round` is the latest round that provider declined in (`recordRejection` reads the complaint's round inside the same transaction).
  - **Daily release** (`startNewAssignmentRounds`, run by the sweep): once `ASSIGNMENT_POOL_RELEASE_HOUR_IST` (9) has passed, each pooled complaint with a decliner in its current round, whose round started more than `ASSIGNMENT_POOL_MIN_ROUND_MINUTES` (60) before that release, moves to the next round: guarded `updateMany` on `providerId: null` + the old round, `assignmentRoundStartedAt = now`, `waitingSince = null` (so it re-alerts if still nobody), `ASSIGNMENT_ROUND_STARTED` log. The round start moves to now, so each complaint is released at most once a day.
  - **Matching** (`dispatchUnassignedComplaints` → `dispatchPoolOnce`): up to 100 pooled complaints, oldest first, are ranked against one provider snapshot (`loadProviderSnapshot`: on-duty providers under the cap with no unanswered offer) via the pure `rankForComplaint`, then `matchPool` pairs them: each complaint takes its best free provider, and only if all of them are taken does it re-route an older complaint to that one's next candidate (augmenting path). Result: each provider gets at most one offer, older complaints are never dropped for newer ones, and the number offered is the maximum. Offers carry `metadata.ranking.viaPool: true` and `round`. Each match re-checks `hasPendingOffer` before writing. Calls are coalesced per instance (a call during a run schedules one more pass).
  - `autoAssignProvider` (single complaint: creation, reject, withdraw) uses the same snapshot ranking and round exclusions and skips a candidate who picked up an offer since the snapshot.
- All settings are optional config keys (Remote Config or env) with the defaults above.

---

### 5.2 Force assignment (admin, added 2026-10-08)

`PATCH /complaint/:id/assign` takes optional `force` (default `false` = the normal flow above). With `force: true` the job is accepted on the provider's behalf: `providerAccepted = true`, `providerAcceptedAt = now`, no offer deadline — so §5.1's expiry never applies. Force assignment ignores duty status and range. The provider gets **no** `complaint:assigned` realtime event and **no** data-only `complaint_assigned` push (the two things radix's accept/reject popup/ringer key on) — instead a silent `complaint:updated` refetch plus a plain tray notification ("Job Assigned to You"). Customer notifications and the watchtower feed are the same as a normal assignment. Logged as `PROVIDER_ASSIGNED` with `metadata.forced: true` (no `PROVIDER_ACCEPTED` row — the provider didn't accept anything). `rejectAssignment` now 409s once `providerAccepted` is true, so a force-assigned provider can't decline (radix only ever calls it from the pre-accept popup, so normal flows are unaffected). Watchtower: the Reassign popover's "Normal / Force" toggle.

### 5.3 Job-offer notification tracking (added 2026-11-25)

Answers "did the provider's phone get the job offer, show it, did they open it, and did they accept / reject or let it ring out?" Stored as `NotificationEvent` rows (`notification-event.service.ts`), one per funnel step: `DELIVERED → DISPLAYED → OPENED → ACCEPTED | REJECTED | DISMISSED | TIMED_OUT`.

- **Who writes what.** radix JS (`src/services/notificationTracking.service.ts`, MMKV-queued) and radix native Android (`jobassignment/JobAssignmentTracking.kt`, SharedPreferences-queued) report delivered / shown / opened / dismissed / timed-out. **ACCEPTED / REJECTED are only ever written by nexus**, inline in `acceptAssignment` / `rejectAssignment` (`recordServerEvent`, never throws) — clients can't report them (400). `PATCH /:id/accept` and `/:id/reject-assignment` take an optional `{ surface: 'popup' | 'notification' }` body; the token path (`respondToAssignmentWithToken`) records `overlay`. It is stored only as `meta.cta`.
- **Endpoints** (`/notification-events`): `POST /` (session), `POST /token` (session-less, the assignment action token; accepted up to **24h** after issue via `verifyAssignmentActionTokenForTracking`, so offline-queued native reports still land, and events for any other complaint are dropped), `GET /admin/notifications` and `GET /admin/events` (ADMIN, watchtower `/notifications`). Admin output strips `metadata.actionToken`.
- **Linking to a push.** An event with `notificationId` (the FCM path) must belong to the caller. Events with only `complaintId` (the socket path and out-of-hours pending claims carry no notificationId) are matched to the latest `complaint_assigned` push for that provider + complaint sent within 30 minutes before the event. No match gives `notificationId: null`: still tied to the ticket, and shown in watchtower as "not tied to a push".
- **Dedup.** `@@unique([notificationId, event])`, so the first report of each step per push wins (native + notifee + socket all fire for one job). Unlinked rows are deduped in code within the same 30-minute window.
- **Device clock.** `occurredAt` is the phone's clock, clamped to now if it is >5 min in the future or >7 days old. `createdAt` is when nexus received it.
- **Limits.** DISPLAYED is not proof of being seen: native DELIVERED/DISPLAYED carry `meta.screenOn` / `meta.locked` as the best proxy. iOS has no native ringer, so expect mostly OPENED + server events there. Providers on an app build without this tracking produce no device events at all (watchtower: "No device report").

### 5.4 Job-offer notification lifecycle (added 2026-12-20)

What the provider's phone is told, and when (`assignProvider`, `takeBackOffer`, `updateStage`, `deleteComplaint`):

| Moment | Realtime (`provider:{id}`) | FCM to radix |
|---|---|---|
| Offer made | `complaint:assigned` | data-only `complaint_assigned` + `actionToken`, `offerExpiresAt`, card details; TTL = time left; iOS alert |
| Force-assigned | `complaint:updated` | plain tray "Job Assigned to You" |
| Offer expired / withdrawn / reassigned away / force-assigned to the same provider / complaint cancelled or deleted while unanswered | `complaint:unassigned` | silent `complaint_offer_closed` (`complaintId`, `reason`) |
| Accepted / rejected | — (the answering device closes its own alert) | — |

Radix (native `JobAssignmentPushReceiver` / `JobAssignmentRingerService`): rings ≤ 45 s (less if the offer ends sooner), then leaves a silent "Missed job offer — respond by HH:MM" notification that removes itself at `offerExpiresAt`; skips a push arriving > 60 s after `offerExpiresAt`; `complaint_offer_closed` stops the ringer / removes the missed notification **only for that complaint**. JS re-fetches `/assignment/pending` on every resume and closes the popup when the offer is gone (accept/reject 400/404/409, deadline passed, or fetched complaint no longer an open offer).

## 6. Quote Flow

`Quote` is 1:1 with `Complaint` (unique `complaintId`). `addQuote` (assigned provider, **or ADMIN acting on the provider's behalf — added 2026-09-13, see §6.1**; must be `QR_VALIDATED`/`ESTIMATION`) upserts the quote, computes `totalAmount` from line items, force-advances the complaint to `APPROVAL`.

`respondToQuote` (customer, or admin via `asAdmin`):
- **Approve, non-zero total** → `PAYMENT`.
- **Approve, zero total** → straight to `COMPLETED`, skipping the payment step entirely (free jobs never touch wallet logic), and records a device work-history entry.
- **Reject** → `REJECTED`, quote marked `REJECTED`, `rejectionReason`/`rejectedAt`/`rejectedBy` recorded.

### 6.1 ADMIN can submit a quote too (added 2026-09-13)

`AddQuoteInput` gained `requesterId` (replacing the old `providerId`-only shape) and `asAdmin`. When `asAdmin` is true: the ownership filter (`providerId: requesterId`) is skipped, but the complaint **must already have a provider assigned** (400 `"Assign a provider before adding a quote"` otherwise) — a quote is inherently that provider's estimate, an admin is only transcribing it (e.g. a phoned-in estimate) from watchtower's new "Create Quote" UI (`watchtower/src/app/tickets/AddQuoteForm.tsx`).

### 6.2 CMS price snapshot (added 2026-09-13)

Each quote line item may carry a `partId` (Strapi `service-part` `documentId`, from the CMS parts/repairs/service catalogue — `watchtower/src/lib/nexus/parts.ts`'s picker, or radix's own `QuoteCreationScreen`). For every item with a `partId`, `addQuote` re-resolves `name`/`unitPrice` from **the live CMS right now** (`StrapiService.fetchPartByDocumentId`) and **ignores whatever the client sent** for those two fields — the client's number may have come from a stale local read. The resolved value is written into `Quote.items` (plain `Json`), which is a **permanent snapshot** from that point on: nothing downstream (payouts, `respondToQuote`, watchtower's display) ever re-reads the CMS, so a later CMS price edit can never retroactively change an already-created quote's total.

Custom items (no `partId` — e.g. ad-hoc labor charges typed directly by the provider/admin) are never touched by this and always use exactly what was submitted.

**Known caveat**: `fetchPartByDocumentId` is cached up to `CACHE_TTL_SECONDS` (default 300s) unless watchtower's CMS-write path explicitly invalidates the `SERVICE_PARTS` cache tag on every edit (`cache.service.ts`) — if that invalidation call is ever missed, a just-made price edit can take up to that TTL to be reflected in new quotes. Also: `ServicePartTierPricing` (per-provider-tier price overrides, watchtower-managed) is **not** consulted here or anywhere else in the quote flow today — only the part's base `face_value` is used, a pre-existing gap this feature didn't introduce.

### 6.3 `priceOverridden` — manual price backup (added 2026-09-13)

Per-item `priceOverridden: boolean` on `AddQuoteSchema` — only meaningful alongside `partId`. When `true`, `addQuote` trusts the client's `unitPrice` verbatim instead of re-resolving it from the CMS, for the case where the real cost ran higher than the catalogue's listed price. Watchtower's quote form exposes this as an "Actual cost is higher? Enter a custom price" toggle per catalogue line item — off by default (CMS-controlled, non-editable), on turns that one item's price field editable.

### 6.4 Confirmation preview before submit (watchtower-only, added 2026-09-13)

Watchtower's `AddQuoteForm` doesn't submit directly — clicking "Submit Quote" first re-fetches each catalogue item's *current* price (`GET /parts/:documentId`, a fresh un-cached-on-watchtower's-end read) and shows a confirmation popup with the recalculated total before anything is sent, flagging any item whose price moved since it was added. This narrows (but, being a client-side check, can never fully close) the staleness window between "admin opens the form" and "admin hits submit" — `addQuote`'s own CMS resolution at the moment of the real submit (§6.2) remains the actual source of truth regardless of what this preview showed.

### 6.5 Complaint audit log (`ComplaintLog`, added 2026-09-13)

Every meaningful complaint mutation writes one row to `ComplaintLog` (`complaintId`, `event`, `fromStage`/`toStage`, `actorId`/`actorRole` — `null` for system actions, `metadata` Json, `createdAt`) via `logComplaintEvent` — always awaited inline, **never** via the fire-and-forget `emit()` helper used for notifications/realtime, since a log entry recording what happened is part of the state change itself, not a best-effort side effect. Events written today: `CREATED`, `STAGE_CHANGED` (from `updateStage`, `validateEntryQr`, `completeService`, `completePayment`), `PROVIDER_ASSIGNED`, `PROVIDER_ACCEPTED`, `PROVIDER_REJECTED`, `QUOTE_ADDED`, `QUOTE_UPDATED` (§6.7), `QUOTE_APPROVED`, `QUOTE_REJECTED`, `REOPENED`, `ASSIGNMENT_POPUP_DELIVERED`, `ASSIGNMENT_EXPIRED_REASSIGNING` (§5.1).

`COMPLAINT_INCLUDE.logs` (ordered oldest-first) means every complaint read (list or detail) already carries its full timeline — no separate endpoint. Watchtower's ticket detail "Ticket Activity" tab reads real per-event timestamps off this instead of approximating every stage's date from the complaint's single `updatedAt`.

**Known gap**: `logComplaintEvent` swallows its own errors (logged, never thrown) so a rare DB hiccup on the log write never fails the underlying request — but that also means the log isn't 100%-guaranteed-complete; a failed log write is invisible except in nexus's own logs.

### 6.6 Per-item labour — what the provider actually earns (added 2026-09-27)

Each quote item can carry a `labour` value (per unit, same convention as `unitPrice`) — see §7.1 for why this exists (correct CASH/WALLET provider payouts).

- **Catalogue item** (`partId` set): `labour` is always resolved server-side in `addQuote` via `ComplaintService.resolveTierAwareLabour(servicePartId, providerTierId, baseLabour)` — the assigned provider's `ServicePartTierPricing` override for that part (its `labour` field) if one exists and isn't `null`, else the part's own base labour (CMS `provider_cut` — despite the internal field name, this is what watchtower's pricing table labels "Labour"; see `watchtower/src/app/pricing/PricingView.tsx`'s `resolvePricing`/Gross-Profit = `salesPrice - expense - labour` for the parallel client-side display logic). Resolved the same way regardless of `priceOverridden` — overriding the sale price doesn't change what the work itself is worth. The client's own `labour` value is never trusted for a catalogue item, same trust model as `unitPrice`/`name` (§6.2).
- **Custom item** (no `partId`): there's no CMS-defined split, so the caller must supply both `unitPrice` (what the customer sees) and `labour` (what the provider earns) explicitly — `addQuote` 400s if `labour` is missing or exceeds `unitPrice`. Watchtower's `AddQuoteForm` exposes this as a dedicated "Provider's Labour" input next to the price field for a custom item only.
- `ProviderProfile.providerTierId` (manually assigned by an admin in watchtower) had **zero consumers anywhere in nexus** before this change — `ServicePartTierPricing` existed purely for watchtower's own pricing-table display. This is the first place a provider's tier actually affects a real money computation.

### 6.7 Admin can edit a pending quote (added 2026-10-08)

`POST /complaint/:id/quote` also accepts the complaint in `APPROVAL` when the caller is ADMIN and the quote is still `PENDING` — a revision (e.g. the customer asked for a cheaper option). Same item rules as §6.1-6.6 (CMS re-resolution, `priceOverridden`, labour). Differences from a first submission: stage stays `APPROVAL`; the write is `quote.updateMany({ where: { status: PENDING, complaint: { stage: APPROVAL } } })` and 409s on count 0, so a customer approve/reject landing between the read and the write is never silently reverted; logged as `QUOTE_UPDATED` with `{ totalAmount, previousTotal }`; customer gets a "Quote Updated" notification; realtime reuses `complaint:quote_added` with `revised: true`. Providers get 403 (once submitted, the quote is the admin's to adjust). Watchtower: the Approve/Reject buttons open a review popup (`QuoteReviewModal.tsx`) with the full quote and an "Edit Quote" button that opens `AddQuoteForm` prefilled.

**Known gap**: `respondToQuote` itself isn't gated the same way — if a customer approves at the exact instant an admin's edit commits, the approval applies to the *revised* total (the customer's screen may still have shown the old one).

---

## 7. Payment (`completePayment`, `service.ts:969-1044`)

Provider-only, must be in `PAYMENT` stage. `method` is `CASH` or `WALLET` (`CompletePaymentSchema`).

**Fixed 2026-09-12 — WALLET completions now actually verify and move money.** Before this fix, `method: 'WALLET'` completed the job and credited the provider's earnings with **zero verification** the customer had any funds, or any debit at all — a provider could mark any job "paid by wallet" for free. Now:

- `WalletService.debitCustomerForComplaintPayment(userId, amount, complaintId, tx)` (`wallet.service.ts`, added 2026-09-12) — checks the customer's wallet exists, is active, and `balance >= amount`; throws `ApiError(400, ...)` otherwise (`"Customer wallet not found"` / `"Insufficient wallet balance to complete this payment"`).
- This debit runs **inside the same transaction** as the complaint's stage update and the provider's credit (`WalletService.creditProviderEarnings`), now at **`Serializable`** isolation — a failed/insufficient debit rolls back everything: complaint stays in `PAYMENT`, provider isn't credited, customer isn't charged. No path exists where one side moves without the other.
- `CASH`: no customer-side wallet interaction (still true) — but see the labour-split fix below, which does now touch the *provider's* wallet even for CASH.

This module has **no gateway-verified online payment path** for job completion via `completePayment` — the provider can only send `CASH` (since 2026-11-03; `WALLET` was removed for providers, see Change Log). Customers pay online through the provider's UPI QR (`getPaymentQr` → `qr_code.credited` webhook → `settleViaUpiQr`). (A *separate*, unrelated Razorpay flow exists in `payment.service.ts` for `purpose: 'complaint_payment'` — that's for creating a complaint *after* an externally-verified Razorpay payment, a different product flow entirely, not something `completePayment` reuses.)

### 7.1 Provider payout now reflects labour, not the full quote total (added 2026-09-27)

Before this fix, both `CASH` and `WALLET` credited the provider's wallet with the **full** `totalAmount` — fine for `WALLET` (the company holds 100% of the money via the customer debit above and manually reconciles its share with the provider offline), but a real bug for `CASH`: the provider already physically holds the full amount collected on-site, so also crediting them the full total in the wallet double-counted it.

- Each quote item can now carry a `labour` value (per unit) — what the provider actually earns from that item; the rest of `unitPrice` is the company's (parts cost + margin). Resolved at `addQuote` time (`ComplaintService.resolveTierAwareLabour`, §6.6) for catalogue items, or supplied directly by the caller for a custom item (§6.6).
- `completePayment` computes `getQuoteLaborBreakdown(quote.items)` → `{ laborTotal, hasExplicitSplit }`. `laborTotal` is always credited to the provider (replacing the old full-`totalAmount` credit) — for both `CASH` and `WALLET`.
- **`CASH` only**, and only when `hasExplicitSplit` is true (see below): the *full* `totalAmount` is then **debited** back out via `WalletService.debitProviderForCashCollected` — net wallet effect is `laborTotal - totalAmount`, i.e. "provider keeps their labour, owes the rest to the company," recorded as two ledger rows (a credit then a debit) rather than one net number.
- **Backward compatibility**: a quote created before this fix has no `labour` on its items at all. `getQuoteLaborBreakdown` falls back to treating each such item's full `unitPrice` as labour (so `laborTotal` still equals the old `totalAmount`) — but `hasExplicitSplit` stays `false` in that case, which **skips the CASH debit step entirely**. This is deliberate: a legacy quote never had a real company/provider split computed, so nothing should be reclaimed from the provider for it — the net result is identical to the pre-fix behavior (full credit, no debit), not a differently-wrong number that happens to be zero.
- `WALLET` needs no debit step at all, at any point — the company already collected the full amount from the customer's wallet directly, so crediting the provider only `laborTotal` (instead of the old full `totalAmount`) is enough on its own to leave the difference with the company.

### 7.2 UPI QR on the provider's phone (added 2026-10-09)

Radix's PaymentCollectionScreen used to show a JSON "wallet payment" QR that nothing could actually pay. It now shows a **Razorpay single-use, fixed-amount UPI QR** for the full quote total — any UPI app can pay it, the amount can't be edited, and the customer's Serwise wallet balance is **not** applied (wallet-funded payment is deferred to the serwise app, not built yet).

- `POST /:id/payment-qr` (`getPaymentQr`) — assigned provider, `PAYMENT` stage, total > 0. Reuses the complaint's newest `PENDING` QR if it's for the same amount and has > 5 min left; otherwise closes any open ones and creates a new one (60-min `close_by`). Stored as a `PaymentOrder` with `purpose: 'complaint_settlement'`, `razorpayOrderId` = the QR id (`qr_xxx`), `meta: { complaintId, providerId, imageUrl, imageContent, closeBy }` — no schema change. Razorpay calls live in `razorpay-qr.service.ts` (kept separate so ComplaintService doesn't import PaymentService — that would be circular).
- Payment lands via the **`qr_code.credited`** webhook (`PaymentService.handleQrCredited`): claims the order `PENDING→PROCESSING`, then `ComplaintService.settleViaUpiQr` (rejects underpayment / non-`PAYMENT` stage), then `CAPTURED`. It never rethrows: a retry can't succeed once the order is claimed, and repeated 5xx responses get the webhook disabled. Instead, anything it can't apply (including a payment on a QR already closed by a cash settlement) is marked `FAILED` and escalated via `TelegramService.notifyUnappliedQrPayment` for a manual refund.
- Money: provider credited `laborTotal` only (company holds the money, like WALLET); customer gets an **audit-only** DEBIT (`paymentProvider: RAZORPAY`, `updateBalance: false`) via `WalletService.recordCustomerComplaintPayment`.
- Radix also polls the complaint every 10s while showing the QR, so a missed socket event still flips it to success.

### 7.3 Admin-recorded cash (added 2026-10-09)

`POST /:id/record-cash` (`recordCashPayment`, ADMIN, optional `note`) is for a customer who paid the full total in cash **directly to the company** (e.g. at the office). It requires `PAYMENT` stage and a quote > 0. The customer gets an audit-only DEBIT (`paymentProvider: CASH`, `meta: { method: 'ADMIN_CASH', collectedBy: 'ADMIN', adminId, note }`), and the wallet is created if missing. The provider is credited `laborTotal` (`CASH`) with **no** cash-offset debit, since the provider never held the cash. ComplaintLog `STAGE_CHANGED` records the admin as actor. Watchtower: "Record Cash Payment" button in the ticket detail panel (`RecordCashPayment.tsx`), PAYMENT stage only.

### 7.4 Shared settlement (`settlePayment`)

`completePayment`, `recordCashPayment`, and `settleViaUpiQr` all go through the private `settlePayment` (methods `CASH | WALLET | UPI_QR | ADMIN_CASH`). It claims `PAYMENT → COMPLETED` with a guarded `updateMany` **inside** the Serializable transaction (409 if already settled), so a QR webhook, provider cash-collect, and admin cash can't double-settle. After commit it closes every other open QR for the complaint (awaited, best-effort) and emits `complaint:payment_received` to the provider and watchtower (previously radix listened for this event but nothing sent it). The provider's "Job Closed" notification now states `laborTotal` (it used to say the full total).

---

### 7.5 Customer pays from their Serwise wallet, in full or in part (added 2026-12-27)
The provider picks **Pay via Wallet** in radix, which shows a QR of `https://[dev.]serwise.co.in/app/pay/<complaintId>`. The customer scans it (in-app scanner or phone camera), the serwise app opens, and they choose how much to pay. The QR carries only the complaint id: paying needs the customer's own login.

- `POST /:id/pay-wallet` `{ amount, idempotencyKey }`: owner only, `PAYMENT` stage, max 2 decimals, up to min(wallet balance, remaining). `Complaint.walletPaidAmount` holds the running total and `WALLET_PAYMENT_RECEIVED` is logged. When nothing remains it settles the job. Repeating the same key returns the first result and never charges twice.
- Everything else works on the **remaining** amount (quote total − `walletPaidAmount`): the UPI QR, `complete-payment`, `record-cash`. The last two accept an optional `amount` (what the caller was shown) and return 409 if it no longer matches. A provider taking cash is debited only the cash they actually hold.
- A wallet payment closes any open UPI QR for the old amount. It is refused (409) while a UPI payment on that QR is processing.
- Cancelling the job (`PATCH /:id/stage` → `REJECTED`) returns the wallet part to the customer (ledger source `REFUND`). Deleting a part-paid job returns 409: cancel it first.
- `GET /:id/payment-status` is what both apps poll. `state`: `WAITING`, `PROCESSING` (UPI payment made, not confirmed), `DECLINED` (last UPI attempt failed, `failedPaymentId`), `UNAPPLIED` (money captured but not applied to the job: nobody should collect again), `PAID`, `CLOSED` (cancelled), `NOT_DUE`. While a QR is open it asks Razorpay for that QR's payments, so a missed webhook is picked up here. Providers get only `walletAvailable`, never the balance.
- Realtime to the provider: `complaint:wallet_payment` `{ complaint, amount, remaining }`, `complaint:payment_declined` `{ complaint, failedPaymentId }`.

**Deploy order:** apply migration `20261227120000_complaint_wallet_payment`, deploy nexus, then release the apps. Subscribe the Razorpay webhook to `payment.failed` as well (without it, a failed UPI attempt is found by polling only).

## 8. Entry QR (10-minute physical entry token)

`generateEntryQr` (customer, `ENTRANCE`/`QR_VALIDATED` only) — `randomUUID()` token, 10-min expiry (`QR_EXPIRY_MINUTES`, `service.ts:95`). `validateEntryQr` (assigned provider, `ENTRANCE` only) — exact token match + not expired, success clears the token and advances to `QR_VALIDATED`. `requestEntranceScan` (assigned provider) — regenerates the token if missing/expired, notifies the customer to show it; a no-op nudge otherwise.

Expired/wrong-token failures are both plain 400s with distinct messages (`"Invalid QR token"` vs `"...has expired. Ask the customer to regenerate."`) — no auto-refresh on validate, the customer or provider must explicitly request a new one.

---

## 9. Reopen

`POST /:id/reopen` (customer or admin via `asAdmin`), only from `COMPLETED`/`REJECTED`. Creates a **new** `Complaint` row with `parentId` pointing at the original, fresh `stage: ENTRANCE`, copies device/deviceKey, defaults title/notes/address from the original unless overridden. **No cap on chain depth** — a complaint can be reopened indefinitely (not fixed; a judgment call left open, see §11).

### 9.1 WhatsApp nudge (added 2026-10-05)

`POST /:id/whatsapp-nudge` (ADMIN only, driven by watchtower's "Nudge on WhatsApp" button in the ticket table + detail panel). Sends the customer a fixed "Service Ticket Raised - #<last 5 of id> … track in the app + Play Store link" text. Refuses `COMPLETED`/`REJECTED` complaints (400). Unlike Telegram it **throws** on failure because it's an explicit admin action. Writes a `WHATSAPP_NUDGE_SENT` `ComplaintLog` row on success.

**How it sends, on Vercel, without the official API:** `WhatsAppService` embeds **Baileys** (the WhatsApp Web linked-device engine Evolution API is built on) instead of calling a separate always-on Evolution server — Vercel can't host one. Each send: take the `__send_lock__` lease row (only one connection per linked device may be open; concurrent sends wait up to 20s, else 429), load the session from `WhatsAppAuthKey`, connect (≤25s), `onWhatsApp` check (404 if the number isn't on WhatsApp), send, wait 2s, disconnect, **flush every queued key write** (an unsaved signal key corrupts the session), release the lock. Baileys is ESM-only and loaded via a real dynamic `import()` from nexus's CommonJS build.

**Connecting the sender number (watchtower header, `src/routes/whatsapp.route.ts`, ADMIN):** `GET /whatsapp/status` → `{ connected, number, pairing, lastError }` read straight from the DB (no WhatsApp connection). `POST /whatsapp/pair { phone }` returns an 8-char code immediately and keeps the WhatsApp socket open in the background via `waitUntil` (`@vercel/functions`) for up to 2 min while the admin types it on the phone (Linked devices → "Link with phone number instead"); progress lives in the `__pair_state__` row and watchtower polls `/status`. `POST /whatsapp/logout` unlinks the device from the phone and clears the session. Each environment's DB has its own linked number, so dev and prod watchtower manage theirs independently (the same number may be linked in both). If a send finds the device was unlinked from the phone, nexus clears the session so watchtower shows "Connect" again. The phone must open WhatsApp at least every ~14 days or WhatsApp unlinks its devices.

**Vercel duration:** the background link needs ~2.5 min in one invocation — relies on the nexus project's Fluid compute default (300s max). The legacy `builds` config in `vercel.json` can't set `maxDuration` itself.

**Risks:** unofficial protocol — WhatsApp can ban numbers that send unsolicited bulk messages; use a dedicated business number. Connect-per-send is ~5–10s per nudge.

---

## 10. Error Handling & Message Catalog

Fully `ApiError`/`ApiResponse` — no raw `Error` throws anywhere in this module (unlike auth's original state). All 9 Zod-validated endpoints go through `describeZodError` (`src/utils/zodError.ts`, shared with the device module) — **fixed 2026-09-12**: this used to return a generic `"Validation failed"` with the raw Zod issue array as `data`; now it surfaces the first failing field and a human reason as the primary `message`, e.g. `"stage: Please select a valid stage"`.

Several schema fields had **no custom message at all** before this pass and would have shown raw Zod internals (`"Invalid option: expected one of \"CASH\"|\"WALLET\""`) even after the `describeZodError` fix — these got real messages added directly in `complaint.types.ts`:

| Field | Schema | Message |
|---|---|---|
| `stage` | `UpdateStageSchema` | "Please select a valid stage" |
| `method` | `CompletePaymentSchema` | "Please choose a payment method: CASH or WALLET" |
| `approved` | `RespondToQuoteSchema` | "Please specify whether the quote is approved" |
| `title` (max length) | `CreateComplaintSchema`, `ReopenComplaintSchema` | "Title must be 200 characters or fewer" |
| `deviceIds` (empty array) | `CreateComplaintSchema` | "At least one device is required" |
| `addressId` | `ReopenComplaintSchema` | "Invalid address ID" (previously no message on this one specifically) |
| `items[].name/unitPrice/quantity` | `AddQuoteSchema` | "Item name is required" / "Unit price cannot be negative" / "Quantity must be at least 1" |

**If you add a new Zod field to any schema in `complaint.types.ts`, give it a real message** (`.min()`, `.max()`, `.uuid()`, `z.enum([...], 'message')`, `z.boolean({ error: 'message' })`, `z.nativeEnum(Enum, { error: 'message' })`) — the pattern of "it'll get caught by describeZodError anyway" only produces a *specific* message, not a *friendly* one, if the schema itself never had one to surface.

---

## 11. Known Gaps / Remaining Work

### 11.1 Basic
- [ ] **No cap on reopen chain depth.** A complaint can be reopened indefinitely (COMPLETED → new ENTRANCE → ... → COMPLETED → reopen → ...). Explicitly left as a judgment call, not fixed — decide if a business rule (e.g. max N reopens, or block reopening a complaint that already has an open child) is wanted.
- [ ] **No rate limiting** on any endpoint — same known gap as every other module.

### 11.2 Advanced
- [ ] **`Complaint.deviceId` is never verified against `Complaint.userId`.** Flagged from the device module review and still true here — if a complaint's `deviceId` could ever point at a device belonging to someone other than `Complaint.userId`, nothing in this module catches it. `linkDevice` correctly re-validates ownership against the complaint's customer; `createComplaint` correctly validates against the creator; but there's no invariant check elsewhere (e.g. a data-integrity job) that would catch a device getting reassigned to a different owner after being linked.
- [ ] **No session/idempotency key on mutation endpoints** — a double-tap on `complete-payment` or `accept` relies entirely on the stage guard (e.g. "must be in PAYMENT") to reject the second call, not an explicit idempotency mechanism. Works today because stage transitions are one-directional, but worth knowing if any endpoint's guard is ever loosened.
- [x] ~~`autoAssignProvider`'s matching is "fewest active complaints," nothing more~~ — replaced 2026-12-07 by duty + distance + jobs-per-day-worked ranking (§5.1).

### 11.3 Assignment (updated 2026-12-07) + quote CMS-snapshot (added 2026-09-13)
- [ ] **After hours, "online" means radix in the foreground.** A provider who backgrounds the app with an offer showing still gets the push and the 5-minute expiry; an ignored offer then counts as a miss. Android's keep-alive service does not count as online.
- [ ] **Pool dispatch is coalesced per instance only.** Two Vercel instances (e.g. the scheduler call and a provider going on duty) can still match at the same time. `onlyIfUnassigned` stops a double assignment of one complaint, and `hasPendingOffer` narrows the window for one provider getting two offers, but does not close it.
- [ ] **The sweep needs a scheduler on Vercel** — decided 2026-12-14: cron-job.org, setup in `docs/assignment-sweep-cron.md` (secrets in Remote Config `PROD_/DEV_CRON_SECRET` + local `.env.prod`/`.env.dev`; Vercel env `CRON_SECRET` set on `nexus` + `nexus-dev`). Remaining: deploy, then create the cron-job.org jobs. Nothing expires offers or re-offers waiting complaints in production until something calls `/jobs/assignment-sweep` every minute with `CRON_SECRET` set (Vercel Cron needs a paid plan for per-minute schedules; otherwise an external scheduler). Going on duty still dispatches waiting complaints without it.
- [ ] **Overlapping sweeps across instances aren't locked.** The per-instance `running` flag stops one process overlapping itself; two Vercel instances can still run at once. Every write is guarded (no double assignment), so the cost is redundant work only.
- [x] ~~**Native ringer with the app killed.**~~ Fixed 2026-12-20: the silent `complaint_offer_closed` push reaches radix's native receiver with the app killed (§5.4). Still needs the radix native build that handles it.
- [ ] **One FCM token per provider.** `registerDeviceToken` deletes the provider's other radix tokens, so only the most recently opened phone gets offers. Radix re-registers on resume (every 6 h), so the phone in use wins back within that window. Decide whether providers may use two phones.
- [ ] **Provider location quality.** Range matching uses `currentAddress` coordinates; an address typed by hand in watchtower (not picked from autocomplete) has none and falls back to city-name matching. A provider with no current address at all is never auto-offered complaints that have a location.
- [ ] **No server-side TIMED_OUT funnel event for an expired offer** — the expiry is on `ComplaintLog` (`ASSIGNMENT_OFFER_EXPIRED`) only, to avoid colliding with the device-reported `TIMED_OUT` (one row per push + event).
- [ ] **CMS lookup fallback on a deleted/renamed part silently keeps the client's value.** If `fetchPartByDocumentId` 404s (the part was removed/unpublished between the client reading it and submitting), `addQuote` falls back to the client-submitted `name`/`unitPrice` instead of erroring — trades a hard failure for quietly weakening the "server always resolves the true price" guarantee in that one edge case.
- [ ] **No automated test coverage** for `assignProvider`'s business-hours branch, `claimPendingAssignments`, `reassignExpiredPendingAssignments`, `ComplaintLog` writes, or the CMS price-snapshot/`priceOverridden` logic in `addQuote` — everything in §5.1 and §6.1-6.5 was verified by manual code review only, not by a test file. `provider-assignment.test.ts` still passes because none of its assertions depend on time-of-day or exercise the new fields.

---

## 12. Testing

### 12.1 Infrastructure
Same `nexus_test` local Postgres DB and Jest/Supertest harness as auth and device (see `authentication.md` §9). `resetAllTestTables()` (`src/tests/dbHelpers.ts`) was extended to also clean `Quote` and `ProviderProfile` (in FK-safe order) since complaint tests touch both; aliased as `resetComplaintTables` for readability at call sites.

`src/tests/complaint/fixtures.ts` — re-exports `createUser`/`createAddressFor`/`VALID_METADATA` from the device module's fixtures (no duplication), adds `createDeviceFor`, `createProviderWithSkills` (creates a `ProviderProfile` with given `DeviceType[]` skills — needed for `autoAssignProvider` matching tests), and `createComplaintFor` (direct Prisma insert with stage/provider/quote overrides, bypassing the API for fast test setup).

Realtime/Notification/Telegram services are mocked in every complaint test file (same convention as auth/device) — real pushes, DB notification rows, and Telegram calls never happen in tests.

### 12.2 Test files (192 tests total across the whole nexus suite as of last run; complaint-specific tests are in these 7 files)

| File | Covers |
|---|---|
| `create-complaint.test.ts` | Happy path (with/without device), address/device ownership 404s, validation, ADMIN `customerId` requirement, the multi-device atomic-transaction fix, role gate |
| `stage-transitions.test.ts` | Legal/illegal transitions, the `APPROVAL→ESTIMATION` non-transition, the `updateStage` ownership fix, ADMIN bypass, `REJECTED` metadata recording, role gate, the curated `stage` message |
| `provider-assignment.test.ts` | `assign`/`accept`/`reject-assignment`, the reassign-after-reject fix (verified via a short wait on the fire-and-forget task), the "no eligible provider left" case |
| `simulator/scenarios.test.ts` | §5.1 end to end: every simulator scenario (`nexus/simulator/scenarios/**/*.yaml`, 41 at 2026-12-19) run on simulated time — see `simulator/README.md`, `docs/testing/assignment-test-plan.md` |
| `assignment-algorithm.test.ts` | §5.1 (46 tests): push hours (IST bounds + wrap, closed app offered in hours, online-only after hours, stale heartbeat, heartbeat dispatches the pool, heartbeat endpoint validation/roles); pool release time, `matchPool` (keep best / re-route / never drop older), dispatch beating greedy, `providers-busy` without alert, decliner skipped this round then re-offered after release (once a day), no release for a fresh decline, earlier decliner ranked last; duty on/off/idempotency/admin/inactive, distance + city filter, open-job cap, one unanswered offer, jobs-per-day ranking + the doc's worked example, offer deadline/expiry/re-offer, auto off-duty after 3 misses, accept-after-expiry, withdraw on off-duty, waiting alert once, backlog spread, sweep endpoint auth |
| `quote-and-payment.test.ts` | Quote submission + stage-guard, approve/reject responses (incl. zero-amount skip-to-COMPLETED), the WALLET balance-verification fix (sufficient/insufficient/no-wallet), CASH baseline, the curated `approved`/`method` messages |
| `entry-qr.test.ts` | Generate/validate/request-scan, expiry, wrong token, stage guards, ownership |
| `device-link-reopen.test.ts` | `linkDevice` ownership (provider/customer/admin paths), the reopen-triggers-auto-assign fix, reopen stage guard |
| `read-delete.test.ts` | `getById`/`myComplaints`/`assignedComplaints`/admin `listComplaints`/`deleteComplaint`, the 403→404 standardization |
| `notification-events.test.ts` | §5.3: per-step dedup, complaint-only events matched to the assignment push, foreign-notification rejection, token endpoint scoping, client ACCEPTED refused + server-recorded ACCEPTED with `cta`, admin funnel/outcome filter/token stripping/role gate |

### 12.3 What's not covered
- No load/concurrency test for two simultaneous `complete-payment` calls on the same complaint (the `Serializable` isolation should prevent a double-charge, but this isn't explicitly tested).
- No test for the reopen-chain-depth non-limit (there's nothing to test — it's simply unbounded).
- No test against a real Strapi/Razorpay/Telegram integration — all mocked, consistent with every other module.

---

## 13. File Map

```
src/routes/complaint.route.ts           — route definitions + Swagger JSDoc (stage-transition doc fixed 2026-09-12)
src/controllers/complaint.controller.ts — HTTP layer, Zod validation via describeZodError
src/services/complaint.service.ts       — all business logic: state machine, assignment, quotes, payment, QR, reopen,
                                           business-hours deferral (§5.1), CMS price snapshot (§6.2), audit log (§6.5)
src/services/wallet.service.ts          — debitCustomerForComplaintPayment (added 2026-09-12), creditProviderEarnings
src/services/strapi.service.ts          — fetchPartByDocumentId, used by addQuote's CMS price snapshot (§6.2)
src/services/realtime.service.ts        — emitProviderAssigned's notifyProvider gate (§5.1); emitToAdmin watchtower mirror (§14, 2026-10-06)
src/jobs/assignmentSweep.ts             — runAssignmentSweep + 1-minute setInterval (§5.1)
src/services/assignment-ranking.service.ts — eligibility + ranking (§5.1)
src/services/provider-duty.service.ts   — duty switch, sessions, missed offers (§5.1)
src/routes/jobs.route.ts                — /jobs/assignment-sweep (CRON_SECRET)
src/utils/background.ts                 — tracked fire-and-forget (emit) + flushBackgroundTasks for tests
src/types/complaint.types.ts            — Zod schemas (all fields now have user-facing messages) + input/body types
src/utils/zodError.ts                   — describeZodError, shared with device.service.ts
prisma/schema.prisma                    — Complaint / Quote / ComplaintLog (§6.5) models
docs/complaint.md                       — this file
src/tests/complaint/*.test.ts           — test suites (see §12.2 — does NOT yet cover §5.1/§6.1-6.5, see §11.3)
src/tests/complaint/fixtures.ts         — complaint-specific test fixtures
src/tests/dbHelpers.ts                  — resetAllTestTables, extended for Quote/ProviderProfile/ComplaintLog
```

---

## 14. Change Log

- **2026-12-27** — Customers can pay a finished job from their Serwise wallet, in full or in part (§7.5):
  - New `GET /:id/payment-status`, `POST /:id/pay-wallet`, column `Complaint.walletPaidAmount`, log event `WALLET_PAYMENT_RECEIVED`, events `complaint:wallet_payment` and `complaint:payment_declined`. Manual migration.
  - UPI QR, cash and admin-recorded cash all collect what remains, not the full quote. Cancelling refunds the wallet part.
  - Tests: `e2e/tests/api/complaint-wallet-payment.spec.ts`.

- **2026-12-20** — Job-offer notification lifecycle fixes (§5.4; radix needs a new **native** build for the Android parts, JS parts can go by OTA):
  - The offer push carries `offerExpiresAt` (epoch ms) and an FCM TTL equal to the time left (`ttlSeconds` → `android.ttl` / `apns-expiration`); before, FCM could hold it up to 4 weeks and a dozing phone rang for a dead offer. Data-only pushes now also carry an `apns` alert, so iOS shows offers at all (before: a silent content-available push).
  - New silent push `complaint_offer_closed` (`NotificationService.sendSilentData`, no `Notification` row) whenever an unanswered offer ends without the provider: expired, withdrawn (off duty), reassigned, force-assigned to the same provider, complaint cancelled (`PATCH /:id/stage` → `REJECTED`, which now also sends `complaint:unassigned`) or deleted. Closes the Known Gap "Native ringer with the app killed".
  - `acceptAssignment` / `rejectAssignment` refuse `COMPLETED` / `REJECTED` complaints (409 `"This job is no longer available"`) — a provider could accept a job cancelled while it was ringing.
  - `GET /assignment/pending` (`claimPendingAssignments`) also returns live unanswered offers, so radix re-shows a missed offer on every app open.
  - Action token lifetime = max(15 min, offer timeout + 5 min) — was a fixed 15 min, shorter than the offer if the timeout is raised.
  - Tests: `offer-notifications.test.ts` (10).

- **2026-12-19** — Assignment simulator + test plan, and a waiting-reason fix:
  - New `nexus/simulator/` (`yarn sim`): runs YAML scenarios through the real assignment code on a simulated clock and a local `nexus_sim` DB (push/realtime/Telegram recorded, not sent). 41 predefined cases (A–H), also run by Jest (`src/tests/simulator/scenarios.test.ts`). Guide `simulator/README.md`; plan `docs/testing/assignment-test-plan.md`; generated catalog `docs/testing/assignment-test-cases.md` (`yarn sim:catalog`).
  - Fix found by case A-05: an eligible provider holding another unanswered offer was dropped from the snapshot, so the complaint waited as `no-provider` and admins got a Telegram alert (one per extra complaint in a burst). The snapshot now keeps busy providers flagged; both `autoAssignProvider` and the pool record `providers-busy` (no alert) in that case.
- **2026-12-19** — Address rules on complaint creation and reopen (see `device.md` change log, same date): both lock the address row before checking it; reopen returns 409 `ADDRESS_ARCHIVED` for an archived address; a paid booking whose address was archived during payment is still created, flagged in its notes.

- **2026-12-19** — Closed complaints keep their address (migration `20261219120000_address_archive_transfer`):
  - New `Complaint.addressSnapshot` (Json). When a complaint's stage becomes `COMPLETED` or `REJECTED`, the `Complaint_freeze_address` database trigger copies the address fields into it, once. A trigger rather than service code because five paths close a complaint (cancel via `PATCH /:id/stage`, quote rejected, zero-amount quote approved, advance `PAYMENT → COMPLETED`, payment settlement).
  - On read, the Prisma query extension in `prisma.service.ts` puts the frozen values into the complaint's `address` object (same shape, same `id`), so editing an address no longer rewrites finished jobs. Open complaints still follow edits. Since the 2026-12-19 gaps fix this also covers complaints nested inside any other model's query.
  - The migration backfills every already-closed complaint with the address as it is today; earlier edits can't be recovered.
  - **Test DB:** `nexus_test` is built with `prisma db push`, which skips triggers. Install the trigger there once with the "Frozen address" part of the migration SQL (`prisma db execute`), or `address-snapshot.test.ts` fails.

- **2026-12-14** — Lifecycle review fixes (complaint.service.ts, strapi.service.ts):
  - `PATCH /:id/stage` now only cancels (→ `REJECTED`), plus ADMIN's `ENTRANCE → QR_VALIDATED` QR skip. Every other forward step must go through its own endpoint — it used to allow `PAYMENT → COMPLETED` with no settlement (no cash offset, open UPI QRs still payable), `APPROVAL → IN_PROGRESS` without the customer's approval, and `ESTIMATION → APPROVAL` with no quote (stuck). Write is guarded on the read stage (409).
  - `linkDevice` refuses COMPLETED/REJECTED complaints and no longer writes back the stage it read (that could revert a just-settled job to PAYMENT and let it be settled twice). `QR_VALIDATED → ESTIMATION` is a guarded write and now logs `STAGE_CHANGED`.
  - `respondToQuote` claims `APPROVAL` + `PENDING` quote with a guarded write in one transaction (409) — a response racing a cancellation no longer resurrects the job, and a double approve can't record work history twice.
  - `addQuote` (first submission) moves the stage with a guarded write together with the quote upsert, so it can't revive a REJECTED complaint.
  - `addQuote` with `priceOverridden` 400s when the price is below the resolved labour (a CASH job would otherwise pay the provider more than the customer paid).
  - `validateEntryQr` requires `providerAccepted` — scanning in an un-accepted offer took it out of reach of the expiry sweep / duty withdrawal.
  - `reopenComplaint` checks a new `addressId` belongs to the customer.
  - `/parts?deviceType=` matches case-insensitively (radix sent `AIR_CONDITIONER`, CMS keys are `air_conditioner`).
  - Radix: list maps `IN_PROGRESS`; popup label/action follow the real stage; "Accept Job" for un-accepted offers; ApplianceSelect hides already-linked units and Continue advances even when every unit was pre-linked (reopen); listens for `complaint:payment_received`/`payment_failed` (was never-emitted `payment_done`); ApprovedQuote no longer offers "Task Complete" on a completed ₹0 job. Serwise: `IN_PROGRESS` stage handled (was falling back to the Entrance screen with an unusable QR button), reject sends reasons + confirms, detail polls every 10 s while open, expired entry QR can be regenerated, list refreshes on focus.
- **2026-12-14** — Push hours + online-only offers (design doc §3.6, migration `20261214130000_provider_last_seen`, manual): `ProviderProfile.lastSeenAt`, `POST /me/heartbeat`, config `ASSIGNMENT_PUSH_HOURS_START_IST` (9) / `ASSIGNMENT_PUSH_HOURS_END_IST` (17) / `ASSIGNMENT_ONLINE_WINDOW_SECONDS` (150); pool release default moved 8 → 9 to start with the push hours. Radix: `useOnlineHeartbeat` in `RootStack`. 6 new tests (334 pass).
- **2026-12-14** — Assignment pool + daily release (`docs/complaint-assignment-algorithm.md` §7, migration `20261214120000_assignment_rounds`, manual on dev then prod, after `20261207120000`):
  - `Complaint.assignmentRound` / `assignmentRoundStartedAt`, `ComplaintRejection.round`, log event `ASSIGNMENT_ROUND_STARTED`. A decline/miss/withdraw now excludes the provider for the current round only (was: forever), so a complaint every nearby provider declined no longer sits until the 7-day cutoff.
  - Sweep step `startNewAssignmentRounds`: at `ASSIGNMENT_POOL_RELEASE_HOUR_IST` (default 8, moved to 9 the same day) pooled complaints with a decliner start a new round; earlier decliners are eligible again, ranked last.
  - `dispatchUnassignedComplaints` is now a pool matching (`matchPool`) over one provider snapshot instead of oldest-first one at a time; ranking split into `loadProviderSnapshot` + pure `rankForComplaint`.
  - `ASSIGNMENT_WAITING` carries `reason`; the Telegram alert fires only for `no-provider`.
  - New config keys: `ASSIGNMENT_POOL_RELEASE_HOUR_IST`, `ASSIGNMENT_POOL_MIN_ROUND_MINUTES`. Tests: 10 new (39 in the file), 328 pass.
- **2026-12-07** — Assignment Phase 1 (`docs/complaint-assignment-algorithm.md`, migration `20261207120000_provider_duty_assignment`, manual on dev then prod):
  - Removed the 9am-6pm business hours. New provider **duty switch** (`ProviderProfile.isOnDuty`/`dutyChangedAt`/`consecutiveMissedOffers`, `ProviderDutySession`, `DutyActor`), endpoints `GET|PATCH /me/duty`, `GET|PATCH /user/providers/:id/duty`. The migration puts every active provider on duty with an open session and gives open un-accepted `ENTRANCE` offers a 5-minute deadline.
  - `autoAssignProvider` rewritten: on duty + skill + 15 km / same city + open-job cap + one unanswered offer; ranked by jobs per day worked (7d) → open jobs → oldest last job → distance. `Complaint.waitingSince` + `ASSIGNMENT_WAITING` (one Telegram alert per waiting spell).
  - Every offer expires after 5 minutes (`assignmentDeadline`); new 1-minute sweep (`runAssignmentSweep`) + `/jobs/assignment-sweep` for Vercel. 3 missed offers in a row → auto off duty. New log events `ASSIGNMENT_OFFER_EXPIRED`, `ASSIGNMENT_OFFER_WITHDRAWN`, `ASSIGNMENT_WAITING`.
  - Accept/reject are now guarded writes (409 if the offer moved on). `/me/self` and admin provider reads include `isOnDuty`.
  - New config keys (all optional): `ASSIGNMENT_MAX_DISTANCE_KM`, `ASSIGNMENT_MAX_OPEN_JOBS`, `ASSIGNMENT_OFFER_TIMEOUT_MINUTES`, `ASSIGNMENT_WORKLOAD_WINDOW_DAYS`, `ASSIGNMENT_MISSED_OFFERS_BEFORE_OFF_DUTY`, `ASSIGNMENT_WAITING_MAX_AGE_DAYS`, `CRON_SECRET`.
  - Tests: `assignment-algorithm.test.ts` (29); fixtures create providers on duty; the test reset now waits for background tasks (`flushBackgroundTasks`). 318 tests pass.

- **2026-11-27** — Schema hardening (migration `20261127120000_schema_hardening`, manual on dev then prod):
  - `Complaint.rejectedProviderIds[]` is replaced by the `ComplaintRejection` table (`complaintId`, `providerId` → `User`, unique per pair). `rejectAssignment` upserts a row, the assignment-deadline sweep writes one inside the same transaction as its guarded `updateMany`, and auto-assign excludes every rejecting provider. Complaint reads return `rejections: [{ providerId, createdAt }]` instead of `rejectedProviderIds`. Existing array entries were migrated (duplicates collapsed; the complaint's `updatedAt` is used as the timestamp since the array kept none).
  - `ComplaintLog.event` is now the `ComplaintLogEvent` enum. `ComplaintLog` is append-only: `isDeleted`/`updatedAt` were dropped and a database trigger rejects UPDATE.
  - `Quote.totalAmount` is `Decimal(12,2)`; quote/payment code works in `Decimal` via `@/utils/money` and API responses still return numbers.
  - `ComplaintLog.actorId` and `Complaint.rejectedBy` stay plain strings: watchtower admin actions are recorded as `"watchtower-admin"`, which is not a `User` row.

- **2026-11-25** — Job-offer notification tracking (§5.3): new `NotificationEvent` model + migration `20261125120000_add_notification_event`, `/notification-events` routes, ACCEPTED/REJECTED recorded inline in `acceptAssignment`/`rejectAssignment` (optional `surface` body), radix JS + native reporters, watchtower `/notifications` page plus "Notification events" on tickets, customers and providers. The test DB reset now clears `NotificationEvent` and `Notification` first.

- **2026-11-08** — Fixes from the payment e2e suite (`e2e/`, `PAYMENT_AUDIT_TODO.md` §E):
  - `settlePayment`'s Serializable transaction is retried on a serialization conflict (P2034, `utils/serializableRetry.ts`). Before, a concurrent write to the complaint made a paid UPI QR permanently FAILED (E2). A retry that loses the stage claim gets the normal "already been paid" 409, which is also what a second admin recording cash now sees.
  - `addQuote` `priceOverridden`: a part the CMS can't load now returns 502 instead of saving ₹0 provider labour (E11). `AddQuoteSchema` limits `unitPrice`/`labour` to 2 decimals, and the quote total is rounded to whole paise (E10).
  - The online ₹185 booking fee's audit ledger row now uses `recordCustomerComplaintPayment`, which creates a missing wallet. Once the complaints exist, nothing can mark the order FAILED (E4). `resolveOrder` refuses an unknown `deviceKey` (or one with no device group) before payment (E5).

- **2026-11-03** — Money hardening (see `PAYMENT_AUDIT_TODO.md` at the repo root):
  - `PATCH /:id/complete-payment` (provider) accepts `CASH` only. `WALLET` debited the customer's wallet on the provider's say-so with no customer action. `settlePayment` still supports `WALLET` internally for a future customer-confirmed flow.
  - `addQuote`: custom items (no `partId`) and `priceOverridden` are admin-only (403 for a provider). They set the price, and a custom item also sets the provider's own labour cut. A catalogue part the CMS can't resolve now fails with 502 instead of silently trusting the client's `unitPrice`.
  - A UPI QR payment that can't be applied now emits `complaint:payment_failed` to the provider (and watchtower), so radix stops waiting instead of the provider collecting cash on top.
  - Tests: provider custom-item/override 403s; the four provider-WALLET tests replaced by one rejection test.

- **2026-10-15** — Job-assignment push (`assignmentPushDetails`) now sends `address` via `formatDisplayAddress` (houseNo + the full map-resolved `addressLineOne` when present, else assembled parts incl. pincode) plus `latitude`/`longitude`. Radix's NewJobPopup and native floating card open Maps at that pin instead of text-searching the address.

- **2026-10-12** — `record-cash` takes `collectedBy: COMPANY | PROVIDER` (default COMPANY, so old callers are unchanged). PROVIDER is for "the provider took cash on-site but never pressed Cash Collect": it settles as method `CASH`, the same as the provider's own action (labour credit + full-amount offset debit, customer ledger untouched), with the admin as the logged actor and `collectedBy` in the log metadata. Watchtower's Record Cash Payment popup gained an "Office / Provider" choice. 2 new tests (116 total in the complaint suite). §7.3 below still describes only the COMPANY case.

- **2026-10-09** — `PATCH /:id/complete-service` now also accepts ADMIN (on the assigned provider's behalf, ownership filter skipped, logged `actorRole: ADMIN`). The write is now a guarded `updateMany` on `stage: IN_PROGRESS` (409 if provider and admin race). Watchtower: "Mark Work Completed" button (`MarkWorkCompleted.tsx`), IN_PROGRESS tickets only. 2 new tests (114 total in the complaint suite).

- **2026-10-09** — Payment collection: Razorpay fixed-amount UPI QR for radix (§7.2, `qr_code.credited` webhook), admin-recorded cash from watchtower (§7.3), shared `settlePayment` with an in-transaction stage claim (§7.4), `complaint:payment_received` now actually emitted. 7 new tests in `quote-and-payment.test.ts` (112 total in the complaint suite). **Ops:** enable the `qr_code.credited` event on the Razorpay webhook, and confirm QR Codes is activated on the live account. Known gap: if the customer pays the QR in the instant between a cash settlement committing and its QR close, the payment lands on Telegram for a manual refund. It is not auto-refunded.

- **2026-10-08** — Force assignment (§5.2): `assignProvider` `force` flag (accepted on the provider's behalf, no popup/deferral); `rejectAssignment` now rejects (409) an already-accepted job. 2 new tests in `provider-assignment.test.ts` (105 total).

- **2026-10-08** — Admin can edit a pending quote (§6.7): `addQuote` accepts `APPROVAL` + `PENDING` for ADMIN only, guarded write, new `QUOTE_UPDATED` log event, "Quote Updated" customer notification, `emitQuoteAdded(complaint, revised)`. 3 new tests in `quote-and-payment.test.ts` (103 total in the complaint suite).

- **2026-10-06** — Watchtower live feed. `RealtimeService.emitToAdmin` broadcasts every complaint/payment/provider-account event once to `admin:{SUPABASE_ADMIN_CHANNEL}` (new optional env; unset disables it). Complaint emitters now call private `deliverToUser`/`deliverToProvider` plus a single `emitToAdmin`, so an event sent to both parties reaches watchtower once; the public `emitToUser`/`emitToProvider` mirror automatically with a `target: { role, id }` field. Not mirrored: `complaint:qr_scan_requested` (carries the customer's entry token) and `complaint:unassigned` (covered by `complaint:provider_assigned`). `complaint:updated` now reaches watchtower even with no provider assigned; `provider_accepted`/`provider_rejected` now reach it at all (previously customer-only). Watchtower side: `src/components/RealtimeFeed.tsx`.

- **2026-10-05** — Added `POST /complaint/:id/whatsapp-nudge` (§9.1): admin-triggered WhatsApp message sent in-process via Baileys (runs on Vercel; replaces the first draft that called an external Evolution Go server), new `WhatsAppService` + `WhatsAppAuthStore`, `WhatsAppAuthKey` model (migration `20261005000000_add_whatsapp_auth_key`), `/whatsapp/status|pair|logout` endpoints so the number is connected/switched from watchtower's tickets header (no CLI), `WHATSAPP_NUDGE_SENT` log event. No tests yet; no rate limit (an admin can nudge the same customer repeatedly).

- **2026-09-27** — Provider payout now reflects labour, not the full quote total (§6.6, §7.1). `completePayment` credits the provider only their `laborTotal` (previously the full `totalAmount` for both methods); `CASH` additionally debits the full amount back out — but only when the quote has a genuine per-item `labour` split (`hasExplicitSplit`), so a pre-existing quote with no stored labour data is completely unaffected (same net full-credit result as before). Added `WalletService.debitProviderForCashCollected` (tx-composable, floor-check skipped via the existing `ORDER_PAYMENT` carve-out). `addQuote` now resolves a tier-aware labour value for catalogue items (`ComplaintService.resolveTierAwareLabour`, the first real consumer of `ProviderProfile.providerTierId`/`ServicePartTierPricing` outside watchtower's own pricing-table display) and requires an explicit `labour` (≤ `unitPrice`) for custom items. Watchtower's `AddQuoteForm` gained a "Provider's Labour" input for custom items.

- **2026-09-16** — `isWithinBusinessHours` (§5.1) now only enforces the 9am-6pm IST window in `NODE_ENV=production` — dev/local/test always allow the popup immediately, at any hour, so QA/demo on the `-dev` UAT environment isn't gated by the clock.

- **2026-09-13** — Business hours + quote/CMS/audit-log pass:
  - Added `assignmentPending`/`assignmentDeadline` to `Complaint`, gating the provider-facing job-assignment popup to 9am-6pm IST (§5.1). New `GET /complaint/assignment/pending` claims all deferred assignments for a provider in one call. New 5-minute sweep (`src/jobs/assignmentDeadlineSweep.ts`) reassigns unclaimed deferred assignments past their deadline, with a `updateMany`-guarded write closing a real race against a provider claiming their popup at the same instant.
  - Added `ComplaintLog` model + `logComplaintEvent` — a dated audit trail on every stage change, assignment, and quote event (§6.5), included on every complaint read via `COMPLAINT_INCLUDE.logs`.
  - `addQuote` now accepts ADMIN (previously PROVIDER-only) acting on the assigned provider's behalf (§6.1); catalogue-linked items (`partId` set) have their name/price re-resolved from the live CMS at submit time regardless of what the client sent, a permanent one-time snapshot immune to later CMS price edits (§6.2); `priceOverridden` lets an admin explicitly override that with a manual price for the "actual cost ran higher" case (§6.3).
  - `DeviceTypeGroup` gained a stable, auto-generated `key` slug — every external consumer (watchtower, radix, serwise) now references a group by `key`, never by its internal DB `id` (unrelated to the above, same session).
  - New known gaps recorded in §11.3 (no test coverage yet for any of the above, overlapping-sweep-tick risk, CMS-lookup-404 fallback, foreground-only pending-assignment triggering).

- **2026-09-12** — Initial hardening pass: fixed the multi-device partial-creation bug (now atomic), added real WALLET balance verification to `completePayment` (previously zero verification existed), fixed two instances of "notification promises auto-reassignment but never triggers it" (`rejectAssignment`, `reopenComplaint`), fixed a genuine authorization hole in `updateStage` (no ownership check at all), standardized 403→404 for all "not your complaint" cases, corrected the `APPROVAL→ESTIMATION` Swagger doc mismatch, extracted and applied `describeZodError` to all 9 validated endpoints, and added real user-facing messages to every previously-unmessaged Zod field. Wrote 76 tests (192 total across the suite), wrote this doc.
