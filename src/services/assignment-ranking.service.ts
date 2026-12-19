import { ComplaintStage, Role } from '@prisma/client';
import { config } from '@/configs';
import prisma from '@/services/prisma.service';

// ---------------------------------------------------------------------------
// Complaint auto-assignment: who is eligible, and in what order.
// Spec: docs/complaint-assignment-algorithm.md §4 (eligibility) + §5 (ranking).
//
// Eligible = active provider, ON DUTY, right skill group, within range of the
// customer (or same city when coordinates are missing), not already offered
// this complaint in its current round, under the open-job cap, and no other
// unanswered offer.
//
// Ranked by, in order:
//   0. hasn't declined this complaint in an earlier round
//   1. fewest jobs accepted per day worked (rolling window)
//   2. fewest open jobs right now
//   3. longest since their last accepted job (never = first)
//   4. nearest to the customer
//
// Pool dispatch (§7) ranks every pooled complaint against one shared provider
// snapshot, then matches them (matchPool) so each provider gets at most one
// offer and older complaints don't take the only provider a newer one has.
// ---------------------------------------------------------------------------

export interface AssignmentSettings {
  maxDistanceKm:             number;
  maxOpenJobs:               number;
  offerTimeoutMinutes:       number;
  workloadWindowDays:        number;
  missedOffersBeforeOffDuty: number;
  waitingMaxAgeDays:         number;
  poolReleaseHourIst:        number;
  poolMinRoundMinutes:       number;
  pushHoursStartIst:         number;
  pushHoursEndIst:           number;
  onlineWindowSeconds:       number;
}

const DEFAULT_SETTINGS: AssignmentSettings = {
  maxDistanceKm:             15,
  maxOpenJobs:               4,
  offerTimeoutMinutes:       5,
  workloadWindowDays:        7,
  missedOffersBeforeOffDuty: 3,
  waitingMaxAgeDays:         7,
  poolReleaseHourIst:        9,
  poolMinRoundMinutes:       60,
  pushHoursStartIst:         9,
  pushHoursEndIst:           17,
  onlineWindowSeconds:       150,
};

// Keys where 0 is a meaningful value (midnight, no minimum gap).
const ZERO_ALLOWED: ReadonlySet<keyof AssignmentSettings> = new Set([
  'poolReleaseHourIst', 'poolMinRoundMinutes', 'pushHoursStartIst', 'pushHoursEndIst',
]);

// Falls back per key, so tests (which never run initializeConfig) and a bad
// Remote Config value (NaN) both land on the documented defaults.
export function getAssignmentSettings(): AssignmentSettings {
  const fromConfig = (config.assignment ?? {}) as Partial<Record<keyof AssignmentSettings, unknown>>;
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof AssignmentSettings)[]) {
    const value = fromConfig[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    if (value > 0 || (value === 0 && ZERO_ALLOWED.has(key))) settings[key] = value;
  }
  if (settings.poolReleaseHourIst >= 24) settings.poolReleaseHourIst = DEFAULT_SETTINGS.poolReleaseHourIst;
  if (settings.pushHoursStartIst >= 24) settings.pushHoursStartIst = DEFAULT_SETTINGS.pushHoursStartIst;
  if (settings.pushHoursEndIst > 24) settings.pushHoursEndIst = DEFAULT_SETTINGS.pushHoursEndIst;
  return settings;
}

