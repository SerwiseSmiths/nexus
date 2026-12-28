import { Prisma, Role } from '@prisma/client';
import { UploadService } from '@/services/upload.service';
import { ProviderLocationService } from '@/services/provider-location.service';
import { runInBackground } from '@/utils/background';

// Removes everything that identifies a person when their account is deleted.
// What stays (jobs, quotes, wallet ledger, payouts, payments) only points at
// the emptied User row. The public deletion pages on the website
// (/delete-account, /radix/delete-account) promise exactly this — change them
// together. A new column holding personal data must be added here.
export class AccountErasureService {
  // Part of the deletion transaction, so an account is never half erased.
  static async eraseInTransaction(
    tx: Prisma.TransactionClient,
    { userId, phoneNo, role }: { userId: string; phoneNo: string; role: Role },
  ): Promise<void> {
    await tx.user.update({
      where: { id: userId },
      data:  {
        // Unique and required, so it can't be empty. Must not contain the number.
        phoneNo:   `deleted_${userId}`,
        email:     null,
        firstName: 'Deleted',
        lastName:  role === Role.PROVIDER ? 'provider' : 'customer',
        avatar:    null,
      },
    });

    await tx.refreshToken.deleteMany({ where: { userId } });
    await tx.deviceToken.deleteMany({ where: { userId } });
    await tx.otp.deleteMany({ where: { phoneNo } });
    await tx.providerSignupRequest.deleteMany({ where: { OR: [{ phoneNo }, { providerId: userId }] } });

    // Provider details. No rows match for a customer.
    await tx.providerBankAccount.deleteMany({ where: { providerProfile: { userId } } });
    await tx.providerProfile.updateMany({
      where: { userId },
      data:  { currentAddressId: null, aadharAddressId: null, adminNotes: null },
    });
    await tx.payoutRequest.updateMany({ where: { userId }, data: { bankAccountRef: Prisma.DbNull } });

    // Addresses: jobs and devices need the row, so it is emptied, not deleted.
    await tx.addressTransfer.deleteMany({ where: { userId } });
    await tx.address.updateMany({
      where: { userId },
      data:  {
        title: null, houseNo: '', societyName: 'Deleted', addressLineOne: null, addressLineTwo: null, area: null,
        pinCode: null, city: null, state: null, latitude: null, longitude: null, directionNote: null,
        isDeleted: true,
      },
    });
    // Closed jobs keep their own copy of the address; without it they show the
    // emptied row above.
    await tx.complaint.updateMany({
      where: { userId },
      data:  { addressSnapshot: Prisma.DbNull, notes: null },
    });

    // Their own notifications go; job offers sent to providers carried this
    // customer's address in the metadata, so only that is cleared.
    await tx.notificationEvent.deleteMany({ where: { OR: [{ userId }, { notification: { userId } }] } });
    await tx.notification.deleteMany({ where: { userId } });
    await tx.notification.updateMany({ where: { complaint: { userId } }, data: { metadata: Prisma.DbNull } });

    // Payments keep amounts and references, not the phone or typed notes.
    await tx.paymentSession.updateMany({ where: { userId }, data: { phone: 'deleted' } });
    await tx.$executeRaw`UPDATE "PaymentSession" SET "meta" = "meta" - 'notes' WHERE "userId" = ${userId} AND jsonb_typeof("meta") = 'object'`;
    await tx.$executeRaw`UPDATE "PaymentOrder" SET "meta" = "meta" - 'notes' WHERE "userId" = ${userId} AND jsonb_typeof("meta") = 'object'`;
  }

  // Outside Postgres, so only after the deletion has committed. Failures are
  // logged; locations also expire by themselves after 30 days.
  static eraseExternal(userId: string, role: Role): void {
    runInBackground('AccountErasure photo', () => UploadService.deleteUserPhotos(userId));
    if (role === Role.PROVIDER) {
      runInBackground('ProviderLocation', () => ProviderLocationService.deleteForProvider(userId));
    }
  }
}
