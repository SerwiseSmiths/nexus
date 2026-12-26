import { Role, WalletType } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAllTestTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createComplaintFor, createLocatedAddressFor, createProviderWithSkills } from '../complaint/fixtures';
import prisma from '@/services/prisma.service';
import { flushBackgroundTasks } from '@/utils/background';

const PHONE = '9876500031';
const tokenFor = (role: Role) => signAccessToken({ id: 'watchtower-admin', phoneNo: '0000000000', role });

describe('Deleting an account (admin)', () => {
  let app: import('express').Express;

  const remove = (kind: 'customers' | 'providers', id: string, role: Role = Role.ADMIN) =>
    testRequest(app).delete(`/api/user/${kind}/${id}`).set('Authorization', `Bearer ${tokenFor(role)}`);

  const createCustomer = () =>
    prisma.user.create({
      data: {
        phoneNo: PHONE, role: Role.CUSTOMER, firstName: 'Asha', lastName: 'Patel', email: 'asha@example.com',
        wallet: { create: { walletType: WalletType.CUSTOMER, balance: 50 } },
      },
    });

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetAllTestTables();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('hides the customer, ends their sessions, keeps history and frees the phone and email', async () => {
    const customer = await createCustomer();
    const address = await createLocatedAddressFor(customer.id, {});
    const past = await createComplaintFor(customer.id, address.id, { stage: 'COMPLETED' });
    await prisma.refreshToken.create({ data: { userId: customer.id, tokenHash: 'hash', expiresAt: new Date(Date.now() + 86_400_000) } });
    await prisma.deviceToken.create({ data: { userId: customer.id, token: 'fcm', platform: 'ANDROID', app: 'SERWISE' } });

    expect((await remove('customers', customer.id)).status).toBe(200);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: customer.id }, include: { wallet: true } });
    expect(user).toMatchObject({ isDeleted: true, isActive: false, email: null });
    expect(user.wallet).not.toBeNull();
    expect(await prisma.complaint.count({ where: { id: past.id, isDeleted: false } })).toBe(1);
    expect(await prisma.refreshToken.count()).toBe(0);
    expect(await prisma.deviceToken.count()).toBe(0);
    expect((await remove('customers', customer.id)).status).toBe(404);

    const again = await testRequest(app)
      .post('/api/user/customers')
      .set('Authorization', `Bearer ${tokenFor(Role.ADMIN)}`)
      .send({ firstName: 'Asha', lastName: 'Patel', phoneNo: PHONE, email: 'asha@example.com' });
    expect(again.status).toBe(201);
    expect(again.body.data.customer.id).not.toBe(customer.id);
  });

  it('refuses a customer with an open ticket, changing nothing', async () => {
    const customer = await createCustomer();
    const address = await createLocatedAddressFor(customer.id, {});
    await createComplaintFor(customer.id, address.id);

    const res = await remove('customers', customer.id);

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('1 open ticket');
    expect(await prisma.user.findUniqueOrThrow({ where: { id: customer.id } })).toMatchObject({ isDeleted: false, phoneNo: PHONE });
  });

  it('takes a provider off duty and gives their unanswered offer to someone else', async () => {
    const provider = await createProviderWithSkills(['fridge']);
    const other = await createProviderWithSkills(['fridge']);
    const customer = await createCustomer();
    const address = await createLocatedAddressFor(customer.id, {});
    const offered = await createComplaintFor(customer.id, address.id, { providerId: provider.id, providerAccepted: false });

    expect((await remove('providers', provider.id)).status).toBe(200);
    await flushBackgroundTasks();

    expect((await prisma.complaint.findUniqueOrThrow({ where: { id: offered.id } })).providerId).toBe(other.id);
    expect((await prisma.providerProfile.findUniqueOrThrow({ where: { userId: provider.id } })).isOnDuty).toBe(false);
    expect(await prisma.providerDutySession.count({ where: { providerId: provider.id, endedAt: null } })).toBe(0);
  });

  it('refuses a provider with an accepted job or an unpaid payout request', async () => {
    const provider = await createProviderWithSkills(['fridge']);
    const customer = await createCustomer();
    const address = await createLocatedAddressFor(customer.id, {});
    await createComplaintFor(customer.id, address.id, { providerId: provider.id, providerAccepted: true });
    const wallet = await prisma.wallet.create({ data: { userId: provider.id, walletType: WalletType.PROVIDER } });
    await prisma.payoutRequest.create({ data: { userId: provider.id, walletId: wallet.id, amount: 100 } });

    const res = await remove('providers', provider.id);

    expect(res.status).toBe(409);
    expect(res.body.message).toContain('1 open ticket and 1 unpaid payout request');
  });

  it('is admin only, and each route only deletes its own kind of account', async () => {
    const customer = await createCustomer();
    expect((await remove('customers', customer.id, Role.CUSTOMER)).status).toBe(403);
    expect((await remove('providers', customer.id)).status).toBe(404);
  });
});
