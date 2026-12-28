import { ComplaintLogEvent, ComplaintStage, DeviceApp, NotificationEventType, NotificationType, PaymentOrderStatus, PaymentProvider, Prisma, QuoteStatus, Role, WorkHistoryEvent } from '@prisma/client';
import type { Complaint, Quote } from '@prisma/client';
import { randomUUID } from 'crypto';
import jwt from 'jsonwebtoken';
import { config } from '@/configs';
import prisma from '@/services/prisma.service';
import { ApiError } from '@/utils/apiResponse';
import { logger } from '@/utils/logger';
import { runInBackground } from '@/utils/background';
import { describeZodError } from '@/utils/zodError';
import { withSerializableRetry } from '@/utils/serializableRetry';
import { money, toPaise, toRupees } from '@/utils/money';
import { RealtimeService } from '@/services/realtime.service';
import { NotificationService } from '@/services/notification.service';
import { NotificationEventService } from '@/services/notification-event.service';
import { TelegramService } from '@/services/telegram.service';
import { WhatsAppService } from '@/services/whatsapp.service';
import { WalletService } from '@/services/wallet.service';
import { RazorpayQrService } from '@/services/razorpay-qr.service';
import { StrapiService } from '@/services/strapi.service';
import { DeviceTypeGroupService } from '@/services/device-type-group.service';
import { AddressService } from '@/services/address.service';
import {
  AssignmentRankingService,
  getAssignmentSettings,
  isWithinPushHours,
  latestPoolRelease,
  eligibleFor,
  matchPool,
  type PoolEntry,
  type RankedCandidate,
} from '@/services/assignment-ranking.service';
import { DEVICE_KEY_TO_TYPE, DEVICE_META_VALIDATORS, type DeviceKey } from '@/types/device.types';
import type {
  CreateComplaintInput,
  UpdateStageInput,
  AssignProviderInput,
  AddQuoteInput,
  RespondToQuoteInput,
  LinkDeviceInput,
  ValidateQrInput,
  ReopenComplaintInput,
  CompletePaymentInput,
  RecordCashPaymentInput,
  PayFromWalletInput,
  PayFromWalletResult,
  SettleViaUpiQrInput,
  ComplaintPaymentQr,
  RequestedDevice,
  AssignmentRanking,
} from '@/types/complaint.types';

// ---------------------------------------------------------------------------
// Shared include — used across all queries for consistent shape
// ---------------------------------------------------------------------------

const COMPLAINT_INCLUDE = {
  user: {
    select: { id: true, firstName: true, lastName: true, phoneNo: true, email: true, avatar: true },
  },
  provider: {
    select: { id: true, firstName: true, lastName: true, phoneNo: true, email: true, avatar: true },
  },
  address: true,
  // External consumers reference a group by its stable `key`, never by the
  // internal DB `id` — omitted here so nothing downstream is tempted to use it.
  group: { select: { key: true, name: true, deviceTypes: true } },
  // Physical devices identified so far (may be empty right after creation —
  // see requestedDevices for what was originally asked for before any
  // provider identified real units on-site).
  devices: {
    include: {
      device: { select: { id: true, type: true, deviceKey: true, imageUrl: true, metadata: true } },
    },
  },
  media: {
    where:   { isDeleted: false },
    orderBy: { createdAt: 'asc' as const },
  },
  quote: true,
  // Dated timeline of every stage change / assignment / quote event — see
  // ComplaintService.logComplaintEvent.
  logs: {
    orderBy: { createdAt: 'asc' as const },
  },
  // Providers who turned this job down or let it expire (replaces the old
  // rejectedProviderIds array); auto-assignment skips them.
  rejections: {
    where:   { isDeleted: false },
    select:  { providerId: true, createdAt: true },
    orderBy: { createdAt: 'asc' as const },
  },
} satisfies Prisma.ComplaintInclude;

type ComplaintWithRelations = Prisma.ComplaintGetPayload<{ include: typeof COMPLAINT_INCLUDE }>;

// ---------------------------------------------------------------------------
// Stage transition rules
// ---------------------------------------------------------------------------

const STAGE_TRANSITIONS: Record<ComplaintStage, ComplaintStage[]> = {
  [ComplaintStage.ENTRANCE]:     [ComplaintStage.QR_VALIDATED, ComplaintStage.REJECTED],
  [ComplaintStage.QR_VALIDATED]: [ComplaintStage.ESTIMATION, ComplaintStage.REJECTED],
  [ComplaintStage.ESTIMATION]:   [ComplaintStage.APPROVAL, ComplaintStage.REJECTED],
  [ComplaintStage.APPROVAL]:     [ComplaintStage.IN_PROGRESS, ComplaintStage.REJECTED],
  [ComplaintStage.IN_PROGRESS]:  [ComplaintStage.PAYMENT, ComplaintStage.REJECTED],
  [ComplaintStage.PAYMENT]:      [ComplaintStage.COMPLETED, ComplaintStage.REJECTED],
  [ComplaintStage.COMPLETED]:    [],
  [ComplaintStage.REJECTED]:     [],
};

// ---------------------------------------------------------------------------
// Customer-facing notification copy per stage
// ---------------------------------------------------------------------------

