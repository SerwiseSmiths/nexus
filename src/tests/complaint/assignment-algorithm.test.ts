import supertest from 'supertest';
import prisma from '@/services/prisma.service';
import { ComplaintStage, Role } from '@prisma/client';
import { config } from '@/configs';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetComplaintTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { ComplaintService } from '@/services/complaint.service';
import { flushBackgroundTasks } from '@/utils/background';
import { runAssignmentSweep } from '@/jobs/assignmentSweep';
import {
  compareCandidates,
  countDaysWorked,
  haversineKm,
  istDayKey,
  isWithinPushHours,
  latestPoolRelease,
  matchPool,
  type RankedCandidate,
} from '@/services/assignment-ranking.service';
import {
  createUser,
  createAddressFor,
  createComplaintFor,
  createLocatedAddressFor,
  createProviderWithSkills,
} from './fixtures';

jest.mock('@/services/realtime.service', () => ({
  RealtimeService: {
    emitProviderAssigned:   jest.fn().mockResolvedValue(undefined),
    emitProviderAccepted:   jest.fn().mockResolvedValue(undefined),
    emitProviderRejected:   jest.fn().mockResolvedValue(undefined),
    emitProviderUnassigned: jest.fn().mockResolvedValue(undefined),
    emitComplaintUpdated:   jest.fn().mockResolvedValue(undefined),
    emitToProvider:         jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@/services/notification.service', () => ({
  NotificationService: { sendToUser: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('@/services/telegram.service', () => ({
  TelegramService: {
    notifyNoProviderMatch:  jest.fn().mockResolvedValue(undefined),
    notifyComplaintCreated: jest.fn().mockResolvedValue(undefined),
    notifyComplaintUpdated: jest.fn().mockResolvedValue(undefined),
  },
}));

// Ahmedabad-ish. 0.045° of latitude ≈ 5 km; 0.36° ≈ 40 km.
const CUSTOMER = { latitude: 23.0225, longitude: 72.5714, city: 'Ahmedabad' };
const NEAR_5KM = { latitude: 23.0675, longitude: 72.5714, city: 'Ahmedabad' };
const NEAR_10KM = { latitude: 23.1125, longitude: 72.5714, city: 'Ahmedabad' };
const FAR_40KM = { latitude: 23.3825, longitude: 72.5714, city: 'Gandhinagar' };

const DAY_MS = 24 * 60 * 60 * 1000;

async function setupCustomerComplaint(location: { latitude?: number; longitude?: number; city?: string } = CUSTOMER) {
  const customer = await createUser(Role.CUSTOMER);
  const address = await createLocatedAddressFor(customer.id, location);
  const complaint = await createComplaintFor(customer.id, address.id);
  return { customer, address, complaint };
}

// Gives a provider `count` closed jobs accepted `daysAgo` days ago.
async function giveAcceptedJobs(providerId: string, count: number, daysAgo = 0) {
  const customer = await createUser(Role.CUSTOMER);
  const address = await createAddressFor(customer.id);
  for (let i = 0; i < count; i++) {
    const c = await createComplaintFor(customer.id, address.id, { providerId, stage: ComplaintStage.COMPLETED });
    await prisma.complaint.update({
      where: { id: c.id },
      data:  { providerAccepted: true, providerAcceptedAt: new Date(Date.now() - daysAgo * DAY_MS) },
    });
  }
}

// An extra closed duty session `daysAgo` days ago, so "days worked" grows.
async function addDutyDay(providerId: string, daysAgo: number) {
  const start = new Date(Date.now() - daysAgo * DAY_MS);
  await prisma.providerDutySession.create({
    data: { providerId, startedAt: start, endedAt: new Date(start.getTime() + 60 * 60 * 1000), startedBy: 'AUTO', endedBy: 'AUTO' },
  });
}

describe('Complaint assignment algorithm', () => {
  let app: import('express').Express;

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetComplaintTables();
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await flushBackgroundTasks();
    await prisma.$disconnect();
  });

  // ── Pure helpers ────────────────────────────────────────────────────────
  describe('ranking helpers', () => {
    it('haversineKm measures roughly 5 km for 0.045° of latitude', () => {
      const km = haversineKm({ lat: 23.0225, lng: 72.5714 }, { lat: 23.0675, lng: 72.5714 });
      expect(km).toBeGreaterThan(4.9);
      expect(km).toBeLessThan(5.1);
    });

    it('countDaysWorked counts distinct IST days, at least 1', () => {
      const now = new Date('2026-12-07T10:00:00Z');
      const since = new Date(now.getTime() - 7 * DAY_MS);
      expect(countDaysWorked([], since, now)).toBe(1);
      // Two sessions on the same IST day + one two days earlier = 2 days.
      expect(countDaysWorked([
        { startedAt: new Date('2026-12-07T04:00:00Z'), endedAt: new Date('2026-12-07T05:00:00Z') },
        { startedAt: new Date('2026-12-07T06:00:00Z'), endedAt: null },
        { startedAt: new Date('2026-12-05T04:00:00Z'), endedAt: new Date('2026-12-05T08:00:00Z') },
      ], since, now)).toBe(2);
      // A session spanning three days counts all three.
      expect(countDaysWorked([
        { startedAt: new Date('2026-12-04T04:00:00Z'), endedAt: new Date('2026-12-06T04:00:00Z') },
      ], since, now)).toBe(3);
      // Days before the window don't count.
      expect(countDaysWorked([
        { startedAt: new Date('2026-11-01T04:00:00Z'), endedAt: new Date('2026-11-02T04:00:00Z') },
      ], since, now)).toBe(1);
    });

    it('istDayKey rolls over at IST midnight, not UTC', () => {
      expect(istDayKey(new Date('2026-12-06T18:29:00Z'))).toBe('2026-12-06');
      expect(istDayKey(new Date('2026-12-06T18:31:00Z'))).toBe('2026-12-07');
    });

    it('compareCandidates sorts by jobs/day, then open jobs, then oldest last job, then distance', () => {
      const base = { jobsInWindow: 0, daysWorked: 1, matchedBy: 'distance' as const, declinedBefore: false };
      const d = { ...base, providerId: 'd', jobsPerDay: 1.5, openJobs: 2, lastJobAt: new Date(3), distanceKm: 12 };
      const b = { ...base, providerId: 'b', jobsPerDay: 2.0, openJobs: 0, lastJobAt: new Date(5), distanceKm: 8 };
      const a = { ...base, providerId: 'a', jobsPerDay: 2.0, openJobs: 1, lastJobAt: new Date(1), distanceKm: 3 };
      const e = { ...base, providerId: 'e', jobsPerDay: 2.33, openJobs: 3, lastJobAt: new Date(2), distanceKm: 5 };
      const c = { ...base, providerId: 'c', jobsPerDay: 2.4, openJobs: 0, lastJobAt: new Date(4), distanceKm: 2 };
      // The worked example from docs/complaint-assignment-algorithm.md §5.2.
      expect([a, b, c, d, e].sort(compareCandidates).map((x) => x.providerId)).toEqual(['d', 'b', 'a', 'e', 'c']);
    });
  });

  // ── Eligibility ─────────────────────────────────────────────────────────
  describe('eligibility', () => {
    it('never offers a complaint to an off-duty provider', async () => {
      const off = await createProviderWithSkills(['fridge'], { onDuty: false, location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();

      expect(await ComplaintService.autoAssignProvider(complaint.id)).toBe(false);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBeNull();
      expect(after?.waitingSince).not.toBeNull();
      expect(off.id).toBeDefined();
    });

    it('only offers providers within the max distance', async () => {
      const far = await createProviderWithSkills(['fridge'], { location: FAR_40KM });
      const near = await createProviderWithSkills(['fridge'], { location: NEAR_10KM });
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(near.id);
      expect(after?.providerId).not.toBe(far.id);

      const log = await prisma.complaintLog.findFirst({ where: { complaintId: complaint.id, event: 'PROVIDER_ASSIGNED' } });
      expect(log?.metadata).toMatchObject({ ranking: { matchedBy: 'distance', candidateCount: 1 } });
    });

    it('leaves the complaint waiting when the only provider is out of range', async () => {
      await createProviderWithSkills(['fridge'], { location: FAR_40KM });
      const { complaint } = await setupCustomerComplaint();

      expect(await ComplaintService.autoAssignProvider(complaint.id)).toBe(false);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBeNull();
    });

    it('falls back to the same city when coordinates are missing', async () => {
      const otherCity = await createProviderWithSkills(['fridge'], { location: { city: 'Surat' } });
      const sameCity = await createProviderWithSkills(['fridge'], { location: { city: ' ahmedabad ' } });
      const { complaint } = await setupCustomerComplaint({ city: 'Ahmedabad' });

      await ComplaintService.autoAssignProvider(complaint.id);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(sameCity.id);
      expect(after?.providerId).not.toBe(otherCity.id);
    });

    it('skips providers at the open-job cap', async () => {
      const busy = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const free = await createProviderWithSkills(['fridge'], { location: NEAR_10KM });
      const customer = await createUser(Role.CUSTOMER);
      const addr = await createAddressFor(customer.id);
      for (let i = 0; i < 4; i++) {
        const c = await createComplaintFor(customer.id, addr.id, { providerId: busy.id, stage: ComplaintStage.IN_PROGRESS });
        await prisma.complaint.update({ where: { id: c.id }, data: { providerAccepted: true, providerAcceptedAt: new Date(Date.now() - 30 * DAY_MS) } });
      }
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(free.id);
    });

    it('gives each provider only one unanswered offer at a time', async () => {
      const only = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const first = await setupCustomerComplaint();
      const second = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(first.complaint.id);
      await ComplaintService.autoAssignProvider(second.complaint.id);

      const a = await prisma.complaint.findUnique({ where: { id: first.complaint.id } });
      const b = await prisma.complaint.findUnique({ where: { id: second.complaint.id } });
      expect(a?.providerId).toBe(only.id);
      expect(b?.providerId).toBeNull();
      expect(b?.waitingSince).not.toBeNull();
    });
  });

  // ── Ranking ─────────────────────────────────────────────────────────────
  describe('ranking', () => {
    it('prefers fewer jobs per day worked over a lower raw job count', async () => {
      // X: 2 jobs in 1 day worked = 2.0/day. Y: 3 jobs over 3 days worked = 1.0/day.
      const x = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const y = await createProviderWithSkills(['fridge'], { location: NEAR_10KM });
      await giveAcceptedJobs(x.id, 2);
      await giveAcceptedJobs(y.id, 3, 1);
      await addDutyDay(y.id, 2);
      await addDutyDay(y.id, 4);
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(y.id);
    });

    it('breaks a tie on workload by distance', async () => {
      const further = await createProviderWithSkills(['fridge'], { location: NEAR_10KM });
      const nearer = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(nearer.id);
      expect(further.id).toBeDefined();
    });
  });

  // ── Offers expiring (the sweep) ─────────────────────────────────────────
  describe('offer expiry', () => {
    it('sets a deadline on every offer', async () => {
      await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.assignmentDeadline).not.toBeNull();
      const minutes = (after!.assignmentDeadline!.getTime() - Date.now()) / 60000;
      expect(minutes).toBeGreaterThan(4);
      expect(minutes).toBeLessThanOrEqual(5);
      expect(after?.assignmentPending).toBe(false);
    });

    it('moves an expired offer to the next provider and counts the miss', async () => {
      const first = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const second = await createProviderWithSkills(['fridge'], { location: NEAR_10KM });
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBe(first.id);
      await prisma.complaint.update({ where: { id: complaint.id }, data: { assignmentDeadline: new Date(Date.now() - 1000) } });

      const result = await runAssignmentSweep();
      expect(result.expiredOffers).toBe(1);

      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(second.id);
      const rejection = await prisma.complaintRejection.findFirst({ where: { complaintId: complaint.id, providerId: first.id } });
      expect(rejection).not.toBeNull();
      const profile = await prisma.providerProfile.findUnique({ where: { userId: first.id } });
      expect(profile?.consecutiveMissedOffers).toBe(1);
      expect(profile?.isOnDuty).toBe(true);
      expect(await prisma.complaintLog.count({ where: { complaintId: complaint.id, event: 'ASSIGNMENT_OFFER_EXPIRED' } })).toBe(1);
    });

    it('switches a provider off duty after the configured run of missed offers', async () => {
      const { NotificationService } = jest.requireMock('@/services/notification.service');
      const sleepy = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      await prisma.providerProfile.update({ where: { userId: sleepy.id }, data: { consecutiveMissedOffers: 2 } });
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      await prisma.complaint.update({ where: { id: complaint.id }, data: { assignmentDeadline: new Date(Date.now() - 1000) } });
      await runAssignmentSweep();
      await flushBackgroundTasks();

      const profile = await prisma.providerProfile.findUnique({ where: { userId: sleepy.id } });
      expect(profile?.isOnDuty).toBe(false);
      const session = await prisma.providerDutySession.findFirst({ where: { providerId: sleepy.id } });
      expect(session?.endedAt).not.toBeNull();
      expect(session?.endedBy).toBe('AUTO');
      // Not re-offered to them; nobody else on duty, so it waits.
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBeNull();
      await new Promise((r) => setTimeout(r, 20));
      expect(NotificationService.sendToUser).toHaveBeenCalledWith(
        expect.objectContaining({ userId: sleepy.id, title: 'You are now off duty' }),
      );
    });

    it('answering an offer resets the missed-offer count', async () => {
      const provider = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      await prisma.providerProfile.update({ where: { userId: provider.id }, data: { consecutiveMissedOffers: 2 } });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);

      const res = await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/accept`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);
      expect(res.status).toBe(200);
      const profile = await prisma.providerProfile.findUnique({ where: { userId: provider.id } });
      expect(profile?.consecutiveMissedOffers).toBe(0);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.assignmentDeadline).toBeNull();
    });

    it('an accept after the offer expired is refused', async () => {
      const provider = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);
      await prisma.complaint.update({ where: { id: complaint.id }, data: { assignmentDeadline: new Date(Date.now() - 1000) } });
      await runAssignmentSweep();

      const res = await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/accept`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);
      expect(res.status).toBe(404);
    });

    it('never expires an accepted job', async () => {
      const provider = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);
      await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/accept`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);

      expect((await runAssignmentSweep()).expiredOffers).toBe(0);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(provider.id);
    });
  });

  // ── Duty switch ─────────────────────────────────────────────────────────
  describe('duty switch', () => {
    it('GET/PATCH /me/duty toggles duty and records sessions', async () => {
      const provider = await createProviderWithSkills(['fridge'], { onDuty: false, location: NEAR_5KM });
      const token = signAccessToken(provider);

      const before = await testRequest(app).get('/api/me/duty').set('Authorization', `Bearer ${token}`);
      expect(before.status).toBe(200);
      expect(before.body.data.isOnDuty).toBe(false);

      const on = await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${token}`).send({ isOnDuty: true });
      expect(on.status).toBe(200);
      expect(on.body.data.isOnDuty).toBe(true);
      expect(on.body.data.onDutySince).not.toBeNull();

      // Idempotent: a second "on" opens no second session.
      await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${token}`).send({ isOnDuty: true });
      expect(await prisma.providerDutySession.count({ where: { providerId: provider.id } })).toBe(1);

      const off = await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${token}`).send({ isOnDuty: false });
      expect(off.body.data.isOnDuty).toBe(false);
      const session = await prisma.providerDutySession.findFirst({ where: { providerId: provider.id } });
      expect(session?.endedAt).not.toBeNull();
      expect(session?.endedBy).toBe('PROVIDER');

      const self = await testRequest(app).get('/api/me/self').set('Authorization', `Bearer ${token}`);
      expect(self.body.data.user.isOnDuty).toBe(false);
    });

    it('rejects a missing isOnDuty with 400, and customers with 403', async () => {
      const provider = await createProviderWithSkills(['fridge']);
      const bad = await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${signAccessToken(provider)}`).send({});
      expect(bad.status).toBe(400);

      const customer = await createUser(Role.CUSTOMER);
      const forbidden = await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${signAccessToken(customer)}`).send({ isOnDuty: true });
      expect(forbidden.status).toBe(403);
    });

    it('going on duty offers the provider a waiting complaint', async () => {
      const provider = await createProviderWithSkills(['fridge'], { onDuty: false, location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.waitingSince).not.toBeNull();

      await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${signAccessToken(provider)}`).send({ isOnDuty: true });
      await flushBackgroundTasks();

      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(provider.id);
      expect(after?.waitingSince).toBeNull();
    });

    it('going off duty withdraws an unanswered offer (no penalty) and re-offers it', async () => {
      const leaving = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBe(leaving.id);
      const other = await createProviderWithSkills(['fridge'], { location: NEAR_10KM });

      await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${signAccessToken(leaving)}`).send({ isOnDuty: false });
      await flushBackgroundTasks();

      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(other.id);
      const profile = await prisma.providerProfile.findUnique({ where: { userId: leaving.id } });
      expect(profile?.consecutiveMissedOffers).toBe(0);
      expect(await prisma.complaintLog.count({ where: { complaintId: complaint.id, event: 'ASSIGNMENT_OFFER_WITHDRAWN' } })).toBe(1);
    });

    it('going off duty keeps accepted jobs', async () => {
      const provider = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);
      const token = signAccessToken(provider);
      await testRequest(app).patch(`/api/complaint/${complaint.id}/accept`).set('Authorization', `Bearer ${token}`);

      await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${token}`).send({ isOnDuty: false });
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.providerId).toBe(provider.id);
      expect(after?.providerAccepted).toBe(true);
    });

    it('an admin can switch a provider and read their sessions', async () => {
      const provider = await createProviderWithSkills(['fridge'], { onDuty: false });
      const admin = await createUser(Role.ADMIN);
      const token = signAccessToken(admin);

      const on = await testRequest(app)
        .patch(`/api/user/providers/${provider.id}/duty`)
        .set('Authorization', `Bearer ${token}`)
        .send({ isOnDuty: true });
      expect(on.status).toBe(200);
      expect(on.body.data.isOnDuty).toBe(true);

      const read = await testRequest(app).get(`/api/user/providers/${provider.id}/duty`).set('Authorization', `Bearer ${token}`);
      expect(read.status).toBe(200);
      expect(read.body.data.sessions).toHaveLength(1);
      expect(read.body.data.sessions[0]).toMatchObject({ startedBy: 'ADMIN', endedAt: null });

      const asProvider = await testRequest(app)
        .patch(`/api/user/providers/${provider.id}/duty`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`)
        .send({ isOnDuty: false });
      expect(asProvider.status).toBe(403);
    });

    it('an inactive provider cannot go on duty', async () => {
      const provider = await createProviderWithSkills(['fridge'], { onDuty: false });
      await prisma.user.update({ where: { id: provider.id }, data: { isActive: false } });
      const admin = await createUser(Role.ADMIN);
      const res = await testRequest(app)
        .patch(`/api/user/providers/${provider.id}/duty`)
        .set('Authorization', `Bearer ${signAccessToken(admin)}`)
        .send({ isOnDuty: true });
      expect(res.status).toBe(400);
    });
  });

  // ── Waiting complaints ──────────────────────────────────────────────────
  describe('waiting complaints', () => {
    it('alerts admins once per waiting spell, not on every sweep', async () => {
      const { TelegramService } = jest.requireMock('@/services/telegram.service');
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      await runAssignmentSweep();
      await runAssignmentSweep();
      await flushBackgroundTasks();

      expect(TelegramService.notifyNoProviderMatch).toHaveBeenCalledTimes(1);
      expect(await prisma.complaintLog.count({ where: { complaintId: complaint.id, event: 'ASSIGNMENT_WAITING' } })).toBe(1);
    });

    it('spreads a backlog: one provider coming on duty gets only the oldest complaint', async () => {
      const provider = await createProviderWithSkills(['fridge'], { onDuty: false, location: NEAR_5KM });
      const older = await setupCustomerComplaint();
      await prisma.complaint.update({ where: { id: older.complaint.id }, data: { createdAt: new Date(Date.now() - 60 * 60 * 1000) } });
      const newer = await setupCustomerComplaint();

      await testRequest(app).patch('/api/me/duty').set('Authorization', `Bearer ${signAccessToken(provider)}`).send({ isOnDuty: true });
      await flushBackgroundTasks();

      expect((await prisma.complaint.findUnique({ where: { id: older.complaint.id } }))?.providerId).toBe(provider.id);
      expect((await prisma.complaint.findUnique({ where: { id: newer.complaint.id } }))?.providerId).toBeNull();
    });
  });

  // ── Pool: rounds, daily release, matching (§7) ──────────────────────────
  describe('pool', () => {
    const cand = (providerId: string, extra: Partial<RankedCandidate> = {}): RankedCandidate => ({
      providerId, jobsInWindow: 0, daysWorked: 1, jobsPerDay: 0, openJobs: 0, lastJobAt: null,
      distanceKm: 1, matchedBy: 'distance', declinedBefore: false, ...extra,
    });

    it('latestPoolRelease is today\'s release hour in IST once passed, else yesterday\'s', () => {
      // 08:30 IST → today 08:00 IST (02:30Z).
      expect(latestPoolRelease(new Date('2026-12-14T03:00:00Z'), 8).toISOString()).toBe('2026-12-14T02:30:00.000Z');
      // 07:30 IST → yesterday 08:00 IST.
      expect(latestPoolRelease(new Date('2026-12-14T02:00:00Z'), 8).toISOString()).toBe('2026-12-13T02:30:00.000Z');
      // 00:10 IST on the 14th is still the 13th in UTC — release is the 13th 08:00 IST.
      expect(latestPoolRelease(new Date('2026-12-13T18:40:00Z'), 8).toISOString()).toBe('2026-12-13T02:30:00.000Z');
    });

    it('compareCandidates ranks an earlier-round decliner after everyone else', () => {
      const decliner = cand('a', { declinedBefore: true, jobsPerDay: 0 });
      const busier = cand('b', { jobsPerDay: 3 });
      expect([decliner, busier].sort(compareCandidates).map((c) => c.providerId)).toEqual(['b', 'a']);
    });

    it('matchPool keeps the older complaint on its best provider when it can', () => {
      const result = matchPool([
        { complaintId: 'older', candidates: [cand('p1'), cand('p2')] },
        { complaintId: 'newer', candidates: [cand('p2')] },
      ]);
      expect(result.get('older')?.providerId).toBe('p1');
      expect(result.get('newer')?.providerId).toBe('p2');
    });

    it('matchPool moves the older complaint to its next provider so the newer one is served too', () => {
      const result = matchPool([
        { complaintId: 'older', candidates: [cand('p1'), cand('p2')] },
        { complaintId: 'newer', candidates: [cand('p1')] },
      ]);
      expect(result.get('older')?.providerId).toBe('p2');
      expect(result.get('newer')?.providerId).toBe('p1');
    });

    it('matchPool never drops an older complaint for a newer one', () => {
      const result = matchPool([
        { complaintId: 'oldest', candidates: [cand('p1')] },
        { complaintId: 'middle', candidates: [cand('p1')] },
        { complaintId: 'newest', candidates: [cand('p2'), cand('p1')] },
      ]);
      expect(result.get('oldest')?.providerId).toBe('p1');
      expect(result.has('middle')).toBe(false);
      expect(result.get('newest')?.providerId).toBe('p2');
    });

    it('dispatch serves both complaints where oldest-first greedy would strand one', async () => {
      // p1 is 5 km north of the customer, p2 10 km south. Complaint A (older)
      // is at the customer: both in range, p1 nearer. Complaint B is 10 km
      // north of p1: only p1 in range (p2 is 25 km away).
      const p1 = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const p2 = await createProviderWithSkills(['fridge'], { location: { latitude: 22.9325, longitude: 72.5714, city: 'Ahmedabad' } });
      const a = await setupCustomerComplaint();
      await prisma.complaint.update({ where: { id: a.complaint.id }, data: { createdAt: new Date(Date.now() - 60 * 60 * 1000) } });
      const b = await setupCustomerComplaint({ latitude: 23.1575, longitude: 72.5714, city: 'Ahmedabad' });

      await ComplaintService.dispatchUnassignedComplaints();

      expect((await prisma.complaint.findUnique({ where: { id: a.complaint.id } }))?.providerId).toBe(p2.id);
      expect((await prisma.complaint.findUnique({ where: { id: b.complaint.id } }))?.providerId).toBe(p1.id);
      const log = await prisma.complaintLog.findFirst({ where: { complaintId: b.complaint.id, event: 'PROVIDER_ASSIGNED' } });
      expect(log?.metadata).toMatchObject({ ranking: { viaPool: true, round: 1 } });
    });

    it('a complaint queued behind busy providers waits without a Telegram alert', async () => {
      const { TelegramService } = jest.requireMock('@/services/telegram.service');
      await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const older = await setupCustomerComplaint();
      await prisma.complaint.update({ where: { id: older.complaint.id }, data: { createdAt: new Date(Date.now() - 60 * 60 * 1000) } });
      const newer = await setupCustomerComplaint();

      await ComplaintService.dispatchUnassignedComplaints();
      await flushBackgroundTasks();

      const waiting = await prisma.complaint.findUnique({ where: { id: newer.complaint.id } });
      expect(waiting?.providerId).toBeNull();
      expect(waiting?.waitingSince).not.toBeNull();
      const log = await prisma.complaintLog.findFirst({ where: { complaintId: newer.complaint.id, event: 'ASSIGNMENT_WAITING' } });
      expect(log?.metadata).toMatchObject({ reason: 'providers-busy' });
      expect(TelegramService.notifyNoProviderMatch).not.toHaveBeenCalled();
    });

    it('a decliner is skipped for the rest of the round, then re-offered after the daily release', async () => {
      const provider = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      // Raised two days ago, so the latest release is after its round began.
      await prisma.complaint.update({ where: { id: complaint.id }, data: { createdAt: new Date(Date.now() - 2 * DAY_MS) } });
      await ComplaintService.autoAssignProvider(complaint.id);

      const rejected = await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/reject-assignment`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);
      expect(rejected.status).toBe(200);
      await flushBackgroundTasks();
      // Same round: nobody else, so it waits rather than going back to them.
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBeNull();
      expect((await prisma.complaintRejection.findFirst({ where: { complaintId: complaint.id } }))?.round).toBe(1);

      const result = await runAssignmentSweep();
      expect(result.roundsStarted).toBe(1);

      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.assignmentRound).toBe(2);
      expect(after?.providerId).toBe(provider.id);
      expect(await prisma.complaintLog.count({ where: { complaintId: complaint.id, event: 'ASSIGNMENT_ROUND_STARTED' } })).toBe(1);
      const offer = await prisma.complaintLog.findFirst({
        where:   { complaintId: complaint.id, event: 'PROVIDER_ASSIGNED' },
        orderBy: { createdAt: 'desc' },
      });
      expect(offer?.metadata).toMatchObject({ ranking: { round: 2, declinedBefore: true } });

      // Released once per day: rejecting again doesn't start round 3 today.
      await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/reject-assignment`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);
      await flushBackgroundTasks();
      expect((await runAssignmentSweep()).roundsStarted).toBe(0);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBeNull();
    });

    it('does not start a new round for a complaint declined just now', async () => {
      const provider = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);
      await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/reject-assignment`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);
      await flushBackgroundTasks();

      expect((await runAssignmentSweep()).roundsStarted).toBe(0);
      const after = await prisma.complaint.findUnique({ where: { id: complaint.id } });
      expect(after?.assignmentRound).toBe(1);
      expect(after?.providerId).toBeNull();
    });

    it('in a new round, a provider who never declined goes before an earlier decliner', async () => {
      const decliner = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const fresh = await createProviderWithSkills(['fridge'], { location: NEAR_10KM });
      const { complaint } = await setupCustomerComplaint();
      await prisma.complaint.update({ where: { id: complaint.id }, data: { assignmentRound: 2 } });
      await prisma.complaintRejection.create({ data: { complaintId: complaint.id, providerId: decliner.id, round: 1 } });

      await ComplaintService.autoAssignProvider(complaint.id);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBe(fresh.id);
    });
  });

  // ── Push hours vs. online only (§3.6) ───────────────────────────────────
  describe('push hours', () => {
    type MutableConfig = { assignment?: Record<string, number> };
    const cfg = config as unknown as MutableConfig;
    const original = cfg.assignment;
    // [start, end) in IST: (0, 24) = always inside, (0, 0) = always outside.
    const setPushHours = (start: number, end: number) => {
      cfg.assignment = { ...(original ?? {}), pushHoursStartIst: start, pushHoursEndIst: end };
    };
    afterEach(() => {
      cfg.assignment = original;
    });

    it('isWithinPushHours uses IST and [start, end), with wrap past midnight', () => {
      const h = { pushHoursStartIst: 9, pushHoursEndIst: 17 };
      expect(isWithinPushHours(new Date('2026-12-14T03:29:00Z'), h)).toBe(false); // 08:59 IST
      expect(isWithinPushHours(new Date('2026-12-14T03:30:00Z'), h)).toBe(true);  // 09:00 IST
      expect(isWithinPushHours(new Date('2026-12-14T11:29:00Z'), h)).toBe(true);  // 16:59 IST
      expect(isWithinPushHours(new Date('2026-12-14T11:30:00Z'), h)).toBe(false); // 17:00 IST
      const night = { pushHoursStartIst: 21, pushHoursEndIst: 6 };
      expect(isWithinPushHours(new Date('2026-12-14T17:30:00Z'), night)).toBe(true);  // 23:00 IST
      expect(isWithinPushHours(new Date('2026-12-14T23:30:00Z'), night)).toBe(true);  // 05:00 IST
      expect(isWithinPushHours(new Date('2026-12-14T06:30:00Z'), night)).toBe(false); // 12:00 IST
    });

    it('inside push hours, an on-duty provider with the app closed is still offered (push)', async () => {
      setPushHours(0, 24);
      const closed = await createProviderWithSkills(['fridge'], { online: false, location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBe(closed.id);
      const log = await prisma.complaintLog.findFirst({ where: { complaintId: complaint.id, event: 'PROVIDER_ASSIGNED' } });
      expect(log?.metadata).toMatchObject({ ranking: { onlineOnly: false } });
    });

    it('outside push hours, only providers with the app open are offered', async () => {
      setPushHours(0, 0);
      await createProviderWithSkills(['fridge'], { online: false, location: NEAR_5KM }); // nearer, but app closed
      const open = await createProviderWithSkills(['fridge'], { online: true, location: NEAR_10KM });
      const { complaint } = await setupCustomerComplaint();

      await ComplaintService.autoAssignProvider(complaint.id);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBe(open.id);
      const log = await prisma.complaintLog.findFirst({ where: { complaintId: complaint.id, event: 'PROVIDER_ASSIGNED' } });
      expect(log?.metadata).toMatchObject({ ranking: { onlineOnly: true } });
    });

    it('a stale heartbeat counts as offline', async () => {
      setPushHours(0, 0);
      const stale = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      await prisma.providerProfile.update({ where: { userId: stale.id }, data: { lastSeenAt: new Date(Date.now() - 10 * 60 * 1000) } });
      const { complaint } = await setupCustomerComplaint();

      expect(await ComplaintService.autoAssignProvider(complaint.id)).toBe(false);
    });

    it('outside push hours, opening the app (heartbeat) offers the provider a waiting complaint', async () => {
      setPushHours(0, 0);
      const provider = await createProviderWithSkills(['fridge'], { online: false, location: NEAR_5KM });
      const { complaint } = await setupCustomerComplaint();
      await ComplaintService.autoAssignProvider(complaint.id);
      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBeNull();

      const res = await testRequest(app)
        .post('/api/me/heartbeat')
        .set('Authorization', `Bearer ${signAccessToken(provider)}`)
        .send({ active: true });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ online: true, isOnDuty: true, withinPushHours: false });
      await flushBackgroundTasks();

      expect((await prisma.complaint.findUnique({ where: { id: complaint.id } }))?.providerId).toBe(provider.id);
    });

    it('heartbeat active=false marks the provider offline; bad body 400, customers 403', async () => {
      const provider = await createProviderWithSkills(['fridge'], { location: NEAR_5KM });
      const token = signAccessToken(provider);

      const off = await testRequest(app).post('/api/me/heartbeat').set('Authorization', `Bearer ${token}`).send({ active: false });
      expect(off.status).toBe(200);
      expect((await prisma.providerProfile.findUnique({ where: { userId: provider.id } }))?.lastSeenAt).toBeNull();

      const bad = await testRequest(app).post('/api/me/heartbeat').set('Authorization', `Bearer ${token}`).send({});
      expect(bad.status).toBe(400);

      const customer = await createUser(Role.CUSTOMER);
      const forbidden = await testRequest(app)
        .post('/api/me/heartbeat')
        .set('Authorization', `Bearer ${signAccessToken(customer)}`)
        .send({ active: true });
      expect(forbidden.status).toBe(403);
    });
  });

  // ── Scheduler endpoint ──────────────────────────────────────────────────
  describe('POST /api/jobs/assignment-sweep', () => {
    const original = config.cronSecret;
    afterEach(() => {
      config.cronSecret = original;
    });

    it('is disabled (503) when no CRON_SECRET is configured', async () => {
      config.cronSecret = undefined;
      const res = await testRequest(app).post('/api/jobs/assignment-sweep');
      expect(res.status).toBe(503);
    });

    it('rejects a wrong secret (401) and runs with the right one', async () => {
      config.cronSecret = 'test-cron-secret-123';
      const wrong = await testRequest(app).post('/api/jobs/assignment-sweep').set('Authorization', 'Bearer nope');
      expect(wrong.status).toBe(401);

      const ok = await testRequest(app).post('/api/jobs/assignment-sweep').set('Authorization', 'Bearer test-cron-secret-123');
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({ skipped: false, expiredOffers: 0 });
    });

    it('needs no x-app-id header (cron-job.org sends only Authorization)', async () => {
      config.cronSecret = 'test-cron-secret-123';
      const res = await supertest(app).post('/api/jobs/assignment-sweep').set('Authorization', 'Bearer test-cron-secret-123');
      expect(res.status).toBe(200);
      const wrong = await supertest(app).post('/api/jobs/assignment-sweep').set('Authorization', 'Bearer nope');
      expect(wrong.status).toBe(401);
    });
  });
});
