import { BillingCycle, Role, WalletType } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetAllTestTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createComplaintFor, createLocatedAddressFor } from '../complaint/fixtures';
import prisma from '@/services/prisma.service';

const PHONE = '9876500021';
const tokenFor = (role: Role) => signAccessToken({ id: 'test-user', phoneNo: '0000000000', role });

describe('Converting a customer into a provider', () => {
  let app: import('express').Express;

  const lookup = (phoneNo: string, role: Role = Role.ADMIN) =>
    testRequest(app).get(`/api/user/phone-lookup?phoneNo=${phoneNo}`).set('Authorization', `Bearer ${tokenFor(role)}`);

  const convert = (convertCustomerId: string, overrides: object = {}) =>
    testRequest(app)
      .post('/api/user/providers')
      .set('Authorization', `Bearer ${tokenFor(Role.ADMIN)}`)
      .send({ firstName: 'Asha', lastName: 'Patel', phoneNo: PHONE, deviceTypes: ['FRIDGE'], convertCustomerId, ...overrides });

  const createCustomer = () =>
    prisma.user.create({
      data: {
        phoneNo: PHONE, role: Role.CUSTOMER, firstName: 'Asha', email: 'asha@example.com',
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

  it('looks up a free number, a customer, and rejects bad input and non-admins', async () => {
    expect((await lookup(PHONE)).body.data.account).toBeNull();

    const customer = await createCustomer();
    const res = await lookup(PHONE);
    expect(res.body.data.account).toMatchObject({
      id: customer.id, role: 'CUSTOMER', firstName: 'Asha', walletBalance: 50, conversionBlockers: [],
    });

    expect((await lookup('123')).status).toBe(400);
    expect((await lookup(PHONE, Role.PROVIDER)).status).toBe(403);
  });

  it('keeps the same account, history and email, and switches role and wallet type', async () => {
    const customer = await createCustomer();
    const address = await createLocatedAddressFor(customer.id, {});
    const past = await createComplaintFor(customer.id, address.id, { stage: 'COMPLETED' });

    const res = await convert(customer.id);

    expect(res.status).toBe(201);
    expect(res.body.data.provider).toMatchObject({ id: customer.id, email: 'asha@example.com', stats: { walletBalance: 50 } });
    expect(res.body.data.provider.skillGroups).toHaveLength(1);

    const user = await prisma.user.findUniqueOrThrow({ where: { id: customer.id }, include: { wallet: true } });
    expect(user.role).toBe(Role.PROVIDER);
    expect(user.wallet?.walletType).toBe(WalletType.PROVIDER);
    expect((await prisma.complaint.findUniqueOrThrow({ where: { id: past.id } })).userId).toBe(customer.id);
    expect(await prisma.user.count()).toBe(1);

    // A repeated submit can't convert again
    expect((await convert(customer.id)).status).toBe(409);
  });

  it('refuses while the customer has an open booking or an active plan, changing nothing', async () => {
    const customer = await createCustomer();
    const address = await createLocatedAddressFor(customer.id, {});
    await createComplaintFor(customer.id, address.id);
    await prisma.subscription.create({
      data: {
        userId: customer.id, deviceTypeKey: 'fridge', planKey: 'LITE', planName: 'Lite',
        billingCycle: Object.values(BillingCycle)[0], planPrice: 100, totalAmount: 100, maxServices: 2,
        startDate: new Date(), endDate: new Date(Date.now() + 86_400_000),
      },
    });

    expect((await lookup(PHONE)).body.data.account.conversionBlockers).toEqual(['1 open booking', '1 active plan']);

    const res = await convert(customer.id);
    expect(res.status).toBe(409);
    expect(res.body.message).toContain('1 open booking and 1 active plan');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: customer.id } })).role).toBe(Role.CUSTOMER);
  });

  it('refuses when the number does not belong to that customer', async () => {
    const customer = await createCustomer();

    const res = await convert(customer.id, { phoneNo: '9876500022' });

    expect(res.status).toBe(409);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: customer.id } })).role).toBe(Role.CUSTOMER);
  });
});
