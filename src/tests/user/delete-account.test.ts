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

  it('erases the customer, ends their sessions, keeps history and frees the phone and email', async () => {
    const customer = await createCustomer();
    const address = await createLocatedAddressFor(customer.id, {});
    const past = await createComplaintFor(customer.id, address.id, { stage: 'COMPLETED' });
    await prisma.refreshToken.create({ data: { userId: customer.id, tokenHash: 'hash', expiresAt: new Date(Date.now() + 86_400_000) } });
    await prisma.deviceToken.create({ data: { userId: customer.id, token: 'fcm', platform: 'ANDROID', app: 'SERWISE' } });

    expect((await remove('customers', customer.id)).status).toBe(200);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: customer.id }, include: { wallet: true } });
    expect(user).toMatchObject({
      isDeleted: true, isActive: false, email: null, avatar: null, firstName: 'Deleted', lastName: 'customer', phoneNo: `deleted_${customer.id}`,
    });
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

  // Looks through every column of every table, so personal data stored
  // somewhere new fails here until AccountErasureService removes it.
  const tablesContaining = async (texts: string[]): Promise<string[]> => {
    const tables = await prisma.$queryRaw<{ name: string }[]>`
      SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
    const found: string[] = [];
    for (const { name } of tables) {
      for (const text of texts) {
        const [{ n }] = await prisma.$queryRawUnsafe<{ n: number }[]>(
          `SELECT count(*)::int AS n FROM "${name}" t WHERE t::text ILIKE $1`, `%${text}%`,
        );
        if (n > 0) found.push(`${name}: ${text}`);
      }
    }
    return found;
  };

  it('leaves no personal data of a customer in any table, and keeps the job and payment', async () => {
    const provider = await createProviderWithSkills(['fridge']);
    const customer = await prisma.user.create({
      data: {
        phoneNo: PHONE, role: Role.CUSTOMER, firstName: 'Zzfirst', lastName: 'Zzlast', email: 'zz@example.com', avatar: 'https://img/zzavatar.jpg',
        wallet: { create: { walletType: WalletType.CUSTOMER, balance: 50 } },
      },
    });
    const address = await createLocatedAddressFor(customer.id, {});
    const old = await createLocatedAddressFor(customer.id, {});
    await prisma.address.updateMany({
      where: { userId: customer.id },
      data:  { title: 'zztitle', houseNo: 'zzhouse', societyName: 'zzsociety', addressLineOne: 'zzline', area: 'zzarea', directionNote: 'zzdirection' },
    });
    await prisma.addressTransfer.create({
      data: { userId: customer.id, fromAddressId: old.id, toAddressId: address.id, deviceIds: [], actorId: customer.id, actorRole: Role.CUSTOMER, note: 'zzmoved' },
    });
    const job = await createComplaintFor(customer.id, address.id, { stage: 'COMPLETED', providerId: provider.id });
    await prisma.complaint.update({ where: { id: job.id }, data: { notes: 'zznotes', addressSnapshot: { houseNo: 'zzhouse', societyName: 'zzsociety' } } });
    await prisma.notification.create({ data: { userId: customer.id, title: 'Hi Zzfirst', body: 'b' } });
    await prisma.notification.create({
      data: { userId: provider.id, complaintId: job.id, title: 'New job', body: 'b', metadata: { address: 'zzhouse, zzsociety' } },
    });
    await prisma.otp.create({ data: { phoneNo: PHONE, otp: '123456', expiresAt: new Date() } });
    await prisma.paymentSession.create({
      data: { userId: customer.id, phone: PHONE, purpose: 'complaint_payment', expectedAmountPaise: 100, meta: { addressId: address.id, notes: 'zzpaynote' }, expiresAt: new Date() },
    });
    const order = await prisma.paymentOrder.create({
      data: { userId: customer.id, razorpayOrderId: 'order_1', amount: 100, purpose: 'complaint_payment', meta: { addressId: address.id, notes: 'zzpaynote' } },
    });
    const markers = [PHONE, 'zz'];
    expect((await tablesContaining(markers)).length).toBeGreaterThan(8);

    expect((await remove('customers', customer.id)).status).toBe(200);
    await flushBackgroundTasks();

    expect(await tablesContaining(markers)).toEqual([]);
    expect(await prisma.complaint.count({ where: { id: job.id, isDeleted: false, stage: 'COMPLETED' } })).toBe(1);
    expect(await prisma.paymentOrder.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ amount: 100, meta: { addressId: address.id } });
    // Someone else's data is untouched.
    expect(await prisma.user.findUniqueOrThrow({ where: { id: provider.id } })).toMatchObject({ isDeleted: false, phoneNo: provider.phoneNo });

    const shown = await testRequest(app).get(`/api/complaint/${job.id}`).set('Authorization', `Bearer ${tokenFor(Role.ADMIN)}`);
    expect(shown.status).toBe(200);
    expect(JSON.stringify(shown.body)).not.toMatch(/zz/i);
  });

  it('leaves no personal data of a provider in any table, and keeps the payout', async () => {
    const provider = await createProviderWithSkills(['fridge']);
    await prisma.user.update({
      where: { id: provider.id },
      data:  { phoneNo: PHONE, firstName: 'Zzfirst', lastName: 'Zzlast', email: 'zz@example.com', avatar: 'https://img/zzavatar.jpg' },
    });
    const home = await createLocatedAddressFor(provider.id, {});
    await prisma.address.update({ where: { id: home.id }, data: { houseNo: 'zzhouse', societyName: 'zzsociety' } });
    await prisma.providerProfile.update({
      where: { userId: provider.id },
      data:  {
        adminNotes: 'zzadmin', currentAddressId: home.id,
        bankAccount: { create: { bankName: 'zzbank', accountNumber: 'zz123', ifscCode: 'zzifsc', accountHolderName: 'Zzfirst Zzlast' } },
      },
    });
    await prisma.providerSignupRequest.create({ data: { firstName: 'Zzfirst', lastName: 'Zzlast', phoneNo: PHONE, city: 'zzcity' } });
    const wallet = await prisma.wallet.create({ data: { userId: provider.id, walletType: WalletType.PROVIDER } });
    const payout = await prisma.payoutRequest.create({
      data: { userId: provider.id, walletId: wallet.id, amount: 100, status: 'PAID', bankAccountRef: { accountNumber: 'zz123' } },
    });

    expect((await remove('providers', provider.id)).status).toBe(200);
    await flushBackgroundTasks();

    expect(await tablesContaining([PHONE, 'zz'])).toEqual([]);
    expect(await prisma.payoutRequest.count({ where: { id: payout.id } })).toBe(1);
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
