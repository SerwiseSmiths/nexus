import prisma from '@/services/prisma.service';
import { Role } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetDeviceTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createUser, createAddressFor, createComplaintLink, VALID_METADATA } from './fixtures';

// A device can only be placed at one of its owner's own active addresses.
describe('Device address ownership', () => {
  let app: import('express').Express;

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetDeviceTables();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const body = (addressId: string) => ({ deviceKey: 'fridge', addressId, metadata: VALID_METADATA.fridge });

  describe('POST /api/device', () => {
    it('accepts the customer\'s own address', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);

      const res = await testRequest(app)
        .post('/api/device')
        .set('Authorization', `Bearer ${signAccessToken(customer)}`)
        .send(body(address.id));

      expect(res.status).toBe(201);
      expect(res.body.data.device.addressId).toBe(address.id);
    });

    it('rejects another customer\'s address with 404', async () => {
      const customer = await createUser();
      const other = await createUser();
      const othersAddress = await createAddressFor(other.id);

      const res = await testRequest(app)
        .post('/api/device')
        .set('Authorization', `Bearer ${signAccessToken(customer)}`)
        .send(body(othersAddress.id));

      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Address not found');
      expect(await prisma.device.count()).toBe(0);
    });

    it('rejects an archived address with 404', async () => {
      const customer = await createUser();
      const address = await createAddressFor(customer.id);
      await prisma.address.update({ where: { id: address.id }, data: { isDeleted: true } });

      const res = await testRequest(app)
        .post('/api/device')
        .set('Authorization', `Bearer ${signAccessToken(customer)}`)
        .send(body(address.id));

      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/device/for-customer', () => {
    it('rejects an address that is not the target customer\'s', async () => {
      const customer = await createUser();
      const provider = await createUser(Role.PROVIDER);
      const address = await createAddressFor(customer.id);
      await createComplaintLink(customer.id, provider.id, address.id);
      const providersOwn = await createAddressFor(provider.id);

      const res = await testRequest(app)
        .post('/api/device/for-customer')
        .set('Authorization', `Bearer ${signAccessToken(provider)}`)
        .send({ targetUserId: customer.id, ...body(providersOwn.id) });

      expect(res.status).toBe(404);
      expect(await prisma.device.count()).toBe(0);
    });

    it('accepts the target customer\'s address', async () => {
      const customer = await createUser();
      const provider = await createUser(Role.PROVIDER);
      const address = await createAddressFor(customer.id);
      await createComplaintLink(customer.id, provider.id, address.id);

      const res = await testRequest(app)
        .post('/api/device/for-customer')
        .set('Authorization', `Bearer ${signAccessToken(provider)}`)
        .send({ targetUserId: customer.id, ...body(address.id) });

      expect(res.status).toBe(201);
    });
  });
});
