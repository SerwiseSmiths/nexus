# Job-offer notifications: audit, fixes and plan

Date: 2026-12-20. Scope: the push and alert a provider gets when a complaint is offered to them (accept or reject), across nexus, the radix JS app and the radix Android native code.

## 1. How it works today

1. `ComplaintService.assignProvider` sets `assignmentDeadline = now + 5 min`. It then sends a realtime `complaint:assigned` event and a data-only FCM push (`event: complaint_assigned`) at the same time.
2. **App on screen:** JS shows `NewJobPopup` (from the socket event, or from `messaging().onMessage`). The queue drops the second copy.
3. **App in background or killed:** the native `JobAssignmentPushReceiver` starts `JobAssignmentRingerService`. That service plays a ringtone, shows a full-screen notification with Accept and View, and shows a floating card with Accept and Reject. The floating card calls nexus with the action token. If the native start fails, the JS fallback (`handleBackgroundMessage`, notifee) takes over.
4. When the offer is answered or ends: accept or reject goes to nexus. The sweep (`/jobs/assignment-sweep`) takes back offers whose deadline has passed and offers the job to the next provider.

## 2. Bugs found and fixed (this change)

| # | Where | Bug | Fix |
|---|---|---|---|
| 1 | radix native ringer | After the 45 s ring, `stopSelf()` deleted the notification. The offer stayed open for about 4 more minutes with **nothing on the phone**. The provider never knew, and the miss counted toward automatic off duty after 3 misses. | When the ring times out, a silent "Missed job offer — respond by HH:MM" notification stays. It removes itself at the deadline. JS fallback does the same. |
| 2 | nexus `/assignment/pending` | Returned only legacy rows (`assignmentPending`), which nothing sets any more. A missed offer never popped up again when the app was opened. | Also returns live, unanswered offers. Radix asks on every app open or resume. |
| 3 | radix JS + MainActivity | On a locked phone the full-screen intent opens the app by itself. JS then stopped the ringer and opened a **silent** popup, so the phone went quiet after 1–2 s. | When the app was opened by the alert's own intent, the popup rings (capped at 45 s). |
| 4 | nexus → radix | A taken-back offer (expired, provider off duty, reassigned) was only sent over realtime. With the app killed or the socket dead, the ringer kept ringing and Accept returned 409. This was already listed as a Known Gap. | New silent push `complaint_offer_closed`. The native receiver stops the alert **for that complaint only**. |
| 5 | nexus accept/reject | A complaint cancelled while the offer was ringing could still be **accepted**, and rejecting it re-ran auto-assignment. | Accept and reject return 409 for `COMPLETED` and `REJECTED`. Cancelling or deleting the complaint also closes the alert on the phone. |
| 6 | nexus push | No FCM TTL, so the default of 4 weeks applied. A phone in Doze could ring hours later for a dead offer. | TTL = time left on the offer, plus `offerExpiresAt` in the push. Native and JS skip a push that arrives late. |
| 7 | radix `NewJobPopup` | No close button. If Accept and Reject both failed (409 because the offer expired, was answered elsewhere or was reassigned), the popup **blocked the whole app until a restart**. It also showed for offers that had already expired. | The popup closes with a toast on 400/401/404/409, at the deadline, or if the fetched complaint is no longer an open offer. |
| 8 | radix JS | Tapping **any** complaint tray notification (for example the force-assigned "Job Assigned to You", or quote approved) opened the Accept/Reject popup for a job with nothing to accept. | Only real offers open the popup. Other complaint notifications open the job details. |
| 9 | radix JS | `init()` runs on every login and attached listeners each time, so logging out and back in doubled every popup and toast. A failed `onTokenRefresh` was dropped, so all later pushes went to a dead token. | Listeners are attached once. The token is re-sent on resume (every 6 h, or right away after a failure). |
| 10 | radix MainActivity | `setShowWhenLocked(true)` and `requestDismissKeyguard()` ran on **every** launch. The whole provider app showed over the lock screen. **This is a security problem.** | Only enabled for a job-alert launch, and turned off once the offer is answered or closed. |
| 11 | nexus push | iOS got a content-available-only push (silent and throttled), so iOS providers saw nothing. | Data-only pushes now carry an `apns` alert. Android is unchanged. |
| 12 | nexus | The action token always lasted 15 min. If the offer timeout is set above 15 min, the floating card's Accept fails on a live offer. | Lifetime = max(15 min, offer timeout + 5 min). |
| 13 | radix popup | The in-app ringtone looped forever. | Capped at 45 s. The popup stays up. |

Tests: nexus `src/tests/complaint/offer-notifications.test.ts` (10 new). Full suite: 442/442 pass. Radix: Kotlin compiles (`compileDevDebugKotlin`), and tsc and eslint report no new errors in the changed files. **These fixes have not been run on a device yet** (see §5).

## 3. Release order (backwards compatible)

1. **nexus first.** Older radix builds ignore `offerExpiresAt` and `complaint_offer_closed`: no toast, no popup. Old iOS builds start showing an alert, and tapping it opens the popup.
2. **radix JS by OTA.** Covers bugs 2, 3, 7, 8, 9 and 13, plus the JS side of 4.
3. **radix native build (Play Store).** Needed for 1, 4 (app killed), 6 (native skip) and 10. JS and native talk only through existing methods plus one extra JSON key, so any mix of old and new JS and native builds still works.

