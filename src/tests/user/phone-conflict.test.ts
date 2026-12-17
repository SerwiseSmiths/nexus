import { Role } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAllTestTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import prisma from '@/services/prisma.service';
import { RealtimeService } from '@/services/realtime.service';

const PHONE = '9876500011';
const body = { firstName: 'New', lastName: 'Provider', phoneNo: PHONE };
const adminToken = () => signAccessToken({ id: 'test-admin', phoneNo: '0000000000', role: Role.ADMIN });

describe('Admin account creation — phone number already in use', () => {
  let app: import('express').Express;

  const post = (path: string, payload: object) =>
    testRequest(app).post(path).set('Authorization', `Bearer ${adminToken()}`).send(payload);

  beforeAll(async () => {
    jest.spyOn(RealtimeService, 'emitProviderProfileUpdated').mockResolvedValue(undefined);
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetAllTestTables();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('says the number belongs to a customer when adding a provider', async () => {
    await prisma.user.create({ data: { phoneNo: PHONE, role: Role.CUSTOMER } });

    const res = await post('/api/user/providers', body);

    expect(res.status).toBe(409);
    expect(res.body.message).toBe('A user with this phone number already exists (existing customer account)');
  });

  it('returns 409, not a database error, when a deleted account holds the number', async () => {
    await prisma.user.create({ data: { phoneNo: PHONE, role: Role.PROVIDER, isDeleted: true } });

    const res = await post('/api/user/providers', body);

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('existing deleted provider account');
  });

  it('matches the number even with surrounding spaces', async () => {
    await prisma.user.create({ data: { phoneNo: PHONE, role: Role.PROVIDER } });

    const res = await post('/api/user/customers', { ...body, phoneNo: ` ${PHONE} ` });

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('existing provider account');
  });

  it('creates the provider when the number is free, and lets it keep its own number on edit', async () => {
    const created = await post('/api/user/providers', body);
    expect(created.status).toBe(201);

    const res = await testRequest(app)
      .patch(`/api/user/providers/${created.body.data.provider.id}`)
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ phoneNo: `${PHONE} ` });
    expect(res.status).toBe(200);
  });
});