const CLOSED_STAGES = [ComplaintStage.COMPLETED, ComplaintStage.REJECTED];
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// Calendar day in IST (fixed UTC+5:30, no DST) as a sortable key, e.g. "2026-12-07".
export function istDayKey(date: Date): string {
  return new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

// Inside the push hours (IST, [start, end); start > end wraps past midnight,
// start === end is never), every on-duty provider is offered complaints and
// pushed even with the app closed. Outside them, only providers online in
// radix (recent heartbeat) are offered — see loadProviderSnapshot.
export function isWithinPushHours(now: Date, settings: Pick<AssignmentSettings, 'pushHoursStartIst' | 'pushHoursEndIst'>): boolean {
  const ist = new Date(now.getTime() + IST_OFFSET_MS);
  const hour = ist.getUTCHours() + ist.getUTCMinutes() / 60;
  const { pushHoursStartIst: start, pushHoursEndIst: end } = settings;
  return start <= end ? hour >= start && hour < end : hour >= start || hour < end;
}

// The most recent daily pool release instant at or before `now`: today's
// release hour in IST if it has passed, otherwise yesterday's.
export function latestPoolRelease(now: Date, releaseHourIst: number): Date {
  const istMidnightUtc = Date.parse(`${istDayKey(now)}T00:00:00Z`) - IST_OFFSET_MS;
  let release = istMidnightUtc + releaseHourIst * 60 * 60 * 1000;
  if (release > now.getTime()) release -= DAY_MS;
  return new Date(release);
}

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function normalizeCity(city: string | null | undefined): string | null {
  const value = city?.trim().toLowerCase();
  return value ? value : null;
}

interface SessionSpan {
  startedAt: Date;
  endedAt:   Date | null;
}

// Distinct IST calendar days with any on-duty time inside [since, now].
// Never below 1, so a provider's rate is always defined (a brand-new provider
// with 0 jobs simply ranks first).
export function countDaysWorked(sessions: SessionSpan[], since: Date, now: Date): number {
  const days = new Set<string>();
  for (const session of sessions) {
    const start = Math.max(session.startedAt.getTime(), since.getTime());
    const end = Math.min((session.endedAt ?? now).getTime(), now.getTime());
    if (end < start) continue;
    // Step a day at a time from the start, then always include the end's day
    // (a span shorter than a day can still cross midnight).
    for (let t = start; t <= end; t += DAY_MS) days.add(istDayKey(new Date(t)));
    days.add(istDayKey(new Date(end)));
  }
  return Math.max(1, days.size);
}

export interface RankedCandidate {
  providerId:     string;
  jobsInWindow:   number;
  daysWorked:     number;
  jobsPerDay:     number;
  openJobs:       number;
  lastJobAt:      Date | null;
  distanceKm:     number | null;
  matchedBy:      'distance' | 'city' | 'no-location';
  /** Declined or ignored this complaint in an earlier round: still eligible, ranked after everyone else. */
  declinedBefore: boolean;
  /** Holds another unanswered offer right now, so can't be offered this one yet (eligibleFor only). */
  busy?:          boolean;
}

export interface RankingComplaint {
  id:      string;
  groupId: string | null;
  address: { latitude: number | null; longitude: number | null; city: string | null } | null;
}

export function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (a.declinedBefore !== b.declinedBefore) return a.declinedBefore ? 1 : -1;
  if (a.jobsPerDay !== b.jobsPerDay) return a.jobsPerDay - b.jobsPerDay;
  if (a.openJobs !== b.openJobs) return a.openJobs - b.openJobs;
  const aLast = a.lastJobAt?.getTime() ?? 0; // never had a job = longest wait
  const bLast = b.lastJobAt?.getTime() ?? 0;
  if (aLast !== bLast) return aLast - bLast;
  const aDist = a.distanceKm ?? Number.POSITIVE_INFINITY;
  const bDist = b.distanceKm ?? Number.POSITIVE_INFINITY;
  if (aDist !== bDist) return aDist - bDist;
  return a.providerId.localeCompare(b.providerId); // deterministic last resort
}

// An on-duty provider under the open-job cap, with the workload stats the
// ranking uses. `busy` = holds an unanswered offer, so they can't be offered
// another one yet (§6 rule 7) — kept in the snapshot only so a complaint
// waiting on them is told apart from one with nobody at all ("providers-busy"
// vs "no-provider", which alerts admins).
export interface ProviderSnapshotEntry {
  providerId:    string;
  skillGroupIds: Set<string>;
  point:         { lat: number; lng: number } | null;
  city:          string | null;
  jobsInWindow:  number;
  daysWorked:    number;
  jobsPerDay:    number;
  openJobs:      number;
  lastJobAt:     Date | null;
  busy:          boolean;
}

export interface CandidateFilter {
  /** Declined, ignored or withdrawn in the complaint's current round: skipped. */
  excludeIds?:        Iterable<string>;
  /** Declined in an earlier round: eligible again, ranked last. */
  declinedBeforeIds?: Iterable<string>;
}

// Providers who can be offered this complaint now, best first — pure,
// against a snapshot. Busy providers (another unanswered offer) are left out.
export function rankForComplaint(
  snapshot: ProviderSnapshotEntry[],
  complaint: RankingComplaint,
  filter: CandidateFilter,
  maxDistanceKm: number,
): RankedCandidate[] {
  return eligibleFor(snapshot, complaint, filter, maxDistanceKm).filter((c) => !c.busy);
}