## 4. Plan for the ideal implementation (for you to review)

Ordered by impact. **P0 = check this now.**

### P0 — Operations checks (no code)
- [ ] **Is the assignment sweep actually running in production?** Without cron-job.org calling `/jobs/assignment-sweep` every minute, offers never expire, the "closed" push for an expired offer is never sent, and complaints stay stuck on one provider. The memory note from 2026-12-14 says the jobs were still to be created. Check it: in the nexus DB, `providerAccepted = false AND assignmentDeadline < now() - interval '10 min' AND stage = 'ENTRANCE'` should return 0 rows.
- [ ] Check that `FIREBASE_SERVICE_ACCOUNT_RADIX` is set on the production and dev nexus. If it is missing, nexus logs "Push Firebase service account not found for RADIX" and sends **no** pushes at all.
- [ ] Check the watchtower `/notifications` funnel for recent offers. Offers with no DELIVERED event point to token or FCM problems. DELIVERED without DISPLAYED points to the phone or OEM.

### P1 — Make delivery reliable on real phones
- [ ] **Android 14+ full-screen intent permission.** Google Play grants `USE_FULL_SCREEN_INTENT` by default only to calling and alarm apps. Without it, a locked phone shows a small heads-up instead of the full-screen card. Add a check with `NotificationManager.canUseFullScreenIntent()` and a prompt to `Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT` in `permissions.service.ts`, and report it in the DELIVERED event's meta.
- [ ] **Notification health check.** Before a provider can go on duty, and on the home screen, check: notifications allowed, `job-assignment` channel not muted or blocked, full-screen intent, overlay, battery-optimisation exemption, and the OEM autostart settings on Xiaomi, Oppo and Vivo (MIUI/ColorOS/FuntouchOS). Show a "fix this" card. Store the result on `ProviderProfile` (for example `pushHealth` JSON plus `lastTokenAt`) and show it in the watchtower provider drawer.
- [ ] **Server-side escalation.** If no DELIVERED event arrives within about 30–45 s of an offer, re-send once. If it is still silent, choose a fallback: a WhatsApp or SMS nudge (the Baileys sender already exists), or move the offer on early instead of waiting the full 5 min. The `NotificationEvent` funnel already has the data for this.
- [ ] **Re-ring once.** With a 5 min window and a 45 s ring, ring a second time at about the halfway point if the offer is still unanswered. Or shorten the offer to about 90 s, which fits Phase 2 (batches of 3).

### P2 — Correctness and product decisions
- [ ] **One FCM token per provider (decision needed).** Only the last-opened phone gets offers. If providers may use two phones, keep one token per device and send the push to all of them. The answering device then closes the others through the same `complaint_offer_closed` path.
- [ ] Offer pushes create a `Notification` row ("New Job Assigned") that stays in radix's Notifications screen after the offer has expired. Mark expired offers in the list or hide them.
- [ ] Set an FCM `collapseKey` / Android `tag` per complaint so a re-sent offer replaces the old one instead of stacking.
- [ ] **iOS policy (decision needed).** There is no native ringer on iOS. Either declare radix Android-only for providers, or invest in critical alerts (needs an Apple entitlement) or VoIP/CallKit.
- [ ] Remove the legacy `assignmentPending` path once no installed build depends on it.

### P3 — Testability and monitoring
- [ ] **A real test-push button.** Add a dev-only nexus endpoint plus a radix Settings button that sends a real offer push to yourself. Today's `triggerTestBackgroundNotification` only tests the JS fallback, not the native receiver, which is the main path.
- [ ] A watchtower alert for providers whose last N offers have no device events (likely a broken install, revoked permission or missing token).
- [ ] Use the existing simulator (`yarn sim`) to check offer-closed pushes per scenario.

## 5. Device test checklist (needs a dev build + a provider account)

Run on a physical Xiaomi/Oppo/Vivo phone if possible, plus a Pixel or emulator:

1. App open → offer → in-app popup rings ≤ 45 s → Accept → job details open.
2. App in background → offer → ringer, full-screen notification and floating card → Accept from the card (app stays closed) → toast "Job accepted".
3. App killed, phone locked → offer → screen turns on and rings → popup **keeps ringing** after the app opens (bug 3).
4. Let it ring out → "Missed job offer — respond by HH:MM" appears → tap it → popup → Accept works (bugs 1 and 2).
5. Let it ring out and wait for the deadline → the missed notification disappears by itself. The sweep moves the job on.
6. Offer ringing with the app killed → admin reassigns in watchtower → ringing stops within seconds (bug 4).
7. Offer ringing → admin cancels the complaint → ringing stops. An old Accept tap returns "no longer available" and the popup closes (bugs 5 and 7).
8. Phone offline for 6+ minutes during an offer → back online → **no** ring (bug 6).
9. Open the app from the launcher while the phone is locked: radix must **not** show over the lock screen (bug 10).
10. Log out → log in → one offer gives exactly one popup (bug 9).
