import { Role } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAuthTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import prisma from '@/services/prisma.service';

jest.mock('@/services/hanuotp.service', () => ({ sendOtpSms: jest.fn() }));
jest.mock('@/services/strapi.service', () => ({
  StrapiService: { fetchWelcomeBonus: jest.fn().mockResolvedValue(null), ping: jest.fn() },
}));
jest.mock('@/services/telegram.service', () => ({
  TelegramService: { notifyNewUser: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('@/services/notification.service', () => ({
  NotificationService: { sendToUser: jest.fn().mockResolvedValue(undefined) },
}));
import { sendOtpSms } from '@/services/hanuotp.service';
const mockSendOtpSms = sendOtpSms as jest.Mock;

const PHONE = '9876500099';
const bearer = (role: Role) => `Bearer ${signAccessToken({ id: 'test-actor', phoneNo: '0000000000', role })}`;

describe('Static OTPs', () => {
  let app: import('express').Express;

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetAuthTables();
    mockSendOtpSms.mockReset().mockResolvedValue({ success: true });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const create = (body: object) =>
    testRequest(app).post('/api/static-otps').set('Authorization', bearer(Role.ADMIN)).send(body);
  const patch = (id: string, body: object) =>
    testRequest(app).patch(`/api/static-otps/${id}`).set('Authorization', bearer(Role.ADMIN)).send(body);
  const remove = (id: string) =>
    testRequest(app).delete(`/api/static-otps/${id}`).set('Authorization', bearer(Role.ADMIN));
  const requestOtp = () => testRequest(app).post('/api/auth/request-otp').send({ phoneNo: PHONE });
  const verify = (otp: string) => testRequest(app).post('/api/auth/verify-otp').send({ phoneNo: PHONE, otp });

  it('is admin only', async () => {
    expect((await testRequest(app).get('/api/static-otps')).status).toBe(401);
    for (const role of [Role.CUSTOMER, Role.PROVIDER]) {
      const res = await testRequest(app)
        .post('/api/static-otps')
        .set('Authorization', bearer(role))
        .send({ phoneNo: PHONE, otp: '111222' });
      expect(res.status).toBe(403);
    }
    expect(await prisma.staticOtp.count()).toBe(0);
  });

  it.each([{ phoneNo: '123', otp: '111222' }, { phoneNo: PHONE, otp: '12' }, { phoneNo: PHONE }])(
    'rejects invalid input %j',
    async (body) => {
      expect((await create(body)).status).toBe(400);
    },
  );

  it('logs a number in with its code and no SMS, and follows a code change immediately', async () => {
    const created = await create({ phoneNo: PHONE, otp: '111222', label: 'QA' });
    expect(created.status).toBe(201);

    await requestOtp();
    expect(mockSendOtpSms).not.toHaveBeenCalled();
    expect((await verify('111222')).status).toBe(200);
    // Two logins in the same second sign identical refresh tokens (unique hash), so clear the first.
    await prisma.refreshToken.deleteMany({});

    expect((await patch(created.body.data.staticOtp.id, { otp: '333444' })).status).toBe(200);
    await requestOtp();
    expect((await verify('111222')).status).toBe(400);
    expect((await verify('333444')).status).toBe(200);
  });

  it('works for provider login', async () => {
    await prisma.user.create({ data: { phoneNo: PHONE, role: Role.PROVIDER } });
    await create({ phoneNo: PHONE, otp: '111222' });

    await testRequest(app).post('/api/auth/provider/request-otp').send({ phoneNo: PHONE });
    const res = await testRequest(app).post('/api/auth/provider/verify-otp').send({ phoneNo: PHONE, otp: '111222' });

    expect(res.status).toBe(200);
    expect(mockSendOtpSms).not.toHaveBeenCalled();
  });

  it('goes back to real SMS when switched off or deleted', async () => {
    const { id } = (await create({ phoneNo: PHONE, otp: '111222' })).body.data.staticOtp;

    await patch(id, { isActive: false });
    await requestOtp();
    expect(mockSendOtpSms).toHaveBeenCalledTimes(1);
    expect((await verify('111222')).status).toBe(400);

    await patch(id, { isActive: true });
    expect((await remove(id)).status).toBe(200);
    await requestOtp();
    expect(mockSendOtpSms).toHaveBeenCalledTimes(2);
    expect((await verify('111222')).status).toBe(400);
  });

  it('refuses a duplicate number, but allows it again after deletion', async () => {
    const { id } = (await create({ phoneNo: PHONE, otp: '111222' })).body.data.staticOtp;
    expect((await create({ phoneNo: PHONE, otp: '333444' })).status).toBe(409);

    await remove(id);
    expect((await create({ phoneNo: PHONE, otp: '333444' })).status).toBe(201);
    const list = await testRequest(app).get('/api/static-otps').set('Authorization', bearer(Role.ADMIN));
    expect(list.body.data.staticOtps).toHaveLength(1);
    expect((await patch(id, { otp: '555666' })).status).toBe(404);
  });
});