const STAGE_NOTIFICATIONS: Partial<Record<ComplaintStage, { title: string; body: string }>> = {
  [ComplaintStage.QR_VALIDATED]: {
    title: 'Provider Arrived',
    body:  'Your provider has arrived and verified their presence on-site.',
  },
  [ComplaintStage.ESTIMATION]: {
    title: 'Assessment Started',
    body:  'Your provider is assessing the issue.',
  },
  [ComplaintStage.APPROVAL]: {
    title: 'Quote Ready for Review',
    body:  'Your provider submitted a quote. Please review and approve.',
  },
  [ComplaintStage.IN_PROGRESS]: {
    title: 'Repair Started',
    body:  'Your provider has started repairing your device.',
  },
  [ComplaintStage.PAYMENT]: {
    title: 'Payment Required',
    body:  'Please complete your payment to proceed with the service.',
  },
  [ComplaintStage.COMPLETED]: {
    title: 'Service Completed',
    body:  'Your service has been completed successfully. Thank you!',
  },
  [ComplaintStage.REJECTED]: {
    title: 'Complaint Rejected',
    body:  'Your complaint has been rejected. Please contact support if needed.',
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const QR_EXPIRY_MINUTES = 10;

function generateQrExpiry(): Date {
  const d = new Date();
  d.setMinutes(d.getMinutes() + QR_EXPIRY_MINUTES);
  return d;
}

// ---------------------------------------------------------------------------
// Job offers — there are no business hours. Whether a provider gets offers is
// decided only by their duty switch (ProviderProfile.isOnDuty, see
// docs/complaint-assignment-algorithm.md). An un-accepted offer expires after
// the configured timeout and the assignment sweep moves it on.
// ---------------------------------------------------------------------------

// A job offer on a complaint in one of these stages can't be answered.
const CLOSED_STAGES: ComplaintStage[] = [ComplaintStage.COMPLETED, ComplaintStage.REJECTED];

function offerDeadline(from: Date = new Date()): Date {
  return new Date(from.getTime() + getAssignmentSettings().offerTimeoutMinutes * 60 * 1000);
}

// `Promise.resolve().then(fn)` (not a bare `fn()`) so a synchronous throw
// inside fn — e.g. a partially-mocked service in tests — is caught here too
// instead of escaping and failing the request that triggered it.
// ---------------------------------------------------------------------------
// Job-assignment action tokens
//
// Lets radix's native floating job popup accept/reject straight from the
// phone's home screen — native Android code has no access to the JS-held
// session, so the assignment push carries this token instead. Signed with a
// secret *derived* from JWT_SECRET (never JWT_SECRET itself) so it can never
// be replayed as a bearer access token against the auth middleware, and it
// is scoped to one complaint + one provider for a short window.
// ---------------------------------------------------------------------------

const ASSIGNMENT_ACTION_PURPOSE = 'assignment-action';
// At least 15 minutes, and always longer than the offer itself: the offer
// timeout is a config value, and a token that expired before the offer did
// made the floating card's Accept fail with "offer expired" on a live offer.
function assignmentActionExpirySeconds(): number {
  return Math.max(15 * 60, (getAssignmentSettings().offerTimeoutMinutes + 5) * 60);
}

// Tells the provider's phone to drop the job-offer alert for a complaint that
// is no longer theirs to answer (offer expired, withdrawn, reassigned or the
// complaint was cancelled). The realtime `complaint:unassigned` event only
// reaches a running JS runtime — with radix killed or its socket dead, the
// native ringer / "missed offer" notification stayed up and Accept then 409'd.
// This silent push reaches radix's native receiver even when the app is killed.
function notifyOfferClosed(providerId: string, complaintId: string, reason: string): void {
  emit(() =>
    NotificationService.sendSilentData({
      userId:     providerId,
      app:        DeviceApp.RADIX,
      data:       { type: NotificationType.COMPLAINT, event: 'complaint_offer_closed', complaintId, reason },
      ttlSeconds: 15 * 60,
    }),
  );
}

function assignmentActionSecret(): jwt.Secret {
  return `${config.jwt.secret}:${ASSIGNMENT_ACTION_PURPOSE}`;
}

export type AssignmentAction = 'accept' | 'reject';

// One display line for an address. Map-picked addresses (serwise, watchtower)
// already hold the full resolved address — incl. city/state/pincode — in
// addressLineOne, so only the flat/house is prefixed; older ones are assembled
// from their parts.
function formatDisplayAddress(address: {
  houseNo: string;
  societyName: string;
  addressLineOne: string | null;
  area: string | null;
  city: string | null;
  pinCode: string | null;
}): string {
  if (address.addressLineOne && (!address.city || address.addressLineOne.includes(address.city))) {
    return [address.houseNo, address.addressLineOne].filter(Boolean).join(', ');
  }
  return [address.houseNo, address.societyName, address.addressLineOne, address.area, address.city, address.pinCode]
    .filter(Boolean)
    .join(', ');
}

// Everything radix's native floating job card shows (mirrors the in-app
// NewJobPopup: job title, device pill, customer, address, call/location) —
// sent in the assignment push because native code can't fetch the complaint
// itself. FCM data values must be strings; empty ones are omitted.
function assignmentPushDetails(complaint: ComplaintWithRelations): Record<string, string> {
  const requested = Array.isArray(complaint.requestedDevices)
    ? (complaint.requestedDevices as unknown as RequestedDevice[])
    : [];
  const address = complaint.address;
  const details: Record<string, string> = {
    jobTitle:      complaint.title ?? '',
    deviceLabel:   requested[0]?.deviceKey ?? '',
    customerName:  `${complaint.user?.firstName ?? ''} ${complaint.user?.lastName ?? ''}`.trim(),
    customerPhone: complaint.user?.phoneNo ?? '',
    address:       address ? formatDisplayAddress(address) : '',
    // The saved map pin — radix opens Maps at this exact point instead of
    // text-searching the address (which can land on the wrong building).
    latitude:      address?.latitude != null ? String(address.latitude) : '',
    longitude:     address?.longitude != null ? String(address.longitude) : '',
  };
  return Object.fromEntries(Object.entries(details).filter(([, v]) => v));
}

// A provider turned down (or let expire) this complaint's assignment, in the
// complaint's current round (docs/complaint-assignment-algorithm.md §7).
// Idempotent: one row per provider, carrying the latest round they declined.
async function recordRejection(tx: Prisma.TransactionClient, complaintId: string, providerId: string): Promise<void> {
  const { assignmentRound: round } = await tx.complaint.findUniqueOrThrow({
    where:  { id: complaintId },
    select: { assignmentRound: true },
  });
  await tx.complaintRejection.upsert({
    where:  { complaintId_providerId: { complaintId, providerId } },
    create: { complaintId, providerId, round },
    update: { isDeleted: false, round },
  });
}

// Any answer to an offer (accept or reject) breaks a run of missed offers.
async function resetMissedOffers(providerId: string): Promise<void> {
  await prisma.providerProfile.updateMany({
    where: { userId: providerId, consecutiveMissedOffers: { gt: 0 } },
    data:  { consecutiveMissedOffers: 0 },
  });
}

interface RoundExclusions {
  /** Declined/ignored/withdrawn in the current round: not offered again this round. */
  excludeIds:        string[];
  /** Declined in an earlier round: eligible again, ranked last. */
  declinedBeforeIds: string[];
}

function splitRejections(rows: { providerId: string; round: number }[], currentRound: number): RoundExclusions {
  const excludeIds: string[] = [];
  const declinedBeforeIds: string[] = [];
  for (const row of rows) (row.round >= currentRound ? excludeIds : declinedBeforeIds).push(row.providerId);
  return { excludeIds, declinedBeforeIds };
}

async function roundExclusionsFor(complaintId: string, currentRound: number): Promise<RoundExclusions> {
  const rows = await prisma.complaintRejection.findMany({
    where:  { complaintId, isDeleted: false },
    select: { providerId: true, round: true },
  });
  return splitRejections(rows, currentRound);
}

// Each provider holds at most one unanswered offer (§6 rule 7). Re-checked
// right before an auto-offer is written, since the ranking snapshot can be a
// moment old and another dispatch may have offered them something since.
async function hasPendingOffer(providerId: string): Promise<boolean> {
  const pending = await prisma.complaint.count({
    where: { providerId, providerAccepted: false, stage: ComplaintStage.ENTRANCE, isDeleted: false },
  });
  return pending > 0;
}

function rankingMetadata(candidate: RankedCandidate, candidateCount: number, round: number): AssignmentRanking {
  return {
    candidateCount,
    round,
    declinedBefore: candidate.declinedBefore,
    jobsInWindow:   candidate.jobsInWindow,
    daysWorked:     candidate.daysWorked,
    jobsPerDay:     Math.round(candidate.jobsPerDay * 100) / 100,
    openJobs:       candidate.openJobs,
    distanceKm:     candidate.distanceKm != null ? Math.round(candidate.distanceKm * 10) / 10 : null,
    matchedBy:      candidate.matchedBy,
    onlineOnly:     !isWithinPushHours(new Date(), getAssignmentSettings()),
  };
}

// Pool dispatch is coalesced per instance: a call while one is running just
// asks for one more pass afterwards (a provider went on duty mid-run), so
// two passes never compute matchings against each other.
const POOL_DISPATCH_LIMIT = 100;
let poolDispatch: Promise<void> | null = null;
let poolDispatchAgain = false;

function emit(fn: () => Promise<unknown>): void {
  runInBackground('Complaint', fn);
}

// Writes one row to the complaint's audit timeline. Always awaited inline
// (never via `emit()`) — a log entry recording what happened is part of the
// state change itself, not a best-effort side effect that's fine to lose.
async function logComplaintEvent(params: {
  complaintId: string;
  event: ComplaintLogEvent;
  fromStage?: ComplaintStage | null;
  toStage?: ComplaintStage | null;
  actorId?: string | null;
  actorRole?: Role | null;
  metadata?: Prisma.InputJsonValue;
}): Promise<void> {
  try {
    await prisma.complaintLog.create({
      data: {
        complaintId: params.complaintId,
        event:       params.event,
        fromStage:   params.fromStage ?? null,
        toStage:     params.toStage ?? null,
        actorId:     params.actorId ?? null,
        actorRole:   params.actorRole ?? null,
        metadata:    params.metadata,
      },
    });
  } catch (err) {
    logger.error('[Complaint] Failed to write complaint log:', err, params);
  }
}

// A quote is treated as a filter change if any line item name mentions "filter" —
// there's no dedicated category field on quote items today, so this is a
// best-effort heuristic rather than an authoritative classification.
function isFilterRelatedQuote(items: unknown): boolean {
  if (!Array.isArray(items)) return false;
  return items.some(
    item => item && typeof (item as { name?: unknown }).name === 'string' &&
      /filter/i.test((item as { name: string }).name),
  );
}

// What the provider actually earns across the whole quote — the rest of
// totalAmount is the company's (parts cost + margin), see addQuote's
// resolveTierAwareLabour. A quote created before per-item labour tracking
// existed has no `labour` on its items; for those, each item's full
// unitPrice counts as labour (the previous full-credit behavior), so this
// never retroactively short-credits an already-quoted job.
// `hasExplicitSplit` is true only if at least one item actually carries a
// stored `labour` value — a fully-legacy quote (every item missing it) is
// NOT the same as a quote that's genuinely 100% labour: the former never
// had a company/provider split computed at all, so nothing should be
// reclaimed from the provider for it (see completePayment's CASH debit,
// which is gated on this flag, not just on whether the numbers cancel out).
function getQuoteLaborBreakdown(items: unknown): { laborTotal: number; hasExplicitSplit: boolean } {
  if (!Array.isArray(items)) return { laborTotal: 0, hasExplicitSplit: false };
  let laborTotal = 0;
  let hasExplicitSplit = false;
  for (const raw of items) {
    const item = raw as { unitPrice?: unknown; quantity?: unknown; labour?: unknown };
    const unitPrice = typeof item.unitPrice === 'number' ? item.unitPrice : 0;
    const quantity  = typeof item.quantity  === 'number' ? item.quantity  : 1;
    if (typeof item.labour === 'number') {
      hasExplicitSplit = true;
      laborTotal += item.labour * quantity;
    } else {
      laborTotal += unitPrice * quantity;
    }
  }
  return { laborTotal, hasExplicitSplit };
}

// How a complaint in PAYMENT got paid — drives which wallets move (see
// ComplaintService.settlePayment):
//   CASH       — provider collected cash on-site (provider owes company the non-labour part)
//   WALLET     — the customer paid all that was remaining from their Serwise wallet (payFromWallet)
//   UPI_QR     — customer paid the provider's on-screen Razorpay QR (company holds the money)
//   ADMIN_CASH — customer paid cash to the company directly, recorded by an admin in watchtower
type SettlementMethod = 'CASH' | 'WALLET' | 'UPI_QR' | 'ADMIN_CASH';

// PaymentOrder.purpose for a complaint's payment QR. PaymentOrder.razorpayOrderId
// holds the Razorpay QR id (qr_xxx) for these rows.
export const COMPLAINT_QR_PURPOSE = 'complaint_settlement';
const PAYMENT_QR_TTL_MINUTES = 60;
// Don't hand the provider a QR that'll expire while the customer is still
// opening their UPI app — mint a fresh one instead.
const PAYMENT_QR_MIN_REMAINING_MS = 5 * 60 * 1000;

type PaymentQrMeta = {
  complaintId:  string;
  providerId:   string;
  imageUrl:     string;
  imageContent: string | null;
  closeBy:      number;
};

// ---------------------------------------------------------------------------
// ComplaintService
// ---------------------------------------------------------------------------

export class ComplaintService {
  // ─── Create ───────────────────────────────────────────────────────────────

  // A request naming multiple device types/quantities is split by
  // DeviceTypeGroup — devices sharing a group bundle into ONE complaint
  // (serviced by a single provider), a different group becomes a separate
  // complaint. Actual Device rows don't need to exist yet; requestedDevices
  // records what was asked for until a provider identifies real units
  // on-site (see linkDevice).
  static async createComplaint(
    { userId, title, notes, addressId, requestedDevices }: CreateComplaintInput,
    options: {
      // Only for a booking already paid for (PaymentService): the address was
      // active when the customer paid, so a ticket is still created if they
      // archived it since — the money must never be taken without a booking.
      // The ticket's notes flag it for admins (they reach Telegram too).
      allowArchivedAddress?: boolean;
    } = {},
  ): Promise<ComplaintWithRelations[]> {
    // Resolve every requested device to its group up front — throw before
    // creating anything if any deviceKey is unknown (same all-or-nothing
    // principle as the old per-device-id validation).
    const byGroup = new Map<string, RequestedDevice[]>();
    for (const item of requestedDevices) {
      const deviceType = DEVICE_KEY_TO_TYPE[item.deviceKey as DeviceKey];
      if (!deviceType) throw new ApiError(400, `Unknown device key: ${item.deviceKey}`);

      const group = await DeviceTypeGroupService.findByDeviceType(deviceType);
      const existing = byGroup.get(group.id) ?? [];
      existing.push(item);
      byGroup.set(group.id, existing);
    }

    // All-or-nothing: every complaint in the batch commits together. The
    // address row is locked first (same lock as archive/move), so the address
    // can't be archived between this check and the insert.
    const complaints = await prisma.$transaction(async (tx) => {
      await AddressService.lockAddress(tx, addressId);
      const address = await tx.address.findFirst({ where: { id: addressId, userId } });
      if (!address || (address.isDeleted && !options.allowArchivedAddress)) {
        throw new ApiError(404, 'Address not found');
      }

      let ticketNotes = notes ?? null;
      if (address.isDeleted) {
        logger.warn('[Complaint] Paid booking created on an archived address', { userId, addressId });
        ticketNotes = [
          '⚠ Booked for an address the customer removed before payment completed. Confirm the address with them before visiting.',
          ticketNotes,
        ].filter(Boolean).join('\n');
      }

      const created: ComplaintWithRelations[] = [];
      for (const [groupId, items] of byGroup.entries()) {
        created.push(await tx.complaint.create({
          data: {
            userId,
            title,
            notes:     ticketNotes,
            addressId,
            groupId,
            requestedDevices: items as unknown as Prisma.InputJsonValue,
            stage:     ComplaintStage.ENTRANCE,
          },
          include: COMPLAINT_INCLUDE,
        }));
      }
      return created;
    });

    // Side effects only fire once the whole batch is durably committed.
    for (const complaint of complaints) {
      await logComplaintEvent({
        complaintId: complaint.id,
        event:       'CREATED',
        toStage:     ComplaintStage.ENTRANCE,
        actorId:     userId,
      });
      emit(() => RealtimeService.emitComplaintCreated(complaint as unknown as Record<string, unknown>));
      emit(() =>
        NotificationService.sendToUser({
          userId,
          title: 'Complaint Submitted',
          body:  `Your complaint "${title}" has been submitted. We're finding a provider.`,
          type:  NotificationType.COMPLAINT,
          complaintId: complaint.id,
        }),
      );
      emit(() => ComplaintService.autoAssignProvider(complaint.id, []));
      emit(() => TelegramService.notifyComplaintCreated(complaint));
    }

    return complaints;
  }

  // ─── Auto-assign ──────────────────────────────────────────────────────────

  // Offers ONE unassigned complaint to its best eligible provider — used when
  // a complaint is raised, rejected or its offer withdrawn (see
  // assignment-ranking.service.ts). Providers who declined, ignored or had it
  // withdrawn in the CURRENT round are skipped, on top of `excludeIds`;
  // earlier-round decliners are eligible but ranked last. With nobody
  // eligible it joins the pool (waiting), which dispatchUnassignedComplaints
  // works through. Returns true when an offer was made.
  static async autoAssignProvider(complaintId: string, excludeIds: string[] = []): Promise<boolean> {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, isDeleted: false },
      include: {
        group:   true,
        address: { select: { latitude: true, longitude: true, city: true } },
      },
    });
    if (!complaint) {
      logger.warn('[Complaint] autoAssignProvider called for missing complaint', { complaintId });
      return false;
    }
    // Already offered/assigned (a concurrent dispatch got there first), or no
    // longer something a provider can be offered.
    if (complaint.providerId || complaint.stage !== ComplaintStage.ENTRANCE) return false;

    const round = await roundExclusionsFor(complaintId, complaint.assignmentRound);
    const excluded = Array.from(new Set([...excludeIds, ...round.excludeIds]));
    const { ranked, busyCount } = await AssignmentRankingService.rankCandidatesWithBusy(
      complaint, excluded, new Date(), round.declinedBeforeIds,
    );

    if (ranked.length === 0) {
      // Eligible providers who are only busy with another offer will free up
      // on their own — no admin alert for that.
      await ComplaintService.markWaiting(complaint, busyCount > 0 ? 'providers-busy' : 'no-provider', excluded.length);
      return false;
    }

    for (const candidate of ranked) {
      // The snapshot can be a moment old — skip anyone offered something since.
      if (await hasPendingOffer(candidate.providerId)) continue;
      logger.info('[Complaint] Auto-assigning provider', {
        complaintId, providerId: candidate.providerId, candidateCount: ranked.length, round: complaint.assignmentRound,
      });
      const assigned = await ComplaintService.assignProvider({
        complaintId,
        providerId:       candidate.providerId,
        onlyIfUnassigned: true,
        ranking:          rankingMetadata(candidate, ranked.length, complaint.assignmentRound),
      });
      return assigned !== null;
    }
    await ComplaintService.markWaiting(complaint, 'providers-busy', excluded.length);
    return false;
  }

  // The complaint joins the pool: nobody can be offered it right now.
  //   'no-provider'    — nobody eligible at all (off duty, out of range, at
  //                      the open-job cap, or declined this round);
  //   'providers-busy' — eligible providers exist, but each already holds an
  //                      unanswered offer (e.g. an older pooled complaint).
  // Recorded once per waiting spell (waitingSince null → set). Admins get a
  // Telegram alert only for 'no-provider' — 'providers-busy' clears itself as
  // offers are answered.
  private static async markWaiting(
    complaint: Complaint & { group: { name: string } | null },
    reason: 'no-provider' | 'providers-busy',
    excludedCount: number,
  ): Promise<void> {
    const { count } = await prisma.complaint.updateMany({
      where: { id: complaint.id, waitingSince: null, providerId: null },
      data:  { waitingSince: new Date() },
    });
    if (count === 0) return;

    logger.warn('[Complaint] Complaint is waiting in the pool', {
      complaintId: complaint.id, groupId: complaint.groupId, reason, excludedCount,
    });
    await logComplaintEvent({
      complaintId: complaint.id,
      event:       'ASSIGNMENT_WAITING',
      metadata:    { reason, round: complaint.assignmentRound, excludedProviderCount: excludedCount },
    });
    if (reason === 'no-provider') {
      emit(() => TelegramService.notifyNoProviderMatch(complaint, complaint.group?.name ?? null));
    }
  }

  // Pool dispatch (docs/complaint-assignment-algorithm.md §7). Offers every
  // unassigned complaint in the pool at once, as a matching: each free
  // on-duty provider gets at most one offer, older complaints have priority,
  // and as many complaints as possible are offered (see matchPool). Called
  // when a provider goes on duty and by the sweep (after expiring offers and
  // starting the day's new rounds). Coalesced per instance.
  static async dispatchUnassignedComplaints(): Promise<void> {
    if (poolDispatch) {
      poolDispatchAgain = true;
      return poolDispatch;
    }
    poolDispatch = (async () => {
      try {
        do {
          poolDispatchAgain = false;
          await ComplaintService.dispatchPoolOnce();
        } while (poolDispatchAgain);
      } finally {
        poolDispatch = null;
      }
    })();
    return poolDispatch;
  }

  private static async dispatchPoolOnce(now: Date = new Date()): Promise<{ offered: number; waiting: number }> {
    const settings = getAssignmentSettings();
    const createdAfter = new Date(now.getTime() - settings.waitingMaxAgeDays * 24 * 60 * 60 * 1000);
    const pool = await prisma.complaint.findMany({
      where: {
        providerId: null,
        isDeleted:  false,
        stage:      ComplaintStage.ENTRANCE,
        createdAt:  { gte: createdAfter },
      },
      orderBy: { createdAt: 'asc' }, // oldest = highest priority
      include: {
        group:      true,
        address:    { select: { latitude: true, longitude: true, city: true } },
        rejections: { where: { isDeleted: false }, select: { providerId: true, round: true } },
      },
      take: POOL_DISPATCH_LIMIT,
    });
    if (pool.length === 0) return { offered: 0, waiting: 0 };

    const snapshot = await AssignmentRankingService.loadProviderSnapshot(now);
    const eligible = pool.map((complaint) => eligibleFor(
      snapshot,
      complaint,
      splitRejections(complaint.rejections, complaint.assignmentRound),
      settings.maxDistanceKm,
    ));
    const entries: PoolEntry[] = pool.map((complaint, index) => ({
      complaintId: complaint.id,
      candidates:  eligible[index].filter((c) => !c.busy),
    }));
    const matches = matchPool(entries);

    let offered = 0;
    let waiting = 0;
    for (const [index, complaint] of pool.entries()) {
      const { candidates } = entries[index];
      const match = matches.get(complaint.id);
      try {
        if (match && !(await hasPendingOffer(match.providerId))) {
          const assigned = await ComplaintService.assignProvider({
            complaintId:      complaint.id,
            providerId:       match.providerId,
            onlyIfUnassigned: true,
            ranking: { ...rankingMetadata(match, candidates.length, complaint.assignmentRound), viaPool: true },
          });
          // null = someone else assigned it in the meantime; nothing to do.
          if (assigned) offered += 1;
          continue;
        }
        waiting += 1;
        const excludedCount = complaint.rejections.filter((r) => r.round >= complaint.assignmentRound).length;
        // Nobody eligible at all → 'no-provider' (alerts admins). Eligible
        // providers exist but each holds an offer (from this pass or an
        // earlier one) → 'providers-busy'.
        const anyEligible = eligible[index].length > 0;
        await ComplaintService.markWaiting(complaint, anyEligible ? 'providers-busy' : 'no-provider', excludedCount);
      } catch (err) {
        logger.error('[Complaint] pool dispatch failed for complaint', { complaintId: complaint.id, err });
      }
    }
    if (offered > 0 || waiting > 0) {
      logger.info('[Complaint] Pool dispatched', { poolSize: pool.length, freeProviders: snapshot.length, offered, waiting });
    }
    return { offered, waiting };
  }

  // Daily pool release (§7). At the release hour (IST), every pooled
  // complaint that someone declined in its current round starts a new round:
  // those providers become eligible again (ranked last) and the complaint
  // re-alerts admins if it still finds nobody. A round that began less than
  // poolMinRoundMinutes before the release waits for the next day's release.
  // Run by the sweep; once per complaint per day, because the round's start
  // moves to now. Returns how many rounds were started.
  static async startNewAssignmentRounds(now: Date = new Date()): Promise<number> {
    const settings = getAssignmentSettings();
    const release = latestPoolRelease(now, settings.poolReleaseHourIst);
    const startedBefore = new Date(release.getTime() - settings.poolMinRoundMinutes * 60 * 1000);
    const createdAfter = new Date(now.getTime() - settings.waitingMaxAgeDays * 24 * 60 * 60 * 1000);

    const due = await prisma.complaint.findMany({
      where: {
        providerId: null,
        isDeleted:  false,
        stage:      ComplaintStage.ENTRANCE,
        createdAt:  { gte: createdAfter },
        rejections: { some: { isDeleted: false } },
        OR: [
          { assignmentRoundStartedAt: { lt: startedBefore } },
          { assignmentRoundStartedAt: null, createdAt: { lt: startedBefore } },
        ],
      },
      select: {
        id:              true,
        assignmentRound: true,
        rejections:      { where: { isDeleted: false }, select: { round: true } },
      },
      take: POOL_DISPATCH_LIMIT,
    });

    let started = 0;
    for (const complaint of due) {
      const declinedThisRound = complaint.rejections.filter((r) => r.round >= complaint.assignmentRound).length;
      if (declinedThisRound === 0) continue; // nobody to make eligible again
      const nextRound = complaint.assignmentRound + 1;
      const { count } = await prisma.complaint.updateMany({
        where: { id: complaint.id, providerId: null, assignmentRound: complaint.assignmentRound },
        data:  { assignmentRound: nextRound, assignmentRoundStartedAt: now, waitingSince: null },
      });
      if (count === 0) continue;
      started += 1;
      await logComplaintEvent({
        complaintId: complaint.id,
        event:       'ASSIGNMENT_ROUND_STARTED',
        metadata:    { round: nextRound, declinedLastRound: declinedThisRound },
      });
    }
    if (started > 0) logger.info('[Complaint] Pool release: new assignment rounds started', { started });
    return started;
  }

  // ─── Read ─────────────────────────────────────────────────────────────────

  static async listAll() {
    return prisma.complaint.findMany({
      where:   { isDeleted: false },
      include: COMPLAINT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  static async listByCustomer(userId: string) {
    return prisma.complaint.findMany({
      where:   { userId, isDeleted: false },
      include: COMPLAINT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  static async listByProvider(providerId: string) {
    return prisma.complaint.findMany({
      where:   { providerId, isDeleted: false },
      include: COMPLAINT_INCLUDE,
      orderBy: { createdAt: 'desc' },
    });
  }

  static async getById(complaintId: string, requesterId: string, requesterRole: Role) {
    const complaint = await prisma.complaint.findFirst({
      where:   { id: complaintId, isDeleted: false },
      include: COMPLAINT_INCLUDE,
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    // 404, not 403 — standardized 2026-09-12 to match every other
    // "not yours" check in this file (non-leaking: doesn't confirm the
    // complaint exists to someone with no relationship to it).
    if (
      requesterRole !== Role.ADMIN &&
      complaint.userId !== requesterId &&
      complaint.providerId !== requesterId
    ) {
      throw new ApiError(404, 'Complaint not found');
    }

    return complaint;
  }

  // ─── Stage ────────────────────────────────────────────────────────────────

  static async updateStage({
    complaintId,
    stage,
    rejectionReason,
    updatedById,
    requesterRole,
  }: UpdateStageInput): Promise<ComplaintWithRelations> {
    // A PROVIDER may only transition a complaint they're actually assigned
    // to — previously this had no ownership check at all (unlike every other
    // provider-facing method in this file), so any authenticated provider
    // could change the stage of any complaint. ADMIN is unrestricted by design.
    const complaint = await prisma.complaint.findFirst({
      where: {
        id: complaintId,
        isDeleted: false,
        ...(requesterRole === Role.PROVIDER && { providerId: updatedById }),
      },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');

    const allowed = STAGE_TRANSITIONS[complaint.stage];
    if (!allowed.includes(stage)) {
      throw new ApiError(
        400,
        `Cannot transition from ${complaint.stage} to ${stage}. Allowed: ${allowed.join(', ') || 'none'}`,
      );
    }

    // Every forward step except the admin's "skip QR" has its own endpoint that
    // does the real work (linkDevice, addQuote, respondToQuote, completeService,
    // settlePayment). Letting this generic endpoint jump them skipped that work:
    // PAYMENT → COMPLETED here closed a job without settling it (no cash offset,
    // open UPI QRs left payable), APPROVAL → IN_PROGRESS skipped the customer's
    // approval, ESTIMATION → APPROVAL left a quote-less job stuck. So this
    // endpoint only cancels (→ REJECTED) — plus ADMIN's ENTRANCE → QR_VALIDATED.
    const isAdminQrSkip =
      requesterRole === Role.ADMIN &&
      complaint.stage === ComplaintStage.ENTRANCE &&
      stage === ComplaintStage.QR_VALIDATED;
    if (stage !== ComplaintStage.REJECTED && !isAdminQrSkip) {
      throw new ApiError(
        400,
        `Use the dedicated action to move from ${complaint.stage} to ${stage}`,
      );
    }

    const oldStage = complaint.stage;
    // Guarded on the stage we just read, so a concurrent transition (e.g. a
    // payment settling) can't be overwritten by this one.
    const walletRefund = await prisma.$transaction(async (tx) => {
      const { count } = await tx.complaint.updateMany({
        where: { id: complaintId, stage: oldStage, isDeleted: false },
        data: {
          stage,
          ...(stage === ComplaintStage.REJECTED && {
            rejectionReason: rejectionReason ?? null,
            rejectedAt:      new Date(),
            rejectedBy:      updatedById,
          }),
        },
      });
      if (count === 0) {
        throw new ApiError(409, 'This complaint changed in the meantime. Refresh and try again.');
      }
      if (stage !== ComplaintStage.REJECTED) return 0;

      // Cancelled after the customer had paid part from their wallet: give it
      // back with the cancellation. Read here, under the row lock taken above.
      const { walletPaidAmount } = await tx.complaint.findUniqueOrThrow({
        where: { id: complaintId }, select: { walletPaidAmount: true },
      });
      const refund = toRupees(walletPaidAmount);
      if (refund > 0) {
        await WalletService.refundComplaintWalletPayment(complaint.userId, refund, complaintId, tx);
        await tx.complaint.update({ where: { id: complaintId }, data: { walletPaidAmount: 0 } });
      }
      return refund;
    });
    // A cancelled job's UPI QR must not stay payable.
    if (stage === ComplaintStage.REJECTED && oldStage === ComplaintStage.PAYMENT) {
      await ComplaintService.closeOutstandingPaymentQrs(complaintId);
    }
    const updated = await prisma.complaint.findUniqueOrThrow({
      where: { id: complaintId },
      include: COMPLAINT_INCLUDE,
    });

    await logComplaintEvent({
      complaintId,
      event: 'STAGE_CHANGED',
      fromStage: oldStage,
      toStage: stage,
      actorId: updatedById,
      actorRole: requesterRole,
      ...((rejectionReason || walletRefund > 0) && {
        metadata: { ...(rejectionReason && { rejectionReason }), ...(walletRefund > 0 && { walletRefund }) },
      }),
    });

    emit(() =>
      RealtimeService.emitStageChanged(
        updated as unknown as Record<string, unknown>,
        oldStage,
        stage,
      ),
    );

    // Cancelled while a provider's offer was still unanswered: close the
    // popup / ringer on their phone (the accept endpoint now refuses it too).
    if (stage === ComplaintStage.REJECTED && complaint.providerId && !complaint.providerAccepted) {
      const offeredTo = complaint.providerId;
      emit(() => RealtimeService.emitProviderUnassigned(offeredTo, updated as unknown as Record<string, unknown>));
      notifyOfferClosed(offeredTo, complaintId, 'cancelled');
    }

    const notifCopy = STAGE_NOTIFICATIONS[stage];
    if (notifCopy) {
      emit(() =>
        NotificationService.sendToUser({
          userId:      complaint.userId,
          title:       notifCopy.title,
          body:        notifCopy.body,
          type:        NotificationType.COMPLAINT,
          complaintId,
        }),
      );
    }

    emit(() => TelegramService.notifyComplaintUpdated(updated, { stage: `${oldStage} → ${stage}` }));

    return updated;
  }

  // ─── Provider Assignment ──────────────────────────────────────────────────

  // `onlyIfUnassigned` (auto-assignment): the write only happens while the
  // complaint still has no provider, so two concurrent dispatches (sweep +
  // a provider going on duty) can't both hand it out. Returns null when that
  // guard loses. Admin assignment (the route) never sets it.
  static async assignProvider({
    complaintId, providerId, actorId, actorRole, force = false, onlyIfUnassigned = false, ranking,
  }: AssignProviderInput): Promise<ComplaintWithRelations | null> {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    if (complaint.stage === ComplaintStage.COMPLETED || complaint.stage === ComplaintStage.REJECTED) {
      throw new ApiError(400, 'Cannot assign provider to a closed complaint');
    }

    const provider = await prisma.user.findFirst({
      where: { id: providerId, role: Role.PROVIDER, isActive: true, isDeleted: false },
    });
    if (!provider) throw new ApiError(404, 'Provider not found');

    const now = new Date();
    const data: Prisma.ComplaintUncheckedUpdateManyInput = force
      ? {
          // Force assignment (§5.2): accepted on the provider's behalf —
          // no popup, no offer deadline for the sweep to act on.
          providerId,
          providerAccepted:   true,
          providerAcceptedAt: now,
          assignmentPending:  false,
          assignmentDeadline: null,
          waitingSince:       null,
        }
      : {
          // An offer: the provider has until the deadline to accept or
          // reject, after which the sweep moves it to the next provider.
          providerId,
          providerAccepted:   false,
          providerAcceptedAt: null,
          assignmentPending:  false,
          assignmentDeadline: offerDeadline(now),
          waitingSince:       null,
        };

    const { count } = await prisma.complaint.updateMany({
      where: { id: complaintId, ...(onlyIfUnassigned && { providerId: null }) },
      data,
    });
    if (count === 0) return null;
    const updated = await prisma.complaint.findUniqueOrThrow({
      where:   { id: complaintId },
      include: COMPLAINT_INCLUDE,
    });

    await logComplaintEvent({
      complaintId,
      event: 'PROVIDER_ASSIGNED',
      actorId: actorId ?? null,
      actorRole: actorRole ?? null,
      metadata: {
        providerId,
        forced: force,
        ...(!force && { offerExpiresAt: data.assignmentDeadline }),
        ...(ranking && { ranking }),
      },
    });

    // Reassigned away from someone else (admin reassign from watchtower) —
    // tell the previous provider so it drops off their list right away.
    const previousProviderId = complaint.providerId;
    if (previousProviderId && previousProviderId !== providerId) {
      emit(() =>
        RealtimeService.emitProviderUnassigned(
          previousProviderId,
          updated as unknown as Record<string, unknown>,
        ),
      );
    }

    // The previous holder hadn't answered their offer yet: their phone may
    // still be ringing (or showing the missed-offer notification). Covers a
    // reassignment to someone else, and a force assignment to the same
    // provider (now accepted on their behalf — nothing left to answer).
    if (
      previousProviderId &&
      !complaint.providerAccepted &&
      (previousProviderId !== providerId || force)
    ) {
      notifyOfferClosed(previousProviderId, complaintId, previousProviderId === providerId ? 'force-assigned' : 'reassigned');
    }

    if (force) {
      // Customer + watchtower hear about the assignment as usual; the provider
      // gets NO `complaint:assigned` (that drives radix's accept/reject popup),
      // just a silent refetch so the job appears in their list as accepted.
      emit(() => RealtimeService.emitProviderAssigned(updated as unknown as Record<string, unknown>, false));
      emit(() => RealtimeService.emitComplaintUpdated(updated as unknown as Record<string, unknown>));
      // Plain tray notification — deliberately not dataOnly and without
      // `event: 'complaint_assigned'`, which is what radix's full-screen
      // popup/ringer keys on (JobAssignmentPushReceiver).
      emit(() =>
        NotificationService.sendToUser({
          userId:      providerId,
          title:       'Job Assigned to You',
          body:        `You have been assigned: "${complaint.title}". Open the app for details.`,
          type:        NotificationType.COMPLAINT,
          complaintId,
        }),
      );
      emit(() =>
        NotificationService.sendToUser({
          userId:      complaint.userId,
          title:       'Provider Assigned',
          body:        'A provider has been assigned to your complaint.',
          type:        NotificationType.COMPLAINT,
          complaintId,
        }),
      );
      return updated;
    }

    const offerExpiresAt = data.assignmentDeadline as Date;
    emit(() => RealtimeService.emitProviderAssigned(updated as unknown as Record<string, unknown>));
    // Always pushed, alongside the realtime broadcast above. This used to be
    // skipped whenever RealtimeService.isProviderOnline() saw the provider's
    // presence on the channel — but presence outlives a dead socket (the
    // server only notices on heartbeat timeout, and radix's Android
    // keep-alive service can hold a stale channel), so providers whose
    // socket had silently dropped got neither the socket event nor a push.
    // Radix de-duplicates when both arrive: its native push receiver skips
    // while the app is on screen (JS shows the in-app popup), and the
    // ringer ignores a second start for a job it's already ringing for.
    emit(() =>
      NotificationService.sendToUser({
        userId:      providerId,
        title:       'New Job Assigned',
        body:        `You have been assigned a new service complaint: "${complaint.title}"`,
        type:        NotificationType.COMPLAINT,
        complaintId,
        // Data-only — lets the provider app show a full-screen incoming-job
        // popup even when backgrounded/locked, instead of a plain tray notification.
        dataOnly:    true,
        // FCM drops the push if the phone can't be reached before the offer
        // ends (Doze, no signal) instead of ringing for a dead offer later.
        ttlSeconds:  Math.max(60, Math.round((offerExpiresAt.getTime() - Date.now()) / 1000)),
        // actionToken lets radix's native floating popup accept/reject
        // without opening the app — see respondToAssignmentWithToken.
        // offerExpiresAt (epoch ms) lets radix stop alerting once the offer
        // has ended and skip a push that arrives late.
        metadata:    {
          event:          'complaint_assigned',
          actionToken:    ComplaintService.issueAssignmentActionToken(complaintId, providerId),
          offerExpiresAt: String(offerExpiresAt.getTime()),
          ...assignmentPushDetails(updated),
        },
      }),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       'Provider Assigned',
        body:        'A provider has been assigned to your complaint.',
        type:        NotificationType.COMPLAINT,
        complaintId,
      }),
    );

    return updated;
  }

  // LEGACY — called when a provider's app opens (splash / cold start /
  // resume). Delivered job popups that the removed 9am-6pm rule had deferred.
  // Nothing sets assignmentPending any more, so this only drains rows deferred
  // before that change; each claimed one gets a normal offer deadline so it
  // still expires if ignored. Kept because installed radix builds call it.
  // No realtime/push emit here — the REST response is the delivery.
  //
  // Also returns every offer that is live right now and still unanswered
  // (added 2026-12-20). Radix calls this on every app open/resume, so an
  // offer whose ringer timed out (45 s) or whose push never arrived pops up
  // again the moment the provider opens the app, for as long as it is still
  // theirs to answer — before, it was only findable by opening the job list.
  static async claimPendingAssignments(providerId: string): Promise<ComplaintWithRelations[]> {
    const now = new Date();
    const legacy = await prisma.complaint.findMany({
      where: {
        providerId,
        assignmentPending: true,
        isDeleted: false,
        stage: { notIn: [ComplaintStage.COMPLETED, ComplaintStage.REJECTED] },
      },
      orderBy: { createdAt: 'asc' },
      include: COMPLAINT_INCLUDE,
    });

    if (legacy.length > 0) {
      await prisma.complaint.updateMany({
        where: { id: { in: legacy.map((c) => c.id) } },
        data: { assignmentPending: false, assignmentDeadline: offerDeadline(now) },
      });

      for (const complaint of legacy) {
        await logComplaintEvent({
          complaintId: complaint.id,
          event: 'ASSIGNMENT_POPUP_DELIVERED',
          metadata: { providerId },
        });
      }
    }

    const live = await prisma.complaint.findMany({
      where: {
        providerId,
        providerAccepted:   false,
        assignmentPending:  false,
        assignmentDeadline: { gt: now },
        stage:              ComplaintStage.ENTRANCE,
        isDeleted:          false,
        id:                 { notIn: legacy.map((c) => c.id) },
      },
      orderBy: { assignmentDeadline: 'asc' },
      include: COMPLAINT_INCLUDE,
    });

    return [...legacy, ...live];
  }

  // Takes an unanswered offer back from its provider: clears the assignment,
  // records them on ComplaintRejection (never offered this complaint again)
  // and closes their popup. The write is guarded on the provider still
  // holding an un-accepted offer, so an accept landing in between wins and
  // this becomes a no-op (returns false). Does NOT re-offer — callers do.
  private static async takeBackOffer(
    complaintId: string,
    providerId: string,
    event: 'ASSIGNMENT_OFFER_EXPIRED' | 'ASSIGNMENT_OFFER_WITHDRAWN',
    reason: string,
  ): Promise<boolean> {
    const count = await prisma.$transaction(async (tx) => {
      const res = await tx.complaint.updateMany({
        where: { id: complaintId, providerId, providerAccepted: false, stage: ComplaintStage.ENTRANCE, isDeleted: false },
        data: {
          providerId:         null,
          providerAccepted:   false,
          providerAcceptedAt: null,
          assignmentPending:  false,
          assignmentDeadline: null,
        },
      });
      if (res.count > 0) await recordRejection(tx, complaintId, providerId);
      return res.count;
    });
    if (count === 0) return false;

    await logComplaintEvent({ complaintId, event, metadata: { providerId, reason } });
    // Reaches the phone even with radix killed (the realtime event below doesn't).
    notifyOfferClosed(providerId, complaintId, event === 'ASSIGNMENT_OFFER_EXPIRED' ? 'expired' : 'withdrawn');
    const updated = await prisma.complaint.findUnique({ where: { id: complaintId }, include: COMPLAINT_INCLUDE });
    if (updated) {
      // Drops the job from their list and closes an open popup/ringer.
      emit(() => RealtimeService.emitProviderUnassigned(providerId, updated as unknown as Record<string, unknown>));
      emit(() => RealtimeService.emitComplaintUpdated(updated as unknown as Record<string, unknown>));
    }
    return true;
  }

  // Sweep step: offers past their deadline with no answer. Each is taken back
  // from its provider; returns one providerId per expired offer so the caller
  // can count the miss (ProviderDutyService.recordMissedOffer). The complaint
  // is left unassigned — dispatchUnassignedComplaints offers it to the next
  // provider. Covers legacy deferred rows too (same columns).
  static async expireUnansweredOffers(now: Date = new Date()): Promise<string[]> {
    const expired = await prisma.complaint.findMany({
      where: {
        providerId:         { not: null },
        providerAccepted:   false,
        assignmentDeadline: { lt: now },
        stage:              ComplaintStage.ENTRANCE,
        isDeleted:          false,
      },
      select: { id: true, providerId: true },
      take:   100,
    });

    const missedBy: string[] = [];
    for (const complaint of expired) {
      const providerId = complaint.providerId!;
      const taken = await ComplaintService.takeBackOffer(
        complaint.id, providerId, 'ASSIGNMENT_OFFER_EXPIRED', 'no response before the offer deadline',
      );
      if (!taken) continue;
      logger.info('[Complaint] Offer expired without an answer', { complaintId: complaint.id, providerId });
      missedBy.push(providerId);
    }
    return missedBy;
  }

  // A provider went off duty (or was deleted): every offer they haven't answered is withdrawn
  // (no penalty) and re-offered to someone else. Jobs they already accepted
  // stay theirs.
  static async withdrawPendingOffers(providerId: string, reason = 'provider went off duty'): Promise<void> {
    const pending = await prisma.complaint.findMany({
      where:  { providerId, providerAccepted: false, stage: ComplaintStage.ENTRANCE, isDeleted: false },
      select: { id: true },
    });
    for (const { id } of pending) {
      const taken = await ComplaintService.takeBackOffer(
        id, providerId, 'ASSIGNMENT_OFFER_WITHDRAWN', reason,
      );
      if (taken) emit(() => ComplaintService.autoAssignProvider(id));
    }
  }

  // `surface` is where the provider tapped (popup / notification / overlay) —
  // only recorded on the notification-event funnel, never trusted for anything else.
  static async acceptAssignment(complaintId: string, providerId: string, surface?: string) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, providerId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');

    if (complaint.providerAccepted) throw new ApiError(400, 'Assignment already accepted');
    // A complaint cancelled while the offer was still ringing kept its
    // providerId, so the provider could "accept" a cancelled job.
    if (CLOSED_STAGES.includes(complaint.stage)) throw new ApiError(409, 'This job is no longer available');

    // Guarded on the offer still being theirs and un-accepted: if the sweep
    // expired it (or it was withdrawn) between the read above and this write,
    // the accept must not land on a complaint that's no longer theirs.
    const { count } = await prisma.complaint.updateMany({
      where: { id: complaintId, providerId, providerAccepted: false, isDeleted: false, stage: { notIn: CLOSED_STAGES } },
      data: {
        providerAccepted:   true,
        providerAcceptedAt: new Date(),
        assignmentPending:  false,
        assignmentDeadline: null,
      },
    });
    if (count === 0) throw new ApiError(409, 'This job is no longer assigned to you');
    const updated = await prisma.complaint.findUniqueOrThrow({
      where:   { id: complaintId },
      include: COMPLAINT_INCLUDE,
    });
    await resetMissedOffers(providerId);

    await logComplaintEvent({
      complaintId,
      event: 'PROVIDER_ACCEPTED',
      actorId: providerId,
      actorRole: Role.PROVIDER,
    });

    await NotificationEventService.recordServerEvent({
      userId: providerId,
      complaintId,
      event:  NotificationEventType.ACCEPTED,
      meta:   surface ? { cta: surface } : undefined,
    });
    emit(() =>
      RealtimeService.emitProviderAccepted(updated as unknown as Record<string, unknown>),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       'Provider Accepted',
        body:        'Your provider has accepted the job and is on their way.',
        type:        NotificationType.COMPLAINT,
        complaintId,
      }),
    );

    return updated;
  }

  static async rejectAssignment(complaintId: string, providerId: string, surface?: string) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, providerId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');
    // Covers force-assigned jobs (§5.2) too — those are accepted on the
    // provider's behalf and can't be declined. Same check the token path
    // (respondToAssignmentWithToken) already makes.
    if (complaint.providerAccepted) throw new ApiError(409, 'You have already accepted this job');
    // Declining a cancelled job would re-run auto-assignment on it.
    if (CLOSED_STAGES.includes(complaint.stage)) throw new ApiError(409, 'This job is no longer available');

    // Same guard as acceptAssignment — a reject racing the sweep must not
    // clear a complaint that has already moved on to someone else.
    const rejected = await prisma.$transaction(async (tx) => {
      const res = await tx.complaint.updateMany({
        where: { id: complaintId, providerId, providerAccepted: false, isDeleted: false, stage: { notIn: CLOSED_STAGES } },
        data: {
          providerId:         null,
          providerAccepted:   false,
          providerAcceptedAt: null,
          assignmentPending:  false,
          assignmentDeadline: null,
        },
      });
      if (res.count > 0) await recordRejection(tx, complaintId, providerId);
      return res.count;
    });
    if (rejected === 0) throw new ApiError(409, 'This job is no longer assigned to you');
    const updated = await prisma.complaint.findUniqueOrThrow({
      where:   { id: complaintId },
      include: COMPLAINT_INCLUDE,
    });
    // Answering (even "no") is not a missed offer.
    await resetMissedOffers(providerId);

    await logComplaintEvent({
      complaintId,
      event: 'PROVIDER_REJECTED',
      actorId: providerId,
      actorRole: Role.PROVIDER,
    });

    await NotificationEventService.recordServerEvent({
      userId: providerId,
      complaintId,
      event:  NotificationEventType.REJECTED,
      meta:   surface ? { cta: surface } : undefined,
    });
    emit(() =>
      RealtimeService.emitProviderRejected(updated as unknown as Record<string, unknown>),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       'Provider Unavailable',
        body:        'Your assigned provider could not take the job. We are finding another.',
        type:        NotificationType.COMPLAINT,
        complaintId,
      }),
    );

    // Previously a rejection just cleared providerId and stopped there — the
    // complaint silently stalled unassigned until an admin manually
    // reassigned it, despite the notification above promising "we are
    // finding another." Re-run auto-assign; it skips everyone with a
    // ComplaintRejection row for this complaint.
    emit(() => ComplaintService.autoAssignProvider(complaintId));

    return updated;
  }

  // ─── Assignment actions from the native popup (token-authenticated) ───────

  static issueAssignmentActionToken(complaintId: string, providerId: string): string {
    return jwt.sign(
      { purpose: ASSIGNMENT_ACTION_PURPOSE, complaintId, providerId },
      assignmentActionSecret(),
      { expiresIn: assignmentActionExpirySeconds() },
    );
  }

  // For the realtime-socket path: radix's JS gets the same token over its
  // normal authenticated session before handing the alert to native code.
  static async getAssignmentActionToken(complaintId: string, providerId: string): Promise<string> {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, providerId, isDeleted: false },
      select: { id: true },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');
    return ComplaintService.issueAssignmentActionToken(complaintId, providerId);
  }

  // For notification-event tracking only (NotificationEventService): native
  // code reports "delivered / shown / timed out" with the same action token,
  // possibly from an offline queue long after its 15-minute expiry. Reporting
  // can't change any state, so the expiry is relaxed to `maxAgeSec` here —
  // the signature, purpose and complaint scoping are still enforced.
  static verifyAssignmentActionTokenForTracking(
    token: string,
    maxAgeSec: number,
  ): { complaintId: string; providerId: string } {
    let claims: { purpose?: string; complaintId?: string; providerId?: string; iat?: number };
    try {
      claims = jwt.verify(token, assignmentActionSecret(), { ignoreExpiration: true }) as typeof claims;
    } catch {
      throw new ApiError(401, 'Invalid action token');
    }
    if (claims.purpose !== ASSIGNMENT_ACTION_PURPOSE || !claims.complaintId || !claims.providerId) {
      throw new ApiError(401, 'Invalid action token');
    }
    if (!claims.iat || Date.now() / 1000 - claims.iat > maxAgeSec) {
      throw new ApiError(401, 'Action token too old to report events');
    }
    return { complaintId: claims.complaintId, providerId: claims.providerId };
  }

  // Only valid while the job is still awaiting this provider's decision —
  // once accepted (or reassigned), a leaked/replayed token can't flip it.
  static async respondToAssignmentWithToken(complaintId: string, token: string, action: AssignmentAction) {
    let claims: { purpose?: string; complaintId?: string; providerId?: string };
    try {
      claims = jwt.verify(token, assignmentActionSecret()) as typeof claims;
    } catch {
      throw new ApiError(401, 'This job offer has expired. Open the app to respond.');
    }
    if (claims.purpose !== ASSIGNMENT_ACTION_PURPOSE || claims.complaintId !== complaintId || !claims.providerId) {
      throw new ApiError(401, 'Invalid job offer link');
    }

    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, isDeleted: false },
      select: { providerId: true, providerAccepted: true },
    });
    if (!complaint || complaint.providerId !== claims.providerId) {
      throw new ApiError(409, 'This job is no longer assigned to you');
    }
    if (complaint.providerAccepted) {
      throw new ApiError(409, 'You have already accepted this job');
    }

    return action === 'accept'
      ? ComplaintService.acceptAssignment(complaintId, claims.providerId, 'overlay')
      : ComplaintService.rejectAssignment(complaintId, claims.providerId, 'overlay');
  }

  // ─── Quote ────────────────────────────────────────────────────────────────

  // A provider's tier can override what they earn for a given catalogue part
  // (ServicePartTierPricing); falls back to the part's own base labour
  // (provider_cut, passed in as `baseLabour`) when the provider has no tier,
  // or the tier has no override row for this part, or that row's `labour`
  // is null (an override can set salesPrice/expense without touching labour).
  private static async resolveTierAwareLabour(
    servicePartId: string,
    providerTierId: string | null,
    baseLabour: number,
  ): Promise<number> {
    if (!providerTierId) return baseLabour;
    const override = await prisma.servicePartTierPricing.findUnique({
      where: { servicePartId_providerTierId: { servicePartId, providerTierId } },
    });
    if (!override || override.isDeleted || override.labour == null) return baseLabour;
    return toRupees(override.labour);
  }

  static async addQuote({ complaintId, requesterId, asAdmin, items, notes }: AddQuoteInput) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, ...(asAdmin ? {} : { providerId: requesterId }), isDeleted: false },
      include: {
        provider: { include: { providerProfile: { select: { providerTierId: true } } } },
        quote: { select: { status: true, totalAmount: true } },
      },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');

    // An admin can enter a quote on the provider's behalf (e.g. phoned-in
    // estimate), but there must already be a provider assigned — a quote is
    // inherently that provider's estimate, not something an admin invents
    // for an unassigned complaint.
    if (asAdmin && !complaint.providerId) {
      throw new ApiError(400, 'Assign a provider before adding a quote');
    }

    // Revision (§6.7): an admin may edit a quote that's still awaiting the
    // customer's decision — e.g. the customer asked for a cheaper option over
    // the phone. Providers can't; once submitted, their quote is the admin's
    // to adjust.
    const isRevision = complaint.stage === ComplaintStage.APPROVAL;
    if (isRevision) {
      if (!asAdmin) throw new ApiError(403, 'Only an admin can edit a quote awaiting approval');
      if (complaint.quote?.status !== QuoteStatus.PENDING) {
        throw new ApiError(400, 'Only a quote still awaiting approval can be edited');
      }
    } else if (
      complaint.stage !== ComplaintStage.QR_VALIDATED &&
      complaint.stage !== ComplaintStage.ESTIMATION
    ) {
      throw new ApiError(400, 'Quote can only be submitted after QR validation');
    }

    const providerTierId = complaint.provider?.providerProfile?.providerTierId ?? null;

    // Catalogue items (partId set) get their name/price re-resolved from the
    // CMS *now*, at estimation time — the client's own unitPrice is never
    // trusted for these, since it may have been read from a stale cache.
    // Once written into Quote.items (plain JSON), this is a permanent
    // snapshot: a later CMS price change can never retroactively change an
    // already-created quote's total, so payouts/invoices computed from it
    // stay consistent even after the CMS price moves.
    //
    // Exception: `priceOverridden` is an explicit admin backdoor for when the
    // real cost ran higher than the listed catalogue price — the client's
    // unitPrice is trusted verbatim in that case (still snapshotted the same
    // way, just sourced from the admin's own number instead of the CMS).
    //
    // `labour` — what the provider actually earns from the item, the rest
    // being the company's (parts cost + margin) — is resolved the same way
    // regardless of priceOverridden (overriding the sale price doesn't
    // change what the work itself is worth): the assigned provider's tier
    // pricing override if one exists, else the part's own base labour
    // (`provider_cut`). A custom item (no partId) has no CMS-defined split,
    // so the caller must supply both price and labour explicitly.
    //
    // Both escape hatches (priceOverridden, custom items) set the price — and
    // a custom item also sets the provider's own labour cut — so they're
    // admin-only. A provider can only quote catalogue parts at CMS prices.
    if (!asAdmin) {
      if (items.some((item) => !item.partId)) {
        throw new ApiError(403, 'Only an admin can add a custom (non-catalogue) item to a quote');
      }
      if (items.some((item) => item.priceOverridden)) {
        throw new ApiError(403, 'Only an admin can override a catalogue price');
      }
    }

    const snapshotItems = await Promise.all(
      items.map(async (item) => {
        if (!item.partId) {
          if (typeof item.labour !== 'number') {
            throw new ApiError(400, `labour is required for a custom item ("${item.name}")`);
          }
          if (item.labour > item.unitPrice) {
            throw new ApiError(400, `labour cannot exceed the unit price for "${item.name}"`);
          }
          return item;
        }

        const part = await StrapiService.fetchPartByDocumentId(item.partId);
        // Fail closed: if the CMS can't load the part, never fall back to the
        // client's unitPrice — nor, for a price override, to ₹0 provider
        // labour (the override sets the sale price, not what the work is worth).
        if (!part) throw new ApiError(502, `Couldn't load the current price for "${item.name}" — please try again`);
        const labour = await ComplaintService.resolveTierAwareLabour(
          item.partId,
          providerTierId,
          part.provider_cut ?? 0,
        );

        if (item.priceOverridden) {
          // A lowered price below the provider's labour would make a CASH job
          // net-positive for the provider (credited labour > debited total).
          if (labour > item.unitPrice) {
            throw new ApiError(
              400,
              `"${item.name}": price ₹${item.unitPrice} is below the provider's labour of ₹${labour} — use a custom item to set both`,
            );
          }
          return { ...item, labour };
        }
        return { ...item, name: part.name, unitPrice: part.face_value, labour };
      }),
    );

    // Rounded to whole paise — a float sum of paise-exact prices can still
    // drift (0.1 + 0.2), and this total is what the customer is charged.
    const totalAmount = Math.round(
      snapshotItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0) * 100,
    ) / 100;

    let quote;
    if (isRevision) {
      // Gated on the same "still pending, still in APPROVAL" condition checked
      // above — the customer can approve/reject between that read and this
      // write, and an unguarded write would silently flip their decision back
      // to PENDING with a different total.
      const { count } = await prisma.quote.updateMany({
        where: { complaintId, status: QuoteStatus.PENDING, complaint: { stage: ComplaintStage.APPROVAL } },
        data:  { items: snapshotItems, totalAmount, notes: notes ?? null },
      });
      if (count === 0) {
        throw new ApiError(409, 'The customer responded to this quote before your edit was saved — refresh to see its status');
      }
      quote = await prisma.quote.findUniqueOrThrow({ where: { complaintId } });
    } else {
      // Stage move + quote write together, and only from the stage we read —
      // an unguarded update here turned a complaint cancelled in the meantime
      // (→ REJECTED) back into APPROVAL with a fresh PENDING quote.
      quote = await prisma.$transaction(async (tx) => {
        const { count } = await tx.complaint.updateMany({
          where: { id: complaintId, stage: complaint.stage, isDeleted: false },
          data:  { stage: ComplaintStage.APPROVAL },
        });
        if (count === 0) {
          throw new ApiError(409, 'This complaint changed in the meantime. Refresh and try again.');
        }
        return tx.quote.upsert({
          where:  { complaintId },
          update: { items: snapshotItems, totalAmount, notes: notes ?? null, status: QuoteStatus.PENDING },
          create: { complaintId, items: snapshotItems, totalAmount, notes: notes ?? null },
        });
      });
    }

    // Stage is APPROVAL now (moved above; a revision was already there).
    const updatedComplaint = await prisma.complaint.findUniqueOrThrow({
      where: { id: complaintId },
      include: COMPLAINT_INCLUDE,
    });

    await logComplaintEvent({
      complaintId,
      event: isRevision ? 'QUOTE_UPDATED' : 'QUOTE_ADDED',
      fromStage: complaint.stage,
      toStage: ComplaintStage.APPROVAL,
      actorId: requesterId,
      actorRole: asAdmin ? Role.ADMIN : Role.PROVIDER,
      metadata: isRevision ? { totalAmount, previousTotal: complaint.quote?.totalAmount ?? null } : { totalAmount },
    });

    emit(() =>
      RealtimeService.emitQuoteAdded(updatedComplaint as unknown as Record<string, unknown>, isRevision),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       isRevision ? 'Quote Updated' : 'Quote Ready',
        body:        isRevision
          ? `Your quote was updated to ₹${totalAmount.toFixed(2)}. Please review and approve.`
          : `Your provider submitted a quote of ₹${totalAmount.toFixed(2)}. Please review and approve.`,
        type:        NotificationType.COMPLAINT,
        complaintId,
        metadata:    { totalAmount },
      }),
    );

    return { complaint: updatedComplaint, quote };
  }

  // Applies a customer's approve/reject only if the complaint is still in
  // APPROVAL with a PENDING quote. The old plain update() let a response that
  // raced a cancellation (→ REJECTED) resurrect the job, and a double approve
  // on a zero quote record the work history twice.
  private static async claimQuoteResponse(
    complaintId: string,
    complaintData: Prisma.ComplaintUpdateManyMutationInput,
    quoteStatus: QuoteStatus,
  ) {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.complaint.updateMany({
        where: {
          id:        complaintId,
          stage:     ComplaintStage.APPROVAL,
          isDeleted: false,
          quote:     { status: QuoteStatus.PENDING },
        },
        data: complaintData,
      });
      if (count === 0) {
        throw new ApiError(409, 'This quote is no longer pending approval. Refresh and try again.');
      }
      await tx.quote.update({ where: { complaintId }, data: { status: quoteStatus } });
      return tx.complaint.findUniqueOrThrow({ where: { id: complaintId }, include: COMPLAINT_INCLUDE });
    });
  }

  static async respondToQuote({ complaintId, userId, approved, rejectionReason, asAdmin }: RespondToQuoteInput) {
    const complaint = await prisma.complaint.findFirst({
      where:   { id: complaintId, ...(asAdmin ? {} : { userId }), isDeleted: false },
      include: { quote: true },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');
    if (!complaint.quote) throw new ApiError(400, 'No quote found for this complaint');
    if (complaint.stage !== ComplaintStage.APPROVAL) {
      throw new ApiError(400, 'No quote pending approval');
    }

    if (approved) {
      // Non-zero quotes move to IN_PROGRESS — the provider is now expected to
      // actually do the repair before calling completeService() to advance to
      // PAYMENT. Zero-amount quotes skip both (nothing to pay for), same as before.
      const nextStage =
        complaint.quote.totalAmount.isZero()
          ? ComplaintStage.COMPLETED
          : ComplaintStage.IN_PROGRESS;

      const updatedComplaint = await ComplaintService.claimQuoteResponse(
        complaintId,
        { stage: nextStage },
        QuoteStatus.APPROVED,
      );

      await logComplaintEvent({
        complaintId,
        event: 'QUOTE_APPROVED',
        fromStage: ComplaintStage.APPROVAL,
        toStage: nextStage,
        actorId: userId,
        actorRole: asAdmin ? Role.ADMIN : Role.CUSTOMER,
      });

      emit(() =>
        RealtimeService.emitQuoteResponded(
          updatedComplaint as unknown as Record<string, unknown>,
          true,
        ),
      );
      emit(() =>
        NotificationService.sendToUser({
          userId:      complaint.providerId!,
          title:       'Quote Approved',
          body:        'The customer approved your quote. Please proceed with the service.',
          type:        NotificationType.COMPLAINT,
          complaintId,
        }),
      );

      if (nextStage === ComplaintStage.COMPLETED) {
        const links = await prisma.complaintDevice.findMany({ where: { complaintId }, select: { deviceId: true } });
        await ComplaintService.recordServiceCompletionHistory(links.map((l) => l.deviceId), complaint.quote.items);
      }

      return updatedComplaint;
    } else {
      // Rejected — customer declined the quote, close the complaint
      const updatedComplaint = await ComplaintService.claimQuoteResponse(
        complaintId,
        {
          stage:           ComplaintStage.REJECTED,
          rejectionReason: rejectionReason ?? null,
          rejectedAt:      new Date(),
          rejectedBy:      userId,
        },
        QuoteStatus.REJECTED,
      );

      await logComplaintEvent({
        complaintId,
        event: 'QUOTE_REJECTED',
        fromStage: ComplaintStage.APPROVAL,
        toStage: ComplaintStage.REJECTED,
        actorId: userId,
        actorRole: asAdmin ? Role.ADMIN : Role.CUSTOMER,
        ...(rejectionReason && { metadata: { rejectionReason } }),
      });

      emit(() =>
        RealtimeService.emitQuoteResponded(
          updatedComplaint as unknown as Record<string, unknown>,
          false,
        ),
      );
      emit(() =>
        NotificationService.sendToUser({
          userId:      complaint.providerId!,
          title:       'Quote Rejected',
          body:        rejectionReason
            ? `Customer rejected the quote: "${rejectionReason}". The complaint has been closed.`
            : 'Customer rejected the quote. The complaint has been closed.',
          type:        NotificationType.COMPLAINT,
          complaintId,
        }),
      );

      return updatedComplaint;
    }
  }

  // ─── Link Device ──────────────────────────────────────────────────────────

  // A provider identifies the physical units on-site — each item either
  // points at a device the customer already owns (deviceId) or describes a
  // brand-new one to create (deviceKey + metadata), matching the same
  // validation DeviceService.addDevice applies. Devices never need to
  // pre-exist at complaint-creation time; this is where they actually get
  // created/linked.
  static async linkDevice({ complaintId, requesterId, requesterRole, devices }: LinkDeviceInput) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    // 404, not 403 — standardized 2026-09-12, see getById for rationale.
    if (requesterRole === Role.PROVIDER) {
      if (complaint.providerId !== requesterId) {
        throw new ApiError(404, 'Complaint not found or not assigned to you');
      }
    } else if (requesterRole !== Role.ADMIN) {
      if (complaint.userId !== requesterId) {
        throw new ApiError(404, 'Complaint not found');
      }
    }

    if (complaint.stage === ComplaintStage.COMPLETED || complaint.stage === ComplaintStage.REJECTED) {
      throw new ApiError(400, 'This complaint is already closed');
    }

    const linkedDeviceIds: string[] = [];
    for (const item of devices) {
      if (item.deviceId) {
        // Existing device — must belong to the complaint's customer.
        const device = await prisma.device.findFirst({
          where: { id: item.deviceId, userId: complaint.userId, isDeleted: false },
        });
        if (!device) throw new ApiError(404, 'Device not found');
        linkedDeviceIds.push(device.id);
        continue;
      }

      // Brand-new device — validate its metadata the same way DeviceService.addDevice does.
      const deviceKey = item.deviceKey as DeviceKey;
      const validator = DEVICE_META_VALIDATORS[deviceKey];
      if (!validator) throw new ApiError(400, `Unknown device key: ${deviceKey}`);

      const parsed = validator.safeParse(item.metadata ?? {});
      if (!parsed.success) throw new ApiError(400, describeZodError(parsed.error), parsed.error.issues);

      const created = await prisma.device.create({
        data: {
          userId:    complaint.userId,
          addressId: complaint.addressId,
          deviceKey,
          type:      DEVICE_KEY_TO_TYPE[deviceKey],
          imageUrl:  item.imageUrl ?? null,
          metadata:  parsed.data,
        },
      });
      linkedDeviceIds.push(created.id);
    }

    await prisma.complaintDevice.createMany({
      data: linkedDeviceIds.map((deviceId) => ({ complaintId, deviceId })),
      skipDuplicates: true,
    });

    // Only QR_VALIDATED → ESTIMATION is a stage change here, and it's a guarded
    // write. This used to write back the stage read at the top unconditionally,
    // so a settlement (PAYMENT → COMPLETED) or a quote (→ APPROVAL) landing in
    // between got reverted — a COMPLETED job could go back to PAYMENT and be
    // settled (and the provider credited) a second time.
    let wasQrValidated = false;
    if (complaint.stage === ComplaintStage.QR_VALIDATED) {
      const { count } = await prisma.complaint.updateMany({
        where: { id: complaintId, stage: ComplaintStage.QR_VALIDATED },
        data:  { stage: ComplaintStage.ESTIMATION },
      });
      wasQrValidated = count > 0;
      if (wasQrValidated) {
        await logComplaintEvent({
          complaintId,
          event:     'STAGE_CHANGED',
          fromStage: ComplaintStage.QR_VALIDATED,
          toStage:   ComplaintStage.ESTIMATION,
          actorId:   requesterId,
          actorRole: requesterRole,
        });
      }
    }
    const updated = await prisma.complaint.findUniqueOrThrow({
      where: { id: complaintId },
      include: COMPLAINT_INCLUDE,
    });

    // Devices can also be linked by an admin from watchtower — the assigned
    // provider's copy of this complaint (and its stage) must refresh either way.
    emit(() =>
      wasQrValidated
        ? RealtimeService.emitStageChanged(
            updated as unknown as Record<string, unknown>,
            ComplaintStage.QR_VALIDATED,
            ComplaintStage.ESTIMATION,
          )
        : RealtimeService.emitComplaintUpdated(updated as unknown as Record<string, unknown>),
    );

    if (wasQrValidated) {
      emit(() =>
        NotificationService.sendToUser({
          userId:      complaint.userId,
          title:       'Inspection Started',
          body:        'Your technician has identified the appliance and started the inspection.',
          type:        NotificationType.SERVICE,
          complaintId,
        }),
      );
    }

    return updated;
  }

  // ─── Entry QR ─────────────────────────────────────────────────────────────

  static async generateEntryQr(complaintId: string, userId: string) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, userId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    if (
      complaint.stage !== ComplaintStage.ENTRANCE &&
      complaint.stage !== ComplaintStage.QR_VALIDATED
    ) {
      throw new ApiError(400, 'QR can only be generated during entry stage');
    }

    const token    = randomUUID();
    const expiresAt = generateQrExpiry();

    await prisma.complaint.update({
      where: { id: complaintId },
      data: { entryQrToken: token, entryQrExpiresAt: expiresAt },
    });

    return { token, expiresAt };
  }

  static async validateEntryQr({ complaintId, token, providerId }: ValidateQrInput) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, providerId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');

    if (complaint.stage !== ComplaintStage.ENTRANCE) {
      throw new ApiError(400, 'QR already validated');
    }
    // An un-accepted offer can still be taken back (expiry sweep, going off
    // duty) — but only while in ENTRANCE. Scanning in before accepting moved
    // the job out of reach of both, leaving it "not accepted" forever.
    if (!complaint.providerAccepted) {
      throw new ApiError(400, 'Accept this job before scanning the entry QR');
    }
    if (complaint.entryQrToken !== token) {
      throw new ApiError(400, 'Invalid QR token');
    }
    if (!complaint.entryQrExpiresAt || complaint.entryQrExpiresAt < new Date()) {
      throw new ApiError(400, 'QR token has expired. Ask the customer to regenerate.');
    }

    const updated = await prisma.complaint.update({
      where: { id: complaintId },
      data: {
        stage:           ComplaintStage.QR_VALIDATED,
        entryQrToken:    null,
        entryQrExpiresAt: null,
      },
      include: COMPLAINT_INCLUDE,
    });

    await logComplaintEvent({
      complaintId,
      event: 'STAGE_CHANGED',
      fromStage: ComplaintStage.ENTRANCE,
      toStage: ComplaintStage.QR_VALIDATED,
      actorId: providerId,
      actorRole: Role.PROVIDER,
    });

    emit(() =>
      RealtimeService.emitStageChanged(
        updated as unknown as Record<string, unknown>,
        ComplaintStage.ENTRANCE,
        ComplaintStage.QR_VALIDATED,
      ),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       'Provider Arrived',
        body:        'Your provider has verified their arrival. Service is starting.',
        type:        NotificationType.COMPLAINT,
        complaintId,
      }),
    );

    return updated;
  }

  // ─── WhatsApp Nudge ───────────────────────────────────────────────────────

  /** Admin-triggered WhatsApp message asking the customer to track an open
   *  ticket in the app. Closed (COMPLETED/REJECTED) tickets can't be nudged. */
  static async nudgeCustomerOnWhatsApp(complaintId: string, adminId: string) {
    const complaint = await prisma.complaint.findFirst({
      where:   { id: complaintId, isDeleted: false },
      include: { user: { select: { phoneNo: true } } },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    if (complaint.stage === ComplaintStage.COMPLETED || complaint.stage === ComplaintStage.REJECTED) {
      throw new ApiError(400, 'Cannot nudge the customer on a closed complaint');
    }
    if (!complaint.user.phoneNo) throw new ApiError(400, 'Customer has no phone number');

    // Same short ID watchtower and radix show, so the customer quotes the one admins/providers see.
    const ticketId = `#${complaint.id.slice(-5)}`;
    const text = [
      `Service Ticket Raised - ${ticketId}`,
      'Track your ticket status and get real-time updates directly in the mobile app.',
      '',
      'Playstore App - https://play.google.com/store/apps/details?id=com.serwise',
      '',
      'Thanks,',
      'Serwise Team.',
    ].join('\n');

    await WhatsAppService.sendText(complaint.user.phoneNo, text);

    await logComplaintEvent({
      complaintId,
      event:     'WHATSAPP_NUDGE_SENT',
      actorId:   adminId,
      actorRole: Role.ADMIN,
    });

    return { message: 'WhatsApp nudge sent to customer' };
  }

  static async requestEntranceScan(complaintId: string, providerId: string) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, providerId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');

    if (complaint.stage !== ComplaintStage.ENTRANCE) {
      throw new ApiError(400, 'Entry scan only applicable during ENTRANCE stage');
    }

    // Generate/refresh token if missing or expired
    const isExpired = !complaint.entryQrExpiresAt || complaint.entryQrExpiresAt < new Date();
    let token = complaint.entryQrToken;

    if (!token || isExpired) {
      token = randomUUID();
      await prisma.complaint.update({
        where: { id: complaintId },
        data:  { entryQrToken: token, entryQrExpiresAt: generateQrExpiry() },
      });
    }

    emit(() =>
      RealtimeService.emitQrScanRequested(
        complaint as unknown as Record<string, unknown>,
        token!,
      ),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       'Show Your QR Code',
        body:        'Your provider is at your location and needs to scan your QR code.',
        type:        NotificationType.COMPLAINT,
        complaintId,
      }),
    );

    return { message: 'Scan request sent to customer' };
  }

  // ─── Reopen ───────────────────────────────────────────────────────────────

  static async reopenComplaint({
    complaintId,
    userId,
    asAdmin,
    title,
    notes,
    addressId,
  }: ReopenComplaintInput): Promise<ComplaintWithRelations> {
    const original = await prisma.complaint.findFirst({
      where: { id: complaintId, ...(asAdmin ? {} : { userId }), isDeleted: false },
    });
    if (!original) throw new ApiError(404, 'Complaint not found');

    if (
      original.stage !== ComplaintStage.COMPLETED &&
      original.stage !== ComplaintStage.REJECTED
    ) {
      throw new ApiError(400, 'Only completed or rejected complaints can be reopened');
    }

    const ownerId = asAdmin ? original.userId : userId;
    const targetAddressId = addressId ?? original.addressId;

    // The address must be one of the customer's active addresses (same rule
    // and lock as createComplaint) — otherwise a job could be dispatched to
    // someone else's address, or to a home the customer has moved out of.
    let newComplaint = await prisma.$transaction(async (tx) => {
      await AddressService.lockAddress(tx, targetAddressId);
      const address = await tx.address.findFirst({ where: { id: targetAddressId, userId: ownerId } });
      if (!address) throw new ApiError(404, 'Address not found');
      if (address.isDeleted) {
        // Distinct code so clients can ask for the new address and retry.
        throw new ApiError(
          409,
          addressId
            ? 'This address is no longer active. Choose another address.'
            : 'The original address is no longer active. Choose the address for this visit.',
          { code: 'ADDRESS_ARCHIVED' },
        );
      }

      return tx.complaint.create({
        data: {
          userId:    ownerId,
          title:     title ?? original.title,
          notes:     notes ?? null,
          addressId: targetAddressId,
          groupId:   original.groupId,
          requestedDevices: original.requestedDevices ?? Prisma.JsonNull,
          stage:     ComplaintStage.ENTRANCE,
          parentId:  complaintId,
        },
        include: COMPLAINT_INCLUDE,
      });
    });

    // Carry over whichever physical devices were already identified on the
    // original complaint — the reopened job is presumably about the same units.
    const originalLinks = await prisma.complaintDevice.findMany({ where: { complaintId }, select: { deviceId: true } });
    if (originalLinks.length > 0) {
      await prisma.complaintDevice.createMany({
        data: originalLinks.map((l) => ({ complaintId: newComplaint.id, deviceId: l.deviceId })),
        skipDuplicates: true,
      });
      // Re-fetch — the object above was fetched before these links existed,
      // so its `devices` include would otherwise come back empty.
      newComplaint = await prisma.complaint.findUniqueOrThrow({
        where: { id: newComplaint.id },
        include: COMPLAINT_INCLUDE,
      });
    }

    await logComplaintEvent({
      complaintId: newComplaint.id,
      event: 'REOPENED',
      toStage: ComplaintStage.ENTRANCE,
      actorId: userId,
      actorRole: asAdmin ? Role.ADMIN : Role.CUSTOMER,
      metadata: { originalComplaintId: complaintId },
    });

    emit(() =>
      NotificationService.sendToUser({
        userId: ownerId,
        title: 'Complaint Reopened',
        body:  'Your complaint has been reopened. We are finding a provider.',
        type:  NotificationType.COMPLAINT,
        complaintId: newComplaint.id,
      }),
    );

    // The notification above promises "we are finding a provider" — this is
    // a fresh complaint created via a raw prisma.complaint.create (not the
    // createComplaint() path), so it never actually triggered auto-assign
    // without this call. Same class of gap as rejectAssignment.
    emit(() => ComplaintService.autoAssignProvider(newComplaint.id, []));

    return newComplaint;
  }

  // ─── Dev: force-advance stage (non-production only) ──────────────────────

  static async devAdvance(complaintId: string): Promise<ComplaintWithRelations> {
    const complaint = await prisma.complaint.findFirst({
      where:   { id: complaintId, isDeleted: false },
      include: COMPLAINT_INCLUDE,
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    // Step 1: if no provider, assign one and accept
    if (!complaint.providerId || !complaint.providerAccepted) {
      let providerId = complaint.providerId;
      if (!providerId) {
        const provider = await prisma.user.findFirst({
          where: { role: Role.PROVIDER, isActive: true, isDeleted: false },
        });
        if (!provider) throw new ApiError(400, 'No providers available to auto-assign');
        providerId = provider.id;
      }
      return prisma.complaint.update({
        where: { id: complaintId },
        data: {
          providerId,
          providerAccepted:   true,
          providerAcceptedAt: new Date(),
        },
        include: COMPLAINT_INCLUDE,
      });
    }

    // Step 2: advance based on current stage
    switch (complaint.stage) {
      case ComplaintStage.ENTRANCE:
        return prisma.complaint.update({
          where: { id: complaintId },
          data:  { stage: ComplaintStage.QR_VALIDATED, entryQrToken: null, entryQrExpiresAt: null },
          include: COMPLAINT_INCLUDE,
        });

      // QR_VALIDATED and ESTIMATION are both provider-side steps — advance through
      // both in one go and land on APPROVAL so the customer sees the quote UI.
      case ComplaintStage.QR_VALIDATED:
      case ComplaintStage.ESTIMATION: {
        const totalAmount = 500;
        await prisma.quote.upsert({
          where:  { complaintId },
          update: { items: [{ name: 'Dev Test Service', unitPrice: totalAmount, quantity: 1 }], totalAmount, notes: '[DEV] Auto-generated quote', status: QuoteStatus.PENDING },
          create: { complaintId, items: [{ name: 'Dev Test Service', unitPrice: totalAmount, quantity: 1 }], totalAmount, notes: '[DEV] Auto-generated quote' },
        });
        return prisma.complaint.update({
          where: { id: complaintId },
          data:  { stage: ComplaintStage.APPROVAL },
          include: COMPLAINT_INCLUDE,
        });
      }

      case ComplaintStage.APPROVAL: {
        const [updated] = await prisma.$transaction([
          prisma.complaint.update({
            where: { id: complaintId },
            data:  { stage: ComplaintStage.IN_PROGRESS },
            include: COMPLAINT_INCLUDE,
          }),
          prisma.quote.update({
            where: { complaintId },
            data:  { status: QuoteStatus.APPROVED },
          }),
        ]);
        return updated as ComplaintWithRelations;
      }

      case ComplaintStage.IN_PROGRESS:
        return prisma.complaint.update({
          where: { id: complaintId },
          data:  { stage: ComplaintStage.PAYMENT },
          include: COMPLAINT_INCLUDE,
        });

      case ComplaintStage.PAYMENT:
        return prisma.complaint.update({
          where: { id: complaintId },
          data:  { stage: ComplaintStage.COMPLETED },
          include: COMPLAINT_INCLUDE,
        });

      default:
        throw new ApiError(400, `Cannot advance from stage ${complaint.stage}`);
    }
  }

  // ─── Complete Service (provider marks the repair itself done) ────────────

  // `asAdmin`: an admin marks the work done from watchtower on the assigned
  // provider's behalf (e.g. the provider phoned it in) — skips the providerId
  // ownership filter, same model as addQuote's asAdmin.
  static async completeService(complaintId: string, requesterId: string, asAdmin = false) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, ...(asAdmin ? {} : { providerId: requesterId }), isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');
    if (complaint.stage !== ComplaintStage.IN_PROGRESS) {
      throw new ApiError(400, 'Complaint is not in progress');
    }

    // Guarded write — the provider (radix) and an admin (watchtower) can now
    // both press this; only one transition may happen.
    const claimed = await prisma.complaint.updateMany({
      where: { id: complaintId, stage: ComplaintStage.IN_PROGRESS, isDeleted: false },
      data:  { stage: ComplaintStage.PAYMENT },
    });
    if (claimed.count === 0) throw new ApiError(409, 'Work on this complaint was already marked complete');

    const updated = await prisma.complaint.findUniqueOrThrow({
      where:   { id: complaintId },
      include: COMPLAINT_INCLUDE,
    });

    await logComplaintEvent({
      complaintId,
      event: 'STAGE_CHANGED',
      fromStage: ComplaintStage.IN_PROGRESS,
      toStage: ComplaintStage.PAYMENT,
      actorId: requesterId,
      actorRole: asAdmin ? Role.ADMIN : Role.PROVIDER,
    });

    emit(() =>
      RealtimeService.emitStageChanged(
        updated as unknown as Record<string, unknown>,
        ComplaintStage.IN_PROGRESS,
        ComplaintStage.PAYMENT,
      ),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       'Repair Completed',
        body:        'Your device has been repaired. Please complete payment to close the request.',
        type:        NotificationType.COMPLAINT,
        complaintId,
      }),
    );

    return updated;
  }

  // ─── Complete Payment ─────────────────────────────────────────────────────

  // Auto-records a REPAIR (or FILTER_CHANGE, if the quote looks filter-related)
  // work-history entry against every device linked to the complaint whenever
  // a service completes — a complaint can now cover multiple devices (all in
  // the same DeviceTypeGroup), so this records one entry per device.
  private static async recordServiceCompletionHistory(
    deviceIds: string[],
    quoteItems: unknown,
  ): Promise<void> {
    if (deviceIds.length === 0) return;
    try {
      const event = isFilterRelatedQuote(quoteItems) ? WorkHistoryEvent.FILTER_CHANGE : WorkHistoryEvent.REPAIR;
      await prisma.deviceWorkHistory.createMany({
        data: deviceIds.map((deviceId) => ({ deviceId, event, eventDate: new Date() })),
      });
    } catch (error) {
      logger.error('Failed to record service completion history', { error, deviceIds });
    }
  }

  static async completePayment({ complaintId, providerId, method, amount }: CompletePaymentInput) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, providerId, isDeleted: false },
      include: { quote: true },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');
    if (complaint.stage !== ComplaintStage.PAYMENT) {
      throw new ApiError(400, 'Complaint is not in PAYMENT stage');
    }

    return ComplaintService.settlePayment({
      complaint,
      method,
      actorId:        providerId,
      actorRole:      Role.PROVIDER,
      expectedAmount: amount,
    });
  }

  // ─── Admin: record a cash payment from watchtower ─────────────────────────
  // collectedBy COMPANY: the customer paid the office directly. The company,
  // not the provider, holds the cash, so the provider is credited their
  // labour with no cash-offset debit.
  // collectedBy PROVIDER: the provider took the cash on-site but never pressed
  // Cash Collect in radix. Settles as method CASH, identical to the
  // provider's own action (labour credit + full-amount offset debit); only the
  // logged actor differs.

  static async recordCashPayment({ complaintId, adminId, collectedBy, note, amount }: RecordCashPaymentInput) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, isDeleted: false },
      include: { quote: true },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');
    if (complaint.stage !== ComplaintStage.PAYMENT) {
      throw new ApiError(400, 'Cash can only be recorded once the job is awaiting payment');
    }
    if (!complaint.quote || complaint.quote.totalAmount.lessThanOrEqualTo(0)) {
      throw new ApiError(400, 'This complaint has no payable quote');
    }

    return ComplaintService.settlePayment({
      complaint,
      method:             collectedBy === 'PROVIDER' ? 'CASH' : 'ADMIN_CASH',
      actorId:            adminId,
      actorRole:          Role.ADMIN,
      expectedAmount:     amount,
      customerLedgerMeta: { collectedBy: 'ADMIN', adminId, ...(note && { note }) },
      logMetadata:        { collectedBy, recordedByAdmin: true, ...(note && { note }) },
    });
  }

  // ─── Customer: pay (part of) a finished job from the Serwise wallet ───────
  // The provider shows a QR that opens this job in the serwise app; the
  // customer picks how much of their balance to use. Paying everything that's
  // remaining closes the job; anything less just lowers what UPI / cash still
  // has to collect.

  static async payFromWallet(input: PayFromWalletInput): Promise<PayFromWalletResult> {
    const { complaintId, userId, idempotencyKey } = input;
    const amount = toRupees(input.amount);

    const load = () => prisma.complaint.findFirst({
      where:   { id: complaintId, userId, isDeleted: false },
      include: { quote: true },
    });
    const result = async (): Promise<PayFromWalletResult> => {
      const [row, wallet] = await Promise.all([load(), prisma.wallet.findUnique({ where: { userId } })]);
      const total      = toRupees(row?.quote?.totalAmount);
      const walletPaid = toRupees(row?.walletPaidAmount);
      const completed  = row?.stage === ComplaintStage.COMPLETED;
      return {
        paid: amount,
        walletPaid,
        totalAmount:   total,
        remaining:     completed ? 0 : toRupees(money(total).minus(walletPaid)),
        walletBalance: toRupees(wallet?.balance),
        completed,
      };
    };

    const complaint = await load();
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    // Before the stage check: the first attempt may have closed the job.
    if (await WalletService.findComplaintPaymentReplay(userId, complaintId, amount, idempotencyKey)) return result();

    if (complaint.stage === ComplaintStage.COMPLETED) throw new ApiError(409, 'This job has already been paid');
    if (complaint.stage !== ComplaintStage.PAYMENT) throw new ApiError(400, 'This job is not ready for payment yet');
    if (!complaint.providerId) throw new ApiError(400, 'Complaint has no assigned provider');

    const remaining = toRupees(money(complaint.quote?.totalAmount ?? 0).minus(complaint.walletPaidAmount));
    if (amount > remaining) throw new ApiError(400, `Only ₹${remaining} is remaining for this job`);
    const wallet = await prisma.wallet.findUnique({ where: { userId } });
    if (wallet && !wallet.isActive) throw new ApiError(403, 'Your wallet is inactive — please contact support');
    if (!wallet || wallet.balance.lessThan(amount)) throw new ApiError(400, 'Insufficient wallet balance');

    // A UPI payment that has already landed will settle the job — don't also
    // take wallet money for it.
    const upiInFlight = await prisma.paymentOrder.findFirst({
      where: {
        purpose:   COMPLAINT_QR_PURPOSE,
        status:    PaymentOrderStatus.PROCESSING,
        isDeleted: false,
        meta:      { path: ['complaintId'], equals: complaintId },
      },
      select: { id: true },
    });
    if (upiInFlight) throw new ApiError(409, 'A UPI payment for this job is being processed. Please wait a moment.');

    // The open UPI QR is for the old remaining amount. Closed before the wallet
    // is charged, so the customer can't pay both.
    await ComplaintService.closeOutstandingPaymentQrs(complaintId);

    const ledgerMeta = { method: 'WALLET', idempotencyKey };

    if (amount === remaining) {
      try {
        await ComplaintService.settlePayment({
          complaint,
          method:             'WALLET',
          actorId:            userId,
          actorRole:          Role.CUSTOMER,
          expectedAmount:     amount,
          customerLedgerMeta: ledgerMeta,
        });
      } catch (err) {
        // Lost to a simultaneous retry of this same request: that one paid.
        if (await WalletService.findComplaintPaymentReplay(userId, complaintId, amount, idempotencyKey)) return result();
        throw err;
      }
      return result();
    }

    const applied = await withSerializableRetry(() => prisma.$transaction(
      async (tx) => {
        if (await WalletService.findComplaintPaymentReplay(userId, complaintId, amount, idempotencyKey, tx)) return false;

        const { count } = await tx.complaint.updateMany({
          where: { id: complaintId, stage: ComplaintStage.PAYMENT, isDeleted: false },
          data:  { walletPaidAmount: { increment: amount } },
        });
        if (count === 0) throw new ApiError(409, 'This job has already been paid');

        const { walletPaidAmount } = await tx.complaint.findUniqueOrThrow({
          where: { id: complaintId }, select: { walletPaidAmount: true },
        });
        // Another wallet payment got in between: this one would now finish or
        // overpay the job, which isn't what the customer was shown.
        if (walletPaidAmount.greaterThanOrEqualTo(complaint.quote!.totalAmount)) {
          throw new ApiError(409, 'The remaining amount changed. Please check it and try again.');
        }
        await WalletService.debitCustomerForComplaintPayment(userId, amount, complaintId, tx, ledgerMeta);
        return true;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ), 'Complaint wallet payment');

    const paid = await result();
    if (!applied) return paid;

    await logComplaintEvent({
      complaintId,
      event:     'WALLET_PAYMENT_RECEIVED',
      actorId:   userId,
      actorRole: Role.CUSTOMER,
      metadata:  { amount, remaining: paid.remaining },
    });

    // radix may have asked for a new QR while the payment above was running.
    await ComplaintService.closeOutstandingPaymentQrs(complaintId, { keepAmountPaise: toPaise(paid.remaining) });

    const updated = await prisma.complaint.findUniqueOrThrow({ where: { id: complaintId }, include: COMPLAINT_INCLUDE });
    emit(() => RealtimeService.emitWalletPayment(updated as unknown as Record<string, unknown>, {
      amount, remaining: paid.remaining,
    }));

    return paid;
  }

  // ─── Provider: fixed-amount UPI QR for what's remaining ───────────────────
  // Locked to the quote total minus anything already paid from the customer's
  // wallet. Reuses the complaint's still-open QR when it's for the same amount
  // and not about to expire, so re-opening the screen doesn't mint new QRs.

  static async getPaymentQr(complaintId: string, providerId: string): Promise<ComplaintPaymentQr> {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, providerId, isDeleted: false },
      include: { quote: true },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found or not assigned to you');
    if (complaint.stage !== ComplaintStage.PAYMENT) {
      throw new ApiError(400, 'Complaint is not in PAYMENT stage');
    }
    const remaining = money(complaint.quote?.totalAmount ?? 0).minus(complaint.walletPaidAmount);
    if (remaining.lessThanOrEqualTo(0)) throw new ApiError(400, 'This complaint has no payable quote');

    const amountPaise     = toPaise(remaining);
    const remainingAmount = toRupees(remaining);

    const existing = await prisma.paymentOrder.findFirst({
      where: {
        purpose:   COMPLAINT_QR_PURPOSE,
        status:    PaymentOrderStatus.PENDING,
        isDeleted: false,
        meta:      { path: ['complaintId'], equals: complaintId },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) {
      const meta = existing.meta as PaymentQrMeta;
      if (existing.amount === amountPaise && meta.closeBy * 1000 - Date.now() > PAYMENT_QR_MIN_REMAINING_MS) {
        // QRs created before the UPI string was decoded server-side — decode
        // now so radix shows a plain QR instead of Razorpay's poster image.
        if (!meta.imageContent) {
          const imageContent = await RazorpayQrService.decodeUpiString(meta.imageUrl);
          if (imageContent) {
            meta.imageContent = imageContent;
            await prisma.paymentOrder.update({ where: { id: existing.id }, data: { meta } });
          }
        }
        return ComplaintService.toPaymentQr(existing.razorpayOrderId, remainingAmount, meta);
      }
    }

    // Anything still open for this complaint is stale (near expiry) — close
    // it so the customer can't pay an old QR after we hand out a new one.
    await ComplaintService.closeOutstandingPaymentQrs(complaintId);

    const qr = await RazorpayQrService.createFixedAmountQr({
      amountPaise,
      description: `Serwise service #${complaintId.slice(-5).toUpperCase()}`,
      closeBy:     Math.floor(Date.now() / 1000) + PAYMENT_QR_TTL_MINUTES * 60,
      notes:       { complaintId, purpose: COMPLAINT_QR_PURPOSE },
    });

    const meta: PaymentQrMeta = {
      complaintId,
      providerId,
      imageUrl:     qr.imageUrl,
      imageContent: qr.imageContent,
      closeBy:      qr.closeBy,
    };
    await prisma.paymentOrder.create({
      data: {
        userId:          complaint.userId,
        razorpayOrderId: qr.id,
        amount:          amountPaise,
        purpose:         COMPLAINT_QR_PURPOSE,
        meta,
        status:          PaymentOrderStatus.PENDING,
      },
    });

    logger.info('[Complaint] Payment QR created', { complaintId, qrId: qr.id, amountPaise });
    return ComplaintService.toPaymentQr(qr.id, remainingAmount, meta);
  }

  private static toPaymentQr(qrId: string, amount: number, meta: PaymentQrMeta): ComplaintPaymentQr {
    return {
      qrId,
      amount,
      imageUrl:     meta.imageUrl,
      imageContent: meta.imageContent,
      expiresAt:    new Date(meta.closeBy * 1000).toISOString(),
    };
  }

  // Closes every still-open payment QR for a complaint (optionally sparing the
  // one that was just paid) — called whenever the complaint gets settled, so a
  // customer can't also pay a leftover QR after paying cash. Never throws:
  // closing is a safety net, not part of the settlement itself.
  private static async closeOutstandingPaymentQrs(
    complaintId: string,
    { exceptQrId, keepAmountPaise }: { exceptQrId?: string; keepAmountPaise?: number } = {},
  ): Promise<void> {
    try {
      const open = await prisma.paymentOrder.findMany({
        where: {
          purpose:   COMPLAINT_QR_PURPOSE,
          status:    PaymentOrderStatus.PENDING,
          isDeleted: false,
          meta:      { path: ['complaintId'], equals: complaintId },
          ...(exceptQrId && { razorpayOrderId: { not: exceptQrId } }),
          ...(keepAmountPaise !== undefined && { amount: { not: keepAmountPaise } }),
        },
      });
      for (const order of open) {
        // Claim first so a webhook landing at the same moment can't also
        // process this QR (it only claims PENDING rows).
        const claimed = await prisma.paymentOrder.updateMany({
          where: { id: order.id, status: PaymentOrderStatus.PENDING },
          data:  { status: PaymentOrderStatus.FAILED },
        });
        if (claimed.count > 0) await RazorpayQrService.closeQr(order.razorpayOrderId);
      }
    } catch (error) {
      logger.error('[Complaint] Failed to close outstanding payment QRs', { error, complaintId });
    }
  }

  // ─── Webhook: customer paid the provider's UPI QR ─────────────────────────

  static async settleViaUpiQr({ complaintId, qrId, razorpayPaymentId, amountPaidPaise }: SettleViaUpiQrInput) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, isDeleted: false },
      include: { quote: true },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');
    if (complaint.stage !== ComplaintStage.PAYMENT) {
      throw new ApiError(409, `Complaint is ${complaint.stage}, no longer awaiting payment`);
    }
    // Exact, not "at least": the QR amount is fixed, so more than what's
    // remaining means the wallet covered part of it at the same moment. That
    // goes to support to refund instead of silently keeping the extra.
    const expectedPaise = toPaise(money(complaint.quote?.totalAmount ?? 0).minus(complaint.walletPaidAmount));
    if (amountPaidPaise !== expectedPaise) {
      throw new ApiError(400, `Paid ₹${amountPaidPaise / 100}, expected ₹${expectedPaise / 100}`);
    }

    return ComplaintService.settlePayment({
      complaint,
      method:             'UPI_QR',
      actorId:            null,
      actorRole:          null,
      customerLedgerMeta: { razorpayPaymentId, qrId },
      logMetadata:        { razorpayPaymentId, qrId },
      expectedAmount:     amountPaidPaise / 100,
      exceptQrId:         qrId,
    });
  }

  // ─── Shared settlement: PAYMENT → COMPLETED + all wallet movements ────────

  private static async settlePayment(params: {
    complaint:           Complaint & { quote: Quote | null };
    method:              SettlementMethod;
    actorId:             string | null;
    actorRole:           Role | null;
    customerLedgerMeta?: Record<string, unknown>;
    logMetadata?:        Record<string, unknown>;
    exceptQrId?:         string;
    // What the payer was shown / actually paid. Checked against what's
    // remaining inside the transaction; a mismatch refuses the settlement.
    expectedAmount?:     number;
  }) {
    const { complaint, method, actorId, actorRole } = params;
    const complaintId = complaint.id;
    const providerId  = complaint.providerId;
    if (!providerId) throw new ApiError(400, 'Complaint has no assigned provider');

    // Plain rupees: WalletService takes numbers and converts back to Decimal.
    const totalAmount = toRupees(complaint.quote?.totalAmount);
    const { laborTotal, hasExplicitSplit } = getQuoteLaborBreakdown(complaint.quote?.items);
    const paymentProvider =
      method === 'CASH' || method === 'ADMIN_CASH' ? PaymentProvider.CASH : PaymentProvider.RAZORPAY;

    // Retried on a serialization conflict: a concurrent write to the same
    // complaint/wallet rows (another settlement, a quote edit) must not turn
    // a paid QR into a FAILED order. A retry that loses the claim below gets
    // the normal "already been paid" 409.
    const { updated, collected } = await withSerializableRetry(() => prisma.$transaction(
      async (tx) => {
        // Claim the PAYMENT → COMPLETED transition atomically. The caller's
        // stage check ran outside this transaction, and a job can now be
        // settled from three places at once (provider app, QR webhook,
        // watchtower) — only one of them may win.
        const claimed = await tx.complaint.updateMany({
          where: { id: complaintId, stage: ComplaintStage.PAYMENT, isDeleted: false },
          data:  { stage: ComplaintStage.COMPLETED },
        });
        if (claimed.count === 0) throw new ApiError(409, 'This complaint has already been paid');

        // What this payment has to cover: the quote total minus anything the
        // customer already paid from their wallet. Read after the claim above,
        // so a wallet payment can't slip in between.
        const { walletPaidAmount } = await tx.complaint.findUniqueOrThrow({
          where: { id: complaintId }, select: { walletPaidAmount: true },
        });
        const collected = toRupees(money(totalAmount).minus(walletPaidAmount));
        if (params.expectedAmount !== undefined && toRupees(params.expectedAmount) !== collected) {
          throw new ApiError(409, `The remaining amount is now ₹${collected}. Please check it and try again.`);
        }

        // For WALLET payments, actually charge the customer before crediting
        // the provider or closing the complaint — previously `method: 'WALLET'`
        // completed the job and paid the provider with no verification the
        // customer had the funds (or any wallet debit at all). Insufficient
        // balance throws and rolls back the whole transaction: complaint stays
        // in PAYMENT, provider isn't credited, customer isn't charged.
        if (method === 'WALLET' && collected > 0) {
          await WalletService.debitCustomerForComplaintPayment(
            complaint.userId, collected, complaintId, tx, params.customerLedgerMeta,
          );
          await tx.complaint.update({ where: { id: complaintId }, data: { walletPaidAmount: totalAmount } });
        }

        // Paid outside the wallet (UPI QR / cash at the office) — audit-only
        // entry so the customer's ledger still shows the payment.
        if ((method === 'UPI_QR' || method === 'ADMIN_CASH') && collected > 0) {
          await WalletService.recordCustomerComplaintPayment(
            complaint.userId,
            collected,
            complaintId,
            paymentProvider,
            { method, ...params.customerLedgerMeta },
            tx,
          );
        }

        const updatedComplaint = await tx.complaint.findUniqueOrThrow({
          where:   { id: complaintId },
          include: COMPLAINT_INCLUDE,
        });

        // The provider only ever keeps their labour — everything else is the
        // company's (parts cost + margin). Routed through WalletService for
        // the same serializable-isolation / audit-ledger guarantees every
        // other wallet mutation gets, composed inside this same transaction.
        if (laborTotal > 0) {
          await WalletService.creditProviderEarnings(providerId, laborTotal, complaintId, paymentProvider, tx);
        }

        // CASH only, and only when the quote actually has a real labour
        // split (hasExplicitSplit) — the provider collected `collected`
        // (the total, less any wallet part the company already holds)
        // directly from the customer on-site (unlike WALLET / UPI_QR /
        // ADMIN_CASH, where the company holds 100% of it), so exactly that is
        // debited back out; net effect is credit(labour) - debit(collected),
        // i.e. "provider keeps labour, owes the rest to the company." A legacy quote with no stored
        // per-item labour (hasExplicitSplit false) never had this split
        // computed at all — it gets no debit, preserving the old
        // full-credit-only behavior exactly rather than reclaiming money
        // nobody ever priced out as non-labour.
        if (method === 'CASH' && hasExplicitSplit && collected > 0) {
          await WalletService.debitProviderForCashCollected(providerId, collected, complaintId, tx);
        }

        return { updated: updatedComplaint, collected };
      },
      // Serializable: prevents a customer from completing two WALLET-paid jobs
      // concurrently and having both balance checks pass against the same
      // pre-debit balance (the classic concurrent-overdraft race).
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    ), 'Complaint settlement');

    const deviceLinks = await prisma.complaintDevice.findMany({ where: { complaintId }, select: { deviceId: true } });
    await ComplaintService.recordServiceCompletionHistory(deviceLinks.map((l) => l.deviceId), complaint.quote?.items);

    await logComplaintEvent({
      complaintId,
      event: 'STAGE_CHANGED',
      fromStage: ComplaintStage.PAYMENT,
      toStage: ComplaintStage.COMPLETED,
      actorId,
      actorRole,
      metadata: { method, totalAmount, collected, laborTotal, ...params.logMetadata } as Prisma.InputJsonValue,
    });

    // Awaited (not emit()) — on Vercel a background promise may never run,
    // and a leftover open QR is a double-payment risk.
    await ComplaintService.closeOutstandingPaymentQrs(complaintId, { exceptQrId: params.exceptQrId });

    emit(() =>
      RealtimeService.emitStageChanged(
        updated as unknown as Record<string, unknown>,
        ComplaintStage.PAYMENT,
        ComplaintStage.COMPLETED,
      ),
    );
    emit(() => RealtimeService.emitPaymentReceived(updated as unknown as Record<string, unknown>, method));
    emit(() =>
      NotificationService.sendToUser({
        userId:      complaint.userId,
        title:       'Service Completed',
        body:        'Payment received. Your complaint has been closed successfully.',
        type:        NotificationType.PAYMENT,
        complaintId,
      }),
    );
    emit(() =>
      NotificationService.sendToUser({
        userId:      providerId,
        title:       'Job Closed',
        body:        `₹${laborTotal} has been deposited to your wallet.`,
        type:        NotificationType.PAYMENT,
        complaintId,
      }),
    );

    return updated;
  }

  // ─── Delete ───────────────────────────────────────────────────────────────

  static async deleteComplaint(complaintId: string, requesterId: string, requesterRole: Role) {
    const complaint = await prisma.complaint.findFirst({
      where: { id: complaintId, isDeleted: false },
    });
    if (!complaint) throw new ApiError(404, 'Complaint not found');

    // 404, not 403 — standardized 2026-09-12, see getById for rationale.
    if (requesterRole !== Role.ADMIN && complaint.userId !== requesterId) {
      throw new ApiError(404, 'Complaint not found');
    }

    if (
      requesterRole !== Role.ADMIN &&
      complaint.stage !== ComplaintStage.ENTRANCE &&
      complaint.stage !== ComplaintStage.REJECTED
    ) {
      throw new ApiError(400, 'Active complaints can only be deleted by an admin');
    }

    // Deleting would strand the wallet money — cancelling refunds it.
    if (complaint.stage === ComplaintStage.PAYMENT && complaint.walletPaidAmount.greaterThan(0)) {
      throw new ApiError(409, 'The customer has already paid part of this job from their wallet. Cancel it first so they are refunded.');
    }

    const deleted = await prisma.complaint.update({
      where: { id: complaintId },
      data:  { isDeleted: true },
    });

    // Drops the job off the assigned provider's list (admin delete from watchtower).
    emit(() => RealtimeService.emitComplaintUpdated(deleted as unknown as Record<string, unknown>));

    // Deleted (e.g. by the customer) while the offer was still ringing.
    if (complaint.providerId && !complaint.providerAccepted) {
      const offeredTo = complaint.providerId;
      emit(() => RealtimeService.emitProviderUnassigned(offeredTo, deleted as unknown as Record<string, unknown>));
      notifyOfferClosed(offeredTo, complaintId, 'deleted');
    }

    return deleted;
  }
}