// Every provider eligible for this complaint (skill, range, not declined this
// round), best first, including busy ones flagged `busy: true`.
export function eligibleFor(
  snapshot: ProviderSnapshotEntry[],
  complaint: RankingComplaint,
  filter: CandidateFilter,
  maxDistanceKm: number,
): RankedCandidate[] {
  const exclude = new Set(filter.excludeIds ?? []);
  const declinedBefore = new Set(filter.declinedBeforeIds ?? []);

  const customer = complaint.address;
  const customerPoint =
    customer?.latitude != null && customer?.longitude != null
      ? { lat: customer.latitude, lng: customer.longitude }
      : null;
  const customerCity = normalizeCity(customer?.city);

  const ranked: RankedCandidate[] = [];
  for (const provider of snapshot) {
    if (exclude.has(provider.providerId)) continue;
    if (complaint.groupId && !provider.skillGroupIds.has(complaint.groupId)) continue;

    // ── Location filter ────────────────────────────────────────────────────
    let distanceKm: number | null = null;
    let matchedBy: RankedCandidate['matchedBy'];
    if (customerPoint && provider.point) {
      distanceKm = haversineKm(customerPoint, provider.point);
      if (distanceKm > maxDistanceKm) continue;
      matchedBy = 'distance';
    } else if (customerCity && provider.city) {
      if (customerCity !== provider.city) continue;
      matchedBy = 'city';
    } else if (!customerPoint && !customerCity) {
      // The complaint itself has no location at all — don't strand it.
      matchedBy = 'no-location';
    } else {
      // We can't tell where this provider is relative to the customer.
      continue;
    }

    ranked.push({
      providerId:     provider.providerId,
      jobsInWindow:   provider.jobsInWindow,
      daysWorked:     provider.daysWorked,
      jobsPerDay:     provider.jobsPerDay,
      openJobs:       provider.openJobs,
      lastJobAt:      provider.lastJobAt,
      distanceKm,
      matchedBy,
      declinedBefore: declinedBefore.has(provider.providerId),
      busy:           provider.busy,
    });
  }
  return ranked.sort(compareCandidates);
}

// ── Pool matching (§7) ─────────────────────────────────────────────────────
// Each provider can hold one unanswered offer, so dispatching a pool of
// waiting complaints is a matching problem: complaints on one side, free
// providers on the other, an edge wherever the provider is eligible.
//
// Complaints are taken in priority order (oldest first). Each one gets its
// best-ranked FREE provider. Only when all its candidates are already taken
// does it try to re-route an earlier complaint to that complaint's next
// candidate (an augmenting path). So:
//   - an earlier complaint is never left without a provider for a later one;
//   - the number of complaints offered is the maximum possible;
//   - an earlier complaint only moves off its best provider when that is the
//     only way to serve another complaint as well.

export interface PoolEntry {
  complaintId: string;
  /** Best first, from rankForComplaint. */
  candidates:  RankedCandidate[];
}

export function matchPool(entries: PoolEntry[]): Map<string, RankedCandidate> {
  const holder = new Map<string, number>();   // providerId -> entry index
  const chosen = new Map<number, RankedCandidate>();

  const tryAssign = (index: number, visited: Set<string>): boolean => {
    const { candidates } = entries[index];
    // 1. A free provider, best first.
    for (const candidate of candidates) {
      if (visited.has(candidate.providerId) || holder.has(candidate.providerId)) continue;
      holder.set(candidate.providerId, index);
      chosen.set(index, candidate);
      return true;
    }
    // 2. Otherwise move whoever holds one of our candidates elsewhere.
    for (const candidate of candidates) {
      if (visited.has(candidate.providerId)) continue;
      visited.add(candidate.providerId);
      const current = holder.get(candidate.providerId)!;
      if (tryAssign(current, visited)) {
        holder.set(candidate.providerId, index);
        chosen.set(index, candidate);
        return true;
      }
    }
    return false;
  };

  entries.forEach((_, index) => tryAssign(index, new Set()));

  const result = new Map<string, RankedCandidate>();
  for (const [index, candidate] of chosen) result.set(entries[index].complaintId, candidate);
  return result;
}

