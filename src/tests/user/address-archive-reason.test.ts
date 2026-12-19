import prisma from '@/services/prisma.service';
import { Role } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAllTestTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createUser, createAddressFor } from '../device/fixtures';

// Address.archiveReason tells a customer's own delete apart from an admin
// archive; restore clears it.
describe('Address archive reason', () => {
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

  it('a customer delete records DELETED', async () => {
    const customer = await createUser();
    const address = await createAddressFor(customer.id);

    const res = await testRequest(app)
      .delete(`/api/me/addresses/${address.id}`)
      .set('Authorization', `Bearer ${signAccessToken(customer)}`);
    expect(res.status).toBe(200);

    const row = await prisma.address.findUniqueOrThrow({ where: { id: address.id } });
    expect(row).toMatchObject({ isDeleted: true, archiveReason: 'DELETED' });
    expect(row.archivedAt).toBeInstanceOf(Date);
  });

  it('an admin archive records ARCHIVED, and restore clears it', async () => {
    const customer = await createUser();
    const admin = await createUser(Role.ADMIN);
    const address = await createAddressFor(customer.id);
    const token = signAccessToken(admin);

    const archived = await testRequest(app)
      .patch(`/api/user/customers/${customer.id}/addresses/${address.id}/archive`)
      .set('Authorization', `Bearer ${token}`);
    expect(archived.status).toBe(200);
    expect(await prisma.address.findUniqueOrThrow({ where: { id: address.id } })).toMatchObject({
      isDeleted: true,
      archiveReason: 'ARCHIVED',
    });

    const restored = await testRequest(app)
      .patch(`/api/user/customers/${customer.id}/addresses/${address.id}/restore`)
      .set('Authorization', `Bearer ${token}`);
    expect(restored.status).toBe(200);
    expect(await prisma.address.findUniqueOrThrow({ where: { id: address.id } })).toMatchObject({
      isDeleted: false,
      archivedAt: null,
      archiveReason: null,
    });
  });
});
