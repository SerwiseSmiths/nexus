import fs from 'fs';
import path from 'path';
import prisma from '@/services/prisma.service';
import { ComplaintService } from '@/services/complaint.service';
import { Role } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAllTestTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createUser, createAddressFor, createComplaintFor, createDeviceFor } from '../complaint/fixtures';

jest.mock('@/services/realtime.service', () => ({
  RealtimeService: {
    emitComplaintCreated: jest.fn().mockResolvedValue(undefined),
    emitProviderAssigned: jest.fn().mockResolvedValue(undefined),
    emitStageChanged: jest.fn().mockResolvedValue(undefined),
    emitComplaintUpdated: jest.fn().mockResolvedValue(undefined),
    emitCustomerDevicesUpdated: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('@/services/notification.service', () => ({
  NotificationService: { sendToUser: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('@/services/telegram.service', () => ({
  TelegramService: {
    notifyComplaintCreated: jest.fn().mockResolvedValue(undefined),
    notifyComplaintUpdated: jest.fn().mockResolvedValue(undefined),
    notifyNoProviderMatch: jest.fn().mockResolvedValue(undefined),
  },
}));

type TestUser = { id: string; phoneNo: string; role: Role };

// Stage A fixes for the address module (2026-12-19).
describe('Address module gaps', () => {
  let app: import('express').Express;

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetAllTestTables();
    await prisma.paymentOrder.deleteMany({});
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const auth = (user: TestUser) => `Bearer ${signAccessToken(user)}`;
  const archive = (user: TestUser, id: string) =>
    testRequest(app).patch(`/api/me/addresses/${id}/archive`).set('Authorization', auth(user));

  async function pendingBooking(userId: string, addressId: string, minutesAgo = 0) {
    return prisma.paymentOrder.create({
      data: {
        userId,
        razorpayOrderId: `order_${Math.random().toString(36).slice(2)}`,
        amount: 18500,
        purpose: 'complaint_payment',
        meta: { addressId, requestedDevices: [{ deviceKey: 'fridge', quantity: 1 }] },
        status: 'PENDING',
        createdAt: new Date(Date.now() - minutesAgo * 60 * 1000),
      },
    });
  }

  describe('#1 booking being paid for', () => {
    it('blocks archive, delete and move while a recent booking for the address is unpaid', async () => {
      const customer = await createUser();
      const oldHome = await createAddressFor(customer.id);
      const newHome = await createAddressFor(customer.id);
      await pendingBooking(customer.id, oldHome.id);

      const a = await archive(customer, oldHome.id);
      const d = await testRequest(app).delete(`/api/me/addresses/${oldHome.id}`).set('Authorization', auth(customer));
      const m = await testRequest(app)
        .post(`/api/me/addresses/${oldHome.id}/move`)
        .set('Authorization', auth(customer))
        .send({ toAddressId: newHome.id });

      expect([a.status, d.status, m.status]).toEqual([409, 409, 409]);
      expect(a.body.message).toBe('A booking for this address is being paid for. Try again in a few minutes.');
    });

    it('ignores an abandoned checkout older than the hold window', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      await pendingBooking(customer.id, address.id, 120);

      expect((await archive(customer, address.id)).status).toBe(200);
    });

    it('a booking for another address does not block', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      const other = await createAddressFor(customer.id);
      await pendingBooking(customer.id, other.id);

      expect((await archive(customer, address.id)).status).toBe(200);
    });

    it('a paid booking still gets its ticket if the address was archived meanwhile, flagged in the notes', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      await prisma.address.update({ where: { id: address.id }, data: { isDeleted: true, archiveReason: 'ARCHIVED' } });

      const [ticket] = await ComplaintService.createComplaint(
        {
          userId: customer.id,
          title: 'Service Visit',
          notes: 'Payment: UPI',
          addressId: address.id,
          requestedDevices: [{ deviceKey: 'fridge', quantity: 1 }],
        },
        { allowArchivedAddress: true },
      );

      expect(ticket.addressId).toBe(address.id);
      expect(ticket.notes).toMatch(/^⚠ Booked for an address the customer removed/);
      expect(ticket.notes).toContain('Payment: UPI');
    });

    it('without that option an archived address is still refused', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      await prisma.address.update({ where: { id: address.id }, data: { isDeleted: true } });

      await expect(
        ComplaintService.createComplaint({
          userId: customer.id,
          title: 'x',
          addressId: address.id,
          requestedDevices: [{ deviceKey: 'fridge', quantity: 1 }],
        }),
      ).rejects.toMatchObject({ statusCode: 404 });
    });
  });

  describe('#2 reopen on an archived address', () => {
    async function closedJobAtArchivedAddress() {
      const customer = await createUser();
      const oldHome = await createAddressFor(customer.id);
      const newHome = await createAddressFor(customer.id);
      const job = await createComplaintFor(customer.id, oldHome.id, { stage: 'COMPLETED' });
      await prisma.address.update({ where: { id: oldHome.id }, data: { isDeleted: true, archiveReason: 'MOVED' } });
      return { customer, oldHome, newHome, job };
    }

    it('refuses with ADDRESS_ARCHIVED when no new address is given', async () => {
      const { customer, job } = await closedJobAtArchivedAddress();

      const res = await testRequest(app)
        .post(`/api/complaint/${job.id}/reopen`)
        .set('Authorization', auth(customer))
        .send({});

      expect(res.status).toBe(409);
      expect(res.body.data).toEqual({ code: 'ADDRESS_ARCHIVED' });
      expect(await prisma.complaint.count({ where: { parentId: job.id } })).toBe(0);
    });

    it('reopens at the new address when one is given', async () => {
      const { customer, newHome, job } = await closedJobAtArchivedAddress();

      const res = await testRequest(app)
        .post(`/api/complaint/${job.id}/reopen`)
        .set('Authorization', auth(customer))
        .send({ addressId: newHome.id });

      expect(res.status).toBe(201);
      expect(res.body.data.complaint.addressId).toBe(newHome.id);
    });
  });

  describe('#3 booking vs archive race', () => {
    it('never leaves an open ticket on an archived address', async () => {
      for (let i = 0; i < 5; i++) {
        const customer = await createUser();
        const address = await createAddressFor(customer.id);

        await Promise.allSettled([
          testRequest(app)
            .post('/api/complaint')
            .set('Authorization', auth(customer))
            .send({ title: 'AC', addressId: address.id, requestedDevices: [{ deviceKey: 'fridge', quantity: 1 }] }),
          archive(customer, address.id),
        ]);

        const row = await prisma.address.findUniqueOrThrow({ where: { id: address.id } });
        const openJobs = await prisma.complaint.count({
          where: { addressId: address.id, stage: { notIn: ['COMPLETED', 'REJECTED'] } },
        });
        // Exactly one of the two won.
        expect(row.isDeleted && openJobs > 0).toBe(false);
        expect(row.isDeleted || openJobs > 0).toBe(true);
      }
    });
  });

  describe('#4 setting a device address', () => {
    it('a customer can place a device saved without an address, recorded in its history', async () => {
      const customer = await createUser();
      const home = await createAddressFor(customer.id);
      const device = await createDeviceFor(customer.id, 'fridge');

      const res = await testRequest(app)
        .patch(`/api/device/${device.id}`)
        .set('Authorization', auth(customer))
        .send({ addressId: home.id });

      expect(res.status).toBe(200);
      expect((await prisma.device.findUniqueOrThrow({ where: { id: device.id } })).addressId).toBe(home.id);
      const history = await prisma.deviceWorkHistory.findMany({ where: { deviceId: device.id, event: 'RELOCATED' } });
      expect(history).toHaveLength(1);
      expect(history[0].notes).toBe('Placed at 12B, Green Meadows');
    });

    it('rejects another customer\'s address (404) and a device with an open job (409)', async () => {
      const customer = await createUser();
      const other = await createUser();
      const home = await createAddressFor(customer.id);
      const second = await createAddressFor(customer.id);
      const device = await createDeviceFor(customer.id, 'fridge', home.id);

      const foreign = await testRequest(app)
        .patch(`/api/device/${device.id}`)
        .set('Authorization', auth(customer))
        .send({ addressId: (await createAddressFor(other.id)).id });
      expect(foreign.status).toBe(404);

      const job = await createComplaintFor(customer.id, home.id);
      await prisma.complaintDevice.create({ data: { complaintId: job.id, deviceId: device.id } });
      const busy = await testRequest(app)
        .patch(`/api/device/${device.id}`)
        .set('Authorization', auth(customer))
        .send({ addressId: second.id });
      expect(busy.status).toBe(409);
    });

    it('an admin can set a customer device\'s address', async () => {
      const customer = await createUser();
      const admin = await createUser(Role.ADMIN);
      const home = await createAddressFor(customer.id);
      const device = await createDeviceFor(customer.id, 'fridge');

      const res = await testRequest(app)
        .patch(`/api/device/customer/${customer.id}/${device.id}/address`)
        .set('Authorization', auth(admin))
        .send({ addressId: home.id });

      expect(res.status).toBe(200);
      expect(res.body.data.device.addressId).toBe(home.id);
    });

    it('move house can take unassigned devices along', async () => {
      const customer = await createUser();
      const oldHome = await createAddressFor(customer.id);
      const newHome = await createAddressFor(customer.id);
      const atOld = await createDeviceFor(customer.id, 'fridge', oldHome.id);
      const loose = await createDeviceFor(customer.id, 'geyser');

      const res = await testRequest(app)
        .post(`/api/me/addresses/${oldHome.id}/move`)
        .set('Authorization', auth(customer))
        .send({ toAddressId: newHome.id, deviceIds: [atOld.id, loose.id] });

      expect(res.status).toBe(200);
      const devices = await prisma.device.findMany({ where: { id: { in: [atOld.id, loose.id] } } });
      expect(devices.every((d) => d.addressId === newHome.id)).toBe(true);
    });
  });

  describe('#7 saved address on nested complaints', () => {
    it('a complaint included under another model shows the address it closed with', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      const job = await createComplaintFor(customer.id, address.id);
      await prisma.complaint.update({
        where: { id: job.id },
        data: { addressSnapshot: { houseNo: 'OLD-1', societyName: 'Old Society' } },
      });
      await prisma.address.update({ where: { id: address.id }, data: { houseNo: 'NEW-9' } });

      const user = await prisma.user.findUniqueOrThrow({
        where: { id: customer.id },
        include: { complaintsAsCustomer: { include: { address: true } } },
      });

      expect(user.complaintsAsCustomer[0].address.houseNo).toBe('OLD-1');
      expect(user.complaintsAsCustomer[0].address.societyName).toBe('Old Society');
    });
  });

  describe('#8 move history', () => {
    it('moving house writes a RELOCATED entry on each moved device', async () => {
      const customer = await createUser();
      const oldHome = await createAddressFor(customer.id);
      const newHome = await prisma.address.create({
        data: { userId: customer.id, houseNo: 'B-4', societyName: 'Shanti Park' },
      });
      const fridge = await createDeviceFor(customer.id, 'fridge', oldHome.id);

      await testRequest(app)
        .post(`/api/me/addresses/${oldHome.id}/move`)
        .set('Authorization', auth(customer))
        .send({ toAddressId: newHome.id });

      const history = await prisma.deviceWorkHistory.findMany({ where: { deviceId: fridge.id, event: 'RELOCATED' } });
      expect(history.map((h) => h.notes)).toEqual(['Moved from 12B, Green Meadows to B-4, Shanti Park']);
    });
  });

  describe('#5 labels for addresses archived before reasons existed', () => {
    // Runs the UPDATE from migration 20261219150000 against seeded rows.
    const backfillSql = () => {
      const sql = fs.readFileSync(
        path.resolve(__dirname, '../../../prisma/migrations/20261219150000_address_gaps/migration.sql'),
        'utf8',
      );
      return sql.slice(sql.indexOf('UPDATE "Address"'));
    };

    it('marks old archived addresses with a ticket ARCHIVED and the rest DELETED', async () => {
      const customer = await createUser();
      const withTicket = await createAddressFor(customer.id);
      const without = await createAddressFor(customer.id);
      const active = await createAddressFor(customer.id);
      await createComplaintFor(customer.id, withTicket.id, { stage: 'COMPLETED' });
      await prisma.address.updateMany({
        where: { id: { in: [withTicket.id, without.id] } },
        data: { isDeleted: true },
      });

      await prisma.$executeRawUnsafe(backfillSql());

      const rows = await prisma.address.findMany({ where: { userId: customer.id } });
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(withTicket.id)).toMatchObject({ archiveReason: 'ARCHIVED' });
      expect(byId.get(withTicket.id)?.archivedAt).toBeInstanceOf(Date);
      expect(byId.get(without.id)).toMatchObject({ archiveReason: 'DELETED' });
      expect(byId.get(active.id)).toMatchObject({ archiveReason: null, archivedAt: null });

      const previous = await testRequest(app)
        .get('/api/me/addresses/previous')
        .set('Authorization', auth(customer));
      expect(previous.body.data.addresses.map((a: { id: string }) => a.id)).toEqual([withTicket.id]);
    });
  });
});
