import jwt from 'jsonwebtoken';
import prisma from '@/services/prisma.service';
import { Role } from '@prisma/client';
import { ComplaintService } from '@/services/complaint.service';
import { getAssignmentSettings } from '@/services/assignment-ranking.service';
import { flushBackgroundTasks } from '@/utils/background';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetComplaintTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createUser, createAddressFor, createComplaintFor } from './fixtures';

// Job-offer notification lifecycle (docs/complaint.md §5.4): what the offer
// push carries, the silent "offer closed" push whenever an offer ends without
// the provider answering, and recovering a live offer on app open.

jest.mock('@/services/realtime.service', () => ({
  RealtimeService: {
    emitProviderAssigned:   jest.fn().mockResolvedValue(undefined),
    emitProviderAccepted:   jest.fn().mockResolvedValue(undefined),
    emitProviderRejected:   jest.fn().mockResolvedValue(undefined),
    emitProviderUnassigned: jest.fn().mockResolvedValue(undefined),
    emitComplaintUpdated:   jest.fn().mockResolvedValue(undefined),
    emitStageChanged:       jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@/services/notification.service', () => ({
  NotificationService: {
    sendToUser:     jest.fn().mockResolvedValue(undefined),
    sendSilentData: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@/services/telegram.service', () => ({
  TelegramService: {
    notifyNoProviderMatch:  jest.fn().mockResolvedValue(undefined),
    notifyComplaintCreated: jest.fn().mockResolvedValue(undefined),
    notifyComplaintUpdated: jest.fn().mockResolvedValue(undefined),
  },
}));

type PushArg = { userId: string; dataOnly?: boolean; ttlSeconds?: number; metadata?: Record<string, string> };
type SilentArg = { userId: string; data: Record<string, string> };

describe('Job-offer notifications', () => {
  let app: import('express').Express;
  const { NotificationService } = jest.requireMock('@/services/notification.service');

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetComplaintTables();
    jest.clearAllMocks();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const offerPushes = (): PushArg[] =>
    NotificationService.sendToUser.mock.calls
      .map(([arg]: [PushArg]) => arg)
      .filter((p: PushArg) => p.metadata?.event === 'complaint_assigned');

  const closedPushes = (): SilentArg[] =>
    NotificationService.sendSilentData.mock.calls
      .map(([arg]: [SilentArg]) => arg)
      .filter((p: SilentArg) => p.data.event === 'complaint_offer_closed');

  const offerTo = async () => {
    const customer = await createUser(Role.CUSTOMER);
    const provider = await createUser(Role.PROVIDER);
    const admin = await createUser(Role.ADMIN);
    const address = await createAddressFor(customer.id);
    const complaint = await createComplaintFor(customer.id, address.id);
    const res = await testRequest(app)
      .patch(`/api/complaint/${complaint.id}/assign`)
      .set('Authorization', `Bearer ${signAccessToken(admin)}`)
      .send({ providerId: provider.id });
    expect(res.status).toBe(200);
    await flushBackgroundTasks();
    return { customer, provider, admin, complaint };
  };

  it('the offer push carries its expiry and an FCM TTL no longer than the offer', async () => {
    const { provider, complaint } = await offerTo();
    const row = await prisma.complaint.findUniqueOrThrow({ where: { id: complaint.id } });

    const [push] = offerPushes();
    expect(push.userId).toBe(provider.id);
    expect(push.dataOnly).toBe(true);
    expect(Number(push.metadata?.offerExpiresAt)).toBe(row.assignmentDeadline!.getTime());
    expect(push.ttlSeconds).toBeGreaterThan(0);
    expect(push.ttlSeconds).toBeLessThanOrEqual(getAssignmentSettings().offerTimeoutMinutes * 60);
  });

  it('the action token outlives the offer', async () => {
    const { provider, complaint } = await offerTo();
    const token = ComplaintService.issueAssignmentActionToken(complaint.id, provider.id);
    const { exp, iat } = jwt.decode(token) as { exp: number; iat: number };
    expect(exp - iat).toBeGreaterThan(getAssignmentSettings().offerTimeoutMinutes * 60);
  });

  describe('a cancelled complaint with an unanswered offer', () => {
    it('closes the offer on the phone and can no longer be accepted or rejected', async () => {
      const { provider, admin, complaint } = await offerTo();

      const cancel = await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/stage`)
        .set('Authorization', `Bearer ${signAccessToken(admin)}`)
        .send({ stage: 'REJECTED', rejectionReason: 'customer cancelled' });
      expect(cancel.status).toBe(200);
      await flushBackgroundTasks();

      expect(closedPushes()).toEqual([
        expect.objectContaining({ userId: provider.id, data: expect.objectContaining({ complaintId: complaint.id, reason: 'cancelled' }) }),
      ]);

      const accept = await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/accept`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);
      expect(accept.status).toBe(409);

      const reject = await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/reject-assignment`)
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);
      expect(reject.status).toBe(409);

      const after = await prisma.complaint.findUniqueOrThrow({ where: { id: complaint.id } });
      expect(after.providerAccepted).toBe(false);
      expect(after.stage).toBe('REJECTED');
    });

    it('cannot be accepted through the native action token either', async () => {
      const { provider, admin, complaint } = await offerTo();
      const token = ComplaintService.issueAssignmentActionToken(complaint.id, provider.id);
      await testRequest(app)
        .patch(`/api/complaint/${complaint.id}/stage`)
        .set('Authorization', `Bearer ${signAccessToken(admin)}`)
        .send({ stage: 'REJECTED' });

      const res = await testRequest(app)
        .post(`/api/complaint/${complaint.id}/assignment-action`)
        .send({ token, action: 'accept' });
      expect(res.status).toBe(409);
    });
  });

  it('an offer that expires sends the closed push', async () => {
    const { provider, complaint } = await offerTo();
    await prisma.complaint.update({
      where: { id: complaint.id },
      data:  { assignmentDeadline: new Date(Date.now() - 1000) },
    });

    const missed = await ComplaintService.expireUnansweredOffers();
    await flushBackgroundTasks();

    expect(missed).toEqual([provider.id]);
    expect(closedPushes()).toEqual([
      expect.objectContaining({ userId: provider.id, data: expect.objectContaining({ reason: 'expired' }) }),
    ]);
  });

  it('reassigning an unanswered offer closes it on the first provider\'s phone', async () => {
    const { provider, admin, complaint } = await offerTo();
    const second = await createUser(Role.PROVIDER);
    jest.clearAllMocks();

    await testRequest(app)
      .patch(`/api/complaint/${complaint.id}/assign`)
      .set('Authorization', `Bearer ${signAccessToken(admin)}`)
      .send({ providerId: second.id });
    await flushBackgroundTasks();

    expect(closedPushes()).toEqual([
      expect.objectContaining({ userId: provider.id, data: expect.objectContaining({ reason: 'reassigned' }) }),
    ]);
    expect(offerPushes().map((p) => p.userId)).toEqual([second.id]);
  });

  it('force-assigning the same provider closes their open offer alert', async () => {
    const { provider, admin, complaint } = await offerTo();
    jest.clearAllMocks();

    await testRequest(app)
      .patch(`/api/complaint/${complaint.id}/assign`)
      .set('Authorization', `Bearer ${signAccessToken(admin)}`)
      .send({ providerId: provider.id, force: true });
    await flushBackgroundTasks();

    expect(closedPushes()).toEqual([
      expect.objectContaining({ userId: provider.id, data: expect.objectContaining({ reason: 'force-assigned' }) }),
    ]);
  });

  it('an accepted job is never "closed" on the phone by a later reassignment push', async () => {
    const { provider, admin, complaint } = await offerTo();
    await testRequest(app)
      .patch(`/api/complaint/${complaint.id}/accept`)
      .set('Authorization', `Bearer ${signAccessToken(provider)}`);
    const second = await createUser(Role.PROVIDER);
    jest.clearAllMocks();

    await testRequest(app)
      .patch(`/api/complaint/${complaint.id}/assign`)
      .set('Authorization', `Bearer ${signAccessToken(admin)}`)
      .send({ providerId: second.id });
    await flushBackgroundTasks();

    expect(closedPushes()).toEqual([]);
  });

  describe('GET /api/complaint/assignment/pending', () => {
    const pending = (provider: Parameters<typeof signAccessToken>[0]) =>
      testRequest(app)
        .get('/api/complaint/assignment/pending')
        .set('Authorization', `Bearer ${signAccessToken(provider)}`);

    it('returns a live, unanswered offer so a missed ring can be answered on app open', async () => {
      const { provider, complaint } = await offerTo();
      const res = await pending(provider);
      expect(res.status).toBe(200);
      expect(res.body.data.complaints.map((c: { id: string }) => c.id)).toEqual([complaint.id]);
    });

    it('leaves out expired, accepted and cancelled offers', async () => {
      const { provider, complaint } = await offerTo();
      await prisma.complaint.update({
        where: { id: complaint.id },
        data:  { assignmentDeadline: new Date(Date.now() - 1000) },
      });
      expect((await pending(provider)).body.data.complaints).toEqual([]);

      const customer = await createUser(Role.CUSTOMER);
      const address = await createAddressFor(customer.id);
      await createComplaintFor(customer.id, address.id, { providerId: provider.id, providerAccepted: true });
      await createComplaintFor(customer.id, address.id, { providerId: provider.id, stage: 'REJECTED' });
      expect((await pending(provider)).body.data.complaints).toEqual([]);
    });
  });
});
