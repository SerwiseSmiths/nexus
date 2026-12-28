import { DutyActor, Role } from '@prisma/client';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAllTestTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createProviderWithSkills } from '../complaint/fixtures';
import { config } from '@/configs';
import { closeMongo, getMongoDb, PROVIDER_LOCATIONS, PROVIDER_ROUTES } from '@/configs/mongo.config';
import prisma from '@/services/prisma.service';
import { istDayKey } from '@/services/assignment-ranking.service';
import { ProviderDutyService } from '@/services/provider-duty.service';
import { flushBackgroundTasks } from '@/utils/background';
import type { ProviderLocationDoc, ProviderRouteDoc } from '@/types/provider-location.types';

const MIN = 60_000;
const SURAT = { lat: 21.1702, lng: 72.8311 };

describe('Provider location tracking', () => {
  let app: import('express').Express;
  let mongo: MongoMemoryServer;

  const bearer = (id: string, role: Role) => `Bearer ${signAccessToken({ id, phoneNo: '0000000000', role })}`;
  const admin = () => bearer('watchtower-admin', Role.ADMIN);

  // On duty since three hours ago, unless told otherwise.
  const onDutyProvider = async (startedAt = new Date(Date.now() - 180 * MIN)) => {
    const provider = await createProviderWithSkills([], { onDuty: true });
    await prisma.providerDutySession.deleteMany({ where: { providerId: provider.id } });
    await prisma.providerDutySession.create({ data: { providerId: provider.id, startedAt, startedBy: DutyActor.PROVIDER } });
    return provider;
  };
  const session = (id: string) =>
    testRequest(app).post('/api/me/location/session').set('Authorization', bearer(id, Role.PROVIDER));
  const tokenFor = async (id: string): Promise<string> => (await session(id)).body.data.token;
  const point = (agoMs: number, at = SURAT) => ({ ...at, accuracy: 12, recordedAt: Date.now() - agoMs });
  const upload = (token: string, points: object[], extra: object = {}) =>
    testRequest(app).post('/api/provider-location/points').send({ token, sentAt: Date.now(), points, ...extra });
  const list = () => testRequest(app).get('/api/user/providers/locations').set('Authorization', admin());
  const storedPoints = async (providerId: string) => {
    const docs = await (await getMongoDb()).collection<ProviderRouteDoc>(PROVIDER_ROUTES).find({ providerId }).toArray();
    return docs.flatMap((d) => d.points);
  };

  beforeAll(async () => {
    app = await getTestApp();
    mongo = await MongoMemoryServer.create();
  }, 120_000);

  beforeEach(async () => {
    await resetAllTestTables();
    config.mongo = { uri: mongo.getUri(), dbName: 'location_test' };
    const db = await getMongoDb();
    await Promise.all([PROVIDER_LOCATIONS, PROVIDER_ROUTES].map((c) => db.collection(c).deleteMany({})));
  });

  afterAll(async () => {
    await flushBackgroundTasks();
    await closeMongo();
    await mongo.stop();
    await prisma.$disconnect();
  });

  it('shows an on-duty provider on the admin list after an upload', async () => {
    const provider = await onDutyProvider();
    const res = await upload(await tokenFor(provider.id), [point(MIN)]);
    expect(res.body.data).toEqual({ tracking: true, accepted: 1 });

    const listed = await list();
    expect(listed.status).toBe(200);
    expect(listed.body.data.providers).toHaveLength(1);
    expect(listed.body.data.providers[0]).toMatchObject({ id: provider.id, status: 'ACTIVE', position: SURAT });
  });

  it('refuses a session while off duty', async () => {
    const provider = await createProviderWithSkills([], { onDuty: false });
    expect((await session(provider.id)).status).toBe(409);
  });

  it('tells the phone to stop and stores nothing once the provider is off duty', async () => {
    const provider = await onDutyProvider();
    const token = await tokenFor(provider.id);
    await ProviderDutyService.setDuty({ providerId: provider.id, isOnDuty: false, actor: DutyActor.ADMIN });

    expect((await upload(token, [point(MIN)])).body.data).toEqual({ tracking: false, accepted: 0 });
    expect(await storedPoints(provider.id)).toHaveLength(0);
    expect((await list()).body.data.providers).toHaveLength(0);
  });

  it('stops tracking an inactive provider', async () => {
    const provider = await onDutyProvider();
    const token = await tokenFor(provider.id);
    await prisma.user.update({ where: { id: provider.id }, data: { isActive: false } });
    expect((await upload(token, [point(MIN)])).body.data.tracking).toBe(false);
  });

  it('rejects a session token, and a location token used as a session', async () => {
    const provider = await onDutyProvider();
    const accessToken = signAccessToken({ id: provider.id, phoneNo: provider.phoneNo, role: Role.PROVIDER });
    expect((await upload(accessToken, [point(MIN)])).status).toBe(401);
    expect((await upload('nonsense', [point(MIN)])).status).toBe(401);

    const locationToken = await tokenFor(provider.id);
    const asSession = await testRequest(app).get('/api/me/duty').set('Authorization', `Bearer ${locationToken}`);
    expect(asSession.status).toBe(401);
  });

  it('drops points recorded before duty started or in the future', async () => {
    const provider = await onDutyProvider(new Date(Date.now() - 30 * MIN));
    const res = await upload(await tokenFor(provider.id), [point(60 * MIN), point(20 * MIN), point(-10 * MIN)]);
    expect(res.body.data.accepted).toBe(1);
  });

  it('corrects a phone clock that is an hour fast', async () => {
    const provider = await onDutyProvider();
    const ahead = 60 * MIN;
    const res = await upload(await tokenFor(provider.id), [point(MIN - ahead)], { sentAt: Date.now() + ahead });
    expect(res.body.data.accepted).toBe(1);
    const [{ position }] = (await list()).body.data.providers;
    expect(Math.abs(Date.now() - MIN - Date.parse(position.recordedAt))).toBeLessThan(5_000);
  });

  it('thins the route but keeps the latest position fresh', async () => {
    const provider = await onDutyProvider();
    const near = { lat: SURAT.lat + 0.0001, lng: SURAT.lng }; // ~11 m
    const far = { lat: SURAT.lat + 0.001, lng: SURAT.lng }; // ~111 m
    await upload(await tokenFor(provider.id), [
      point(30 * MIN),
      point(29 * MIN, near), // too close, too soon
      point(28 * MIN, far), // moved
      point(17 * MIN, far), // standing still, but 11 minutes later
      point(16 * MIN, far), // too soon
    ]);
    expect(await storedPoints(provider.id)).toHaveLength(3);
    const [{ position }] = (await list()).body.data.providers;
    expect(Math.abs(Date.now() - 16 * MIN - Date.parse(position.recordedAt))).toBeLessThan(5_000);
  });

  it('does not duplicate a batch sent again, one after another or at once', async () => {
    const provider = await onDutyProvider();
    const token = await tokenFor(provider.id);
    const batch = [point(30 * MIN), point(15 * MIN)];
    await Promise.all([upload(token, batch), upload(token, batch)]);
    expect((await upload(token, batch)).body.data.accepted).toBe(0);
    expect(await storedPoints(provider.id)).toHaveLength(2);
  });

  it('returns one day of the route to an admin', async () => {
    const provider = await onDutyProvider();
    const p = point(MIN);
    await upload(await tokenFor(provider.id), [p]);
    const get = (date: string) =>
      testRequest(app).get(`/api/user/providers/${provider.id}/route?date=${date}`).set('Authorization', admin());

    expect((await get(istDayKey(new Date(p.recordedAt)))).body.data.points).toHaveLength(1);
    expect((await get('2020-01-01')).body.data.points).toEqual([]);
    expect((await get('2020-02-31')).status).toBe(400);
    expect((await get('yesterday')).status).toBe(400);
  });

  it('reports why location is off, and recovers on the next point', async () => {
    const provider = await onDutyProvider();
    const status = async () => (await list()).body.data.providers[0].status;
    expect(await status()).toBeNull();

    const denied = await testRequest(app)
      .post('/api/me/location/status')
      .set('Authorization', bearer(provider.id, Role.PROVIDER))
      .send({ status: 'PERMISSION_DENIED' });
    expect(denied.status).toBe(200);
    expect(await status()).toBe('PERMISSION_DENIED');

    const token = await tokenFor(provider.id);
    await upload(token, [], { status: 'GPS_OFF' });
    expect(await status()).toBe('GPS_OFF');
    await upload(token, [point(MIN)]);
    expect(await status()).toBe('ACTIVE');
  });

  it('is admin only', async () => {
    const provider = await onDutyProvider();
    const asProvider = bearer(provider.id, Role.PROVIDER);
    for (const url of ['/api/user/providers/locations', `/api/user/providers/${provider.id}/route`]) {
      expect((await testRequest(app).get(url)).status).toBe(401);
      expect((await testRequest(app).get(url).set('Authorization', asProvider)).status).toBe(403);
    }
  });

  it('validates coordinates', async () => {
    const provider = await onDutyProvider();
    const token = await tokenFor(provider.id);
    expect((await upload(token, [point(MIN, { lat: 91, lng: 0 })])).status).toBe(400);
    expect((await upload(token, [{ recordedAt: Date.now() }])).status).toBe(400);
  });

  it('expires stored data after 30 days', async () => {
    const provider = await onDutyProvider();
    await upload(await tokenFor(provider.id), [point(MIN)]);
    const db = await getMongoDb();
    for (const name of [PROVIDER_LOCATIONS, PROVIDER_ROUTES]) {
      expect(await db.collection(name).indexes()).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 })]),
      );
      const doc = await db.collection<ProviderLocationDoc | ProviderRouteDoc>(name).findOne({});
      const days = (doc!.expiresAt.getTime() - Date.now()) / (24 * 60 * MIN);
      expect(days).toBeGreaterThan(28.9);
      expect(days).toBeLessThan(31.1);
    }
  });

  it('removes the locations of a deleted provider', async () => {
    const provider = await onDutyProvider();
    await upload(await tokenFor(provider.id), [point(MIN)]);
    const res = await testRequest(app).delete(`/api/user/providers/${provider.id}`).set('Authorization', admin());
    expect(res.status).toBe(200);
    await flushBackgroundTasks();
    const db = await getMongoDb();
    expect(await db.collection(PROVIDER_LOCATIONS).countDocuments()).toBe(0);
    expect(await db.collection(PROVIDER_ROUTES).countDocuments()).toBe(0);
  });

  describe.each([
    ['not configured', undefined],
    ['unreachable', 'mongodb://127.0.0.1:1/?directConnection=true'],
  ])('when MongoDB is %s', (_name, uri) => {
    beforeEach(async () => {
      await closeMongo();
      config.mongo = { uri, dbName: 'location_test' };
    });
    afterEach(() => closeMongo());

    it('answers 503 for locations while duty and deletion keep working', async () => {
      const provider = await onDutyProvider();
      expect((await list()).status).toBe(503);

      const duty = await testRequest(app)
        .patch('/api/me/duty')
        .set('Authorization', bearer(provider.id, Role.PROVIDER))
        .send({ isOnDuty: false });
      expect(duty.status).toBe(200);
      const deleted = await testRequest(app).delete(`/api/user/providers/${provider.id}`).set('Authorization', admin());
      expect(deleted.status).toBe(200);
      await flushBackgroundTasks();
    });
  });
});