export class AssignmentRankingService {
  // Every on-duty provider under the open-job cap (busy ones flagged), with
  // workload stats. One grouped query per stat, not per provider. Outside the push
  // hours, only providers with the app open (heartbeat within the online
  // window) count — the rest are offered when they next open the app.
  static async loadProviderSnapshot(now: Date = new Date()): Promise<ProviderSnapshotEntry[]> {
    const settings = getAssignmentSettings();
    const onlineOnly = !isWithinPushHours(now, settings);
    const onlineSince = new Date(now.getTime() - settings.onlineWindowSeconds * 1000);

    const providers = await prisma.user.findMany({
      where: {
        role:            Role.PROVIDER,
        isActive:        true,
        isDeleted:       false,
        providerProfile: {
          isOnDuty: true,
          ...(onlineOnly && { lastSeenAt: { gte: onlineSince } }),
        },
      },
      select: {
        id: true,
        providerProfile: {
          select: {
            skillGroups:    { select: { id: true } },
            currentAddress: { select: { latitude: true, longitude: true, city: true } },
          },
        },
      },
    });
    if (providers.length === 0) return [];
    const ids = providers.map((p) => p.id);

    const since = new Date(now.getTime() - settings.workloadWindowDays * DAY_MS);
    const [openGroups, pendingGroups, windowGroups, lastJobGroups, sessions] = await Promise.all([
      prisma.complaint.groupBy({
        by:     ['providerId'],
        where:  { providerId: { in: ids }, isDeleted: false, stage: { notIn: CLOSED_STAGES } },
        _count: { _all: true },
      }),
      // An offer the provider hasn't answered yet (one at a time, §6 rule 7).
      prisma.complaint.groupBy({
        by:     ['providerId'],
        where:  { providerId: { in: ids }, isDeleted: false, providerAccepted: false, stage: ComplaintStage.ENTRANCE },
        _count: { _all: true },
      }),
      prisma.complaint.groupBy({
        by:     ['providerId'],
        where:  { providerId: { in: ids }, isDeleted: false, providerAcceptedAt: { gte: since } },
        _count: { _all: true },
      }),
      prisma.complaint.groupBy({
        by:    ['providerId'],
        where: { providerId: { in: ids }, isDeleted: false, providerAcceptedAt: { not: null } },
        _max:  { providerAcceptedAt: true },
      }),
      prisma.providerDutySession.findMany({
        where: {
          providerId: { in: ids },
          isDeleted:  false,
          startedAt:  { lte: now },
          OR:         [{ endedAt: null }, { endedAt: { gte: since } }],
        },
        select: { providerId: true, startedAt: true, endedAt: true },
      }),
    ]);

    const countOf = (groups: { providerId: string | null; _count: { _all: number } }[]) => {
      const map = new Map<string, number>();
      for (const g of groups) if (g.providerId) map.set(g.providerId, g._count._all);
      return map;
    };
    const openJobs = countOf(openGroups);
    const pendingOffers = countOf(pendingGroups);
    const jobsInWindow = countOf(windowGroups);
    const lastJobAt = new Map<string, Date | null>();
    for (const g of lastJobGroups) if (g.providerId) lastJobAt.set(g.providerId, g._max.providerAcceptedAt);
    const sessionsByProvider = new Map<string, SessionSpan[]>();
    for (const s of sessions) {
      const list = sessionsByProvider.get(s.providerId) ?? [];
      list.push(s);
      sessionsByProvider.set(s.providerId, list);
    }

    const snapshot: ProviderSnapshotEntry[] = [];
    for (const provider of providers) {
      const open = openJobs.get(provider.id) ?? 0;
      if (open >= settings.maxOpenJobs) continue;

      const home = provider.providerProfile?.currentAddress ?? null;
      const jobs = jobsInWindow.get(provider.id) ?? 0;
      const daysWorked = countDaysWorked(sessionsByProvider.get(provider.id) ?? [], since, now);
      snapshot.push({
        providerId:    provider.id,
        skillGroupIds: new Set((provider.providerProfile?.skillGroups ?? []).map((g) => g.id)),
        point:         home?.latitude != null && home?.longitude != null ? { lat: home.latitude, lng: home.longitude } : null,
        city:          normalizeCity(home?.city),
        jobsInWindow:  jobs,
        daysWorked,
        jobsPerDay:    jobs / daysWorked,
        openJobs:      open,
        lastJobAt:     lastJobAt.get(provider.id) ?? null,
        busy:          (pendingOffers.get(provider.id) ?? 0) > 0,
      });
    }
    return snapshot;
  }

  // Eligible providers for one complaint, best first. Empty = nobody to offer it to.
  static async rankCandidates(
    complaint: RankingComplaint,
    excludeIds: string[],
    now: Date = new Date(),
    declinedBeforeIds: string[] = [],
  ): Promise<RankedCandidate[]> {
    const snapshot = await AssignmentRankingService.loadProviderSnapshot(now);
    return rankForComplaint(snapshot, complaint, { excludeIds, declinedBeforeIds }, getAssignmentSettings().maxDistanceKm);
  }

  // Same, plus how many eligible providers are only held up by another
  // unanswered offer — so an empty result can say "providers-busy" rather
  // than "no-provider".
  static async rankCandidatesWithBusy(
    complaint: RankingComplaint,
    excludeIds: string[],
    now: Date = new Date(),
    declinedBeforeIds: string[] = [],
  ): Promise<{ ranked: RankedCandidate[]; busyCount: number }> {
    const snapshot = await AssignmentRankingService.loadProviderSnapshot(now);
    const all = eligibleFor(snapshot, complaint, { excludeIds, declinedBeforeIds }, getAssignmentSettings().maxDistanceKm);
    return { ranked: all.filter((c) => !c.busy), busyCount: all.filter((c) => c.busy).length };
  }
}
