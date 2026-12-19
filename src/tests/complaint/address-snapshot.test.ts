import prisma from '@/services/prisma.service';
import { Role } from '@prisma/client';
import { testRequest } from '../apiClient';
import { getTestApp } from '../testApp';
import { resetComplaintTables } from '../dbHelpers';
import { signAccessToken } from '../authHelpers';
import { createUser, createAddressFor, createComplaintFor } from './fixtures';

// A closed complaint keeps the address as it was when it closed
// (Complaint.addressSnapshot, written by the complaint_freeze_address trigger
// and shown by the query extension in prisma.service.ts). The test database is
// built with `prisma db push`, which skips triggers, so the trigger must have
// been installed there from the migration — see docs/complaint.md.
describe('Complaint address snapshot', () => {
  let app: import('express').Express;

  beforeAll(async () => {
    app = await getTestApp();
  });

  beforeEach(async () => {
    await resetComplaintTables();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function cancelAsAdmin(complaintId: string) {
    const admin = await createUser(Role.ADMIN);
    const res = await testRequest(app)
      .patch(`/api/complaint/${complaintId}/stage`)
      .set('Authorization', `Bearer ${signAccessToken(admin)}`)
      .send({ stage: 'REJECTED', rejectionReason: 'test' });
    expect(res.status).toBe(200);
  }

  async function editAddress(customer: { id: string; phoneNo: string; role: Role }, addressId: string) {
    const res = await testRequest(app)
      .put(`/api/me/addresses/${addressId}`)
      .set('Authorization', `Bearer ${signAccessToken(customer)}`)
      .send({ houseNo: '99Z', city: 'Ahmedabad' });
    expect(res.status).toBe(200);
  }

  it('an open complaint follows edits to its address', async () => {
    const customer = await createUser(Role.CUSTOMER);
    const address = await createAddressFor(customer.id);
    const complaint = await createComplaintFor(customer.id, address.id);

    await editAddress(customer, address.id);

    const res = await testRequest(app)
      .get(`/api/complaint/${complaint.id}`)
      .set('Authorization', `Bearer ${signAccessToken(customer)}`);
    expect(res.status).toBe(200);
    expect(res.body.data.complaint.address).toMatchObject({ houseNo: '99Z', city: 'Ahmedabad' });

    const row = await prisma.complaint.findUniqueOrThrow({ where: { id: complaint.id } });
    expect(row.addressSnapshot).toBeNull();
  });

  it('a closed complaint keeps the address it closed with', async () => {
    const customer = await createUser(Role.CUSTOMER);
    const address = await createAddressFor(customer.id);
    const complaint = await createComplaintFor(customer.id, address.id);

    await cancelAsAdmin(complaint.id);
    await editAddress(customer, address.id);

    const res = await testRequest(app)
      .get(`/api/complaint/${complaint.id}`)
      .set('Authorization', `Bearer ${signAccessToken(customer)}`);
    expect(res.status).toBe(200);
    // Same shape as before: live row's id/timestamps, frozen field values.
    expect(res.body.data.complaint.address).toMatchObject({
      id:          address.id,
      houseNo:     '12B',
      societyName: 'Green Meadows',
      city:        null,
    });

    // The live address itself did change.
    const live = await prisma.address.findUniqueOrThrow({ where: { id: address.id } });
    expect(live.houseNo).toBe('99Z');
  });

  it('the snapshot is written once and never replaced', async () => {
    const customer = await createUser(Role.CUSTOMER);
    const address = await createAddressFor(customer.id);
    const complaint = await createComplaintFor(customer.id, address.id);

    await cancelAsAdmin(complaint.id);
    await editAddress(customer, address.id);
    // Any later stage write (none is allowed through the API today) must not
    // re-freeze the edited address.
    await prisma.complaint.update({ where: { id: complaint.id }, data: { stage: 'REJECTED' } });

    const row = await prisma.complaint.findUniqueOrThrow({ where: { id: complaint.id } });
    expect(row.addressSnapshot).toMatchObject({ houseNo: '12B' });
  });

  it('applies to list results too', async () => {
    const customer = await createUser(Role.CUSTOMER);
    const address = await createAddressFor(customer.id);
    const closed = await createComplaintFor(customer.id, address.id);
    const open = await createComplaintFor(customer.id, address.id);

    await cancelAsAdmin(closed.id);
    await editAddress(customer, address.id);

    const res = await testRequest(app)
      .get('/api/complaint/my')
      .set('Authorization', `Bearer ${signAccessToken(customer)}`);
    expect(res.status).toBe(200);
    const list = res.body.data.complaints as { id: string; address: { houseNo: string } }[];
    const byId = new Map(list.map((c) => [c.id, c]));
    expect(byId.get(closed.id)?.address.houseNo).toBe('12B');
    expect(byId.get(open.id)?.address.houseNo).toBe('99Z');
  });
});
