import prisma from '@/services/prisma.service';
import { Role } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAllTestTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createUser, createAddressFor, createComplaintFor, createDeviceFor } from '../complaint/fixtures';

type TestUser = { id: string; phoneNo: string; role: Role };

// Archive, restore and move house (same customer) — AddressService.
describe('Address archive + move house', () => {
  let app: import('express').Express;

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetAllTestTables();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const auth = (user: TestUser) => `Bearer ${signAccessToken(user)}`;

  // A customer with an old home holding two devices, and a new home.
  async function setup() {
    const customer = await createUser();
    const oldHome = await createAddressFor(customer.id);
    const newHome = await createAddressFor(customer.id);
    const fridge = await createDeviceFor(customer.id, 'fridge', oldHome.id);
    const ac = await createDeviceFor(customer.id, 'air_conditioner', oldHome.id);
    return { customer, oldHome, newHome, fridge, ac };
  }

  const move = (user: TestUser, fromId: string, body: Record<string, unknown>) =>
    testRequest(app).post(`/api/me/addresses/${fromId}/move`).set('Authorization', auth(user)).send(body);

  describe('POST /api/me/addresses/:id/move', () => {
    it('moves every device by default, archives the old address as MOVED and records the move', async () => {
      const { customer, oldHome, newHome, fridge, ac } = await setup();

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id, note: 'Shifted to Bopal' });

      expect(res.status).toBe(200);
      expect(res.body.data.fromAddress).toMatchObject({ isDeleted: true, archiveReason: 'MOVED' });
      expect(res.body.data.toAddress).toMatchObject({ id: newHome.id, isDeleted: false });
      expect([...res.body.data.transfer.deviceIds].sort()).toEqual([fridge.id, ac.id].sort());
      expect(res.body.data.transfer).toMatchObject({ actorId: customer.id, actorRole: 'CUSTOMER', note: 'Shifted to Bopal' });

      const devices = await prisma.device.findMany({ where: { userId: customer.id } });
      expect(devices.every((d) => d.addressId === newHome.id)).toBe(true);

      const previous = await testRequest(app).get('/api/me/addresses/previous').set('Authorization', auth(customer));
      expect(previous.status).toBe(200);
      expect(previous.body.data.addresses.map((a: { id: string }) => a.id)).toEqual([oldHome.id]);

      const history = await testRequest(app).get('/api/me/addresses/transfers').set('Authorization', auth(customer));
      expect(history.status).toBe(200);
      expect(history.body.data.transfers).toHaveLength(1);
      expect(history.body.data.transfers[0].fromAddress.id).toBe(oldHome.id);
      expect(history.body.data.transfers[0].toAddress.id).toBe(newHome.id);
    });

    it('moves only the selected devices and can keep the old address active', async () => {
      const { customer, oldHome, newHome, fridge, ac } = await setup();

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id, deviceIds: [fridge.id], archiveOld: false });

      expect(res.status).toBe(200);
      expect(res.body.data.fromAddress.isDeleted).toBe(false);
      expect((await prisma.device.findUniqueOrThrow({ where: { id: fridge.id } })).addressId).toBe(newHome.id);
      expect((await prisma.device.findUniqueOrThrow({ where: { id: ac.id } })).addressId).toBe(oldHome.id);
    });

    it('leaves finished jobs on the old address', async () => {
      const { customer, oldHome, newHome } = await setup();
      const done = await createComplaintFor(customer.id, oldHome.id, { stage: 'COMPLETED' });

      expect((await move(customer, oldHome.id, { toAddressId: newHome.id })).status).toBe(200);

      const job = await prisma.complaint.findUniqueOrThrow({ where: { id: done.id } });
      expect(job.addressId).toBe(oldHome.id);
    });

    it('rejects moving to the same address (400)', async () => {
      const { customer, oldHome } = await setup();
      const res = await move(customer, oldHome.id, { toAddressId: oldHome.id });
      expect(res.status).toBe(400);
    });

    it('rejects another customer\'s address as the destination (404) and changes nothing', async () => {
      const { customer, oldHome, fridge } = await setup();
      const other = await createUser();
      const othersHome = await createAddressFor(other.id);

      const res = await move(customer, oldHome.id, { toAddressId: othersHome.id });

      expect(res.status).toBe(404);
      expect((await prisma.device.findUniqueOrThrow({ where: { id: fridge.id } })).addressId).toBe(oldHome.id);
      expect((await prisma.address.findUniqueOrThrow({ where: { id: oldHome.id } })).isDeleted).toBe(false);
    });

    it('rejects moving from another customer\'s address (404)', async () => {
      const { customer, newHome } = await setup();
      const other = await createUser();
      const othersHome = await createAddressFor(other.id);

      const res = await move(customer, othersHome.id, { toAddressId: newHome.id });
      expect(res.status).toBe(404);
    });

    it('rejects an archived destination (404)', async () => {
      const { customer, oldHome, newHome } = await setup();
      await prisma.address.update({ where: { id: newHome.id }, data: { isDeleted: true } });

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id });
      expect(res.status).toBe(404);
    });

    it('rejects a device that is not at the old address (400)', async () => {
      const { customer, oldHome, newHome } = await setup();
      const elsewhere = await createDeviceFor(customer.id, 'fridge', newHome.id);

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id, deviceIds: [elsewhere.id] });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Some devices are not at this address');
    });

    it('rejects a move with nothing to do (400)', async () => {
      const customer = await createUser();
      const oldHome = await createAddressFor(customer.id);
      const newHome = await createAddressFor(customer.id);

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id, archiveOld: false });
      expect(res.status).toBe(400);
    });

    it('refuses while a job is open at the old address (409) and changes nothing', async () => {
      const { customer, oldHome, newHome, fridge } = await setup();
      await createComplaintFor(customer.id, oldHome.id);

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id });

      expect(res.status).toBe(409);
      expect((await prisma.device.findUniqueOrThrow({ where: { id: fridge.id } })).addressId).toBe(oldHome.id);
      expect(await prisma.addressTransfer.count()).toBe(0);
    });

    it('refuses to move a device that has an open job (409)', async () => {
      const { customer, oldHome, newHome, fridge } = await setup();
      const job = await createComplaintFor(customer.id, oldHome.id);
      await prisma.complaintDevice.create({ data: { complaintId: job.id, deviceId: fridge.id } });

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id, deviceIds: [fridge.id], archiveOld: false });

      expect(res.status).toBe(409);
      expect(res.body.data).toEqual({ deviceIds: [fridge.id] });
    });

    it('can still move devices left behind at an already-archived address', async () => {
      const { customer, oldHome, newHome, fridge } = await setup();
      await prisma.address.update({ where: { id: oldHome.id }, data: { isDeleted: true, archiveReason: 'ARCHIVED' } });

      const res = await move(customer, oldHome.id, { toAddressId: newHome.id });

      expect(res.status).toBe(200);
      expect((await prisma.device.findUniqueOrThrow({ where: { id: fridge.id } })).addressId).toBe(newHome.id);
      // Its reason is kept, not overwritten with MOVED.
      expect(res.body.data.fromAddress.archiveReason).toBe('ARCHIVED');
    });

    it('rejects a body without toAddressId (400)', async () => {
      const { customer, oldHome } = await setup();
      const res = await move(customer, oldHome.id, {});
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('toAddressId is required');
    });
  });

  describe('archive, delete and restore (customer)', () => {
    it('archive lists the address among previous ones; delete does not', async () => {
      const customer = await createUser();
      const archived = await createAddressFor(customer.id);
      const deleted = await createAddressFor(customer.id);

      const a = await testRequest(app).patch(`/api/me/addresses/${archived.id}/archive`).set('Authorization', auth(customer));
      const d = await testRequest(app).delete(`/api/me/addresses/${deleted.id}`).set('Authorization', auth(customer));
      expect(a.status).toBe(200);
      expect(d.status).toBe(200);

      const previous = await testRequest(app).get('/api/me/addresses/previous').set('Authorization', auth(customer));
      expect(previous.body.data.addresses.map((x: { id: string }) => x.id)).toEqual([archived.id]);
    });

    it('archive and delete are refused while a job is open there (409)', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      await createComplaintFor(customer.id, address.id);

      const a = await testRequest(app).patch(`/api/me/addresses/${address.id}/archive`).set('Authorization', auth(customer));
      const d = await testRequest(app).delete(`/api/me/addresses/${address.id}`).set('Authorization', auth(customer));
      expect(a.status).toBe(409);
      expect(d.status).toBe(409);
      expect((await prisma.address.findUniqueOrThrow({ where: { id: address.id } })).isDeleted).toBe(false);
    });

    it('a finished job does not block archiving', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      await createComplaintFor(customer.id, address.id, { stage: 'COMPLETED' });

      const res = await testRequest(app).patch(`/api/me/addresses/${address.id}/archive`).set('Authorization', auth(customer));
      expect(res.status).toBe(200);
    });

    it('a customer can restore a previous address but not a deleted one', async () => {
      const customer = await createUser();
      const archived = await createAddressFor(customer.id);
      const deleted = await createAddressFor(customer.id);
      await testRequest(app).patch(`/api/me/addresses/${archived.id}/archive`).set('Authorization', auth(customer));
      await testRequest(app).delete(`/api/me/addresses/${deleted.id}`).set('Authorization', auth(customer));

      const ok = await testRequest(app).patch(`/api/me/addresses/${archived.id}/restore`).set('Authorization', auth(customer));
      const no = await testRequest(app).patch(`/api/me/addresses/${deleted.id}/restore`).set('Authorization', auth(customer));
      expect(ok.status).toBe(200);
      expect(ok.body.data.address).toMatchObject({ isDeleted: false, archiveReason: null });
      expect(no.status).toBe(404);
    });

    it('a provider\'s profile address cannot be archived (400)', async () => {
      const provider = await createUser(Role.PROVIDER);
      const address = await createAddressFor(provider.id);
      await prisma.providerProfile.create({ data: { userId: provider.id, currentAddressId: address.id } });

      const res = await testRequest(app).patch(`/api/me/addresses/${address.id}/archive`).set('Authorization', auth(provider));
      expect(res.status).toBe(400);
    });
  });

  describe('admin', () => {
    it('moves house for a customer and lists the history', async () => {
      const { customer, oldHome, newHome, fridge } = await setup();
      const admin = await createUser(Role.ADMIN);

      const res = await testRequest(app)
        .post(`/api/user/customers/${customer.id}/addresses/${oldHome.id}/move`)
        .set('Authorization', auth(admin))
        .send({ toAddressId: newHome.id });

      expect(res.status).toBe(200);
      expect(res.body.data.transfer).toMatchObject({ userId: customer.id, actorId: admin.id, actorRole: 'ADMIN' });
      expect((await prisma.device.findUniqueOrThrow({ where: { id: fridge.id } })).addressId).toBe(newHome.id);

      const history = await testRequest(app)
        .get(`/api/user/customers/${customer.id}/address-transfers`)
        .set('Authorization', auth(admin));
      expect(history.status).toBe(200);
      expect(history.body.data.transfers).toHaveLength(1);
    });

    it('an admin can restore a customer-deleted address', async () => {
      const customer = await createUser();
      const admin = await createUser(Role.ADMIN);
      const address = await createAddressFor(customer.id);
      await testRequest(app).delete(`/api/me/addresses/${address.id}`).set('Authorization', auth(customer));

      const res = await testRequest(app)
        .patch(`/api/user/customers/${customer.id}/addresses/${address.id}/restore`)
        .set('Authorization', auth(admin));
      expect(res.status).toBe(200);
    });

    it('a customer cannot use the admin move endpoint (403)', async () => {
      const { customer, oldHome, newHome } = await setup();
      const res = await testRequest(app)
        .post(`/api/user/customers/${customer.id}/addresses/${oldHome.id}/move`)
        .set('Authorization', auth(customer))
        .send({ toAddressId: newHome.id });
      expect(res.status).toBe(403);
    });
  });
});
