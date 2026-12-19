import { AddressArchiveReason, ComplaintStage, PaymentOrderStatus, Prisma, WorkHistoryEvent } from "@prisma/client";
import prisma from "./prisma.service";
import { ApiError } from "@/utils/apiResponse";
import { withSerializableRetry } from "@/utils/serializableRetry";
import type { MoveAddressInput } from "@/types/address.types";

export interface CreateAddressInput {
  title?: string;
  houseNo: string;
  societyName: string;
  addressLineOne?: string;
  addressLineTwo?: string;
  area?: string;
  pinCode?: string;
  city?: string;
  state?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
  directionNote?: string;
}

export interface UpdateAddressInput extends Partial<CreateAddressInput> {}

// A complaint still being worked on. A job at an address being archived, or on
// a device being moved, must finish (or be cancelled) first — otherwise the
// provider would be sent to a home the customer has left.
const OPEN_COMPLAINT: Prisma.ComplaintWhereInput = {
  isDeleted: false,
  stage: { notIn: [ComplaintStage.COMPLETED, ComplaintStage.REJECTED] },
};

// A booking paid for online creates its ticket only when the payment webhook
// arrives. While a booking for an address was started this recently and isn't
// settled, the address can't be archived — the ticket would otherwise land on
// a home the customer has left. Older unsettled orders are abandoned
// checkouts; a late payment for one still gets its ticket (see
// ComplaintService.createComplaint's allowArchivedAddress).
const BOOKING_PAYMENT_HOLD_MINUTES = 30;

// Reasons a customer sees among their previous addresses. DELETED (their own
// delete) stays hidden from them.
const PREVIOUS_REASONS = [AddressArchiveReason.MOVED, AddressArchiveReason.ARCHIVED];

type Db = Prisma.TransactionClient | typeof prisma;

const addressLine = (a: { houseNo: string; societyName: string }) =>
  [a.houseNo, a.societyName].map((s) => s.trim()).filter(Boolean).join(", ");

export class AddressService {
  /** Row-locks an address until the transaction ends. Booking, archive and move
   *  all take this lock before checking the address, so a booking can't land
   *  on an address being archived at the same instant (and an archive can't
   *  miss a booking that is being created). */
  static async lockAddress(tx: Prisma.TransactionClient, addressId: string): Promise<void> {
    await tx.$queryRaw`SELECT "id" FROM "Address" WHERE "id" = ${addressId} FOR UPDATE`;
  }

  static async create(userId: string, data: CreateAddressInput) {
    return prisma.address.create({
      data: { userId, ...data },
    });
  }

  static async getAllByUser(userId: string) {
    return prisma.address.findMany({
      where: { userId, isDeleted: false },
      orderBy: { createdAt: "desc" },
    });
  }

  /** The customer's old homes: archived as MOVED or ARCHIVED, newest first. */
  static async getPreviousByUser(userId: string) {
    return prisma.address.findMany({
      where: { userId, isDeleted: true, archiveReason: { in: PREVIOUS_REASONS } },
      orderBy: { archivedAt: "desc" },
    });
  }

  static async getById(id: string, userId: string) {
    return prisma.address.findFirst({
      where: { id, userId, isDeleted: false },
    });
  }

  static async update(id: string, userId: string, data: UpdateAddressInput) {
    const address = await prisma.address.findFirst({
      where: { id, userId, isDeleted: false },
    });

    if (!address) return null;

    return prisma.address.update({
      where: { id },
      data,
    });
  }

  /** Soft-deletes (archives) the address. `reason` records why: a customer's own
   *  delete is DELETED (hidden from their previous addresses), an archive by the
   *  customer or an admin is ARCHIVED. Refused while a job is open there.
   *  Devices stay linked to it; moving them is moveHouse. */
  static async delete(
    id: string,
    userId: string,
    reason: AddressArchiveReason = AddressArchiveReason.DELETED,
  ) {
    return prisma.$transaction(async (tx) => {
      await AddressService.lockAddress(tx, id);
      const address = await tx.address.findFirst({
        where: { id, userId, isDeleted: false },
      });
      if (!address) return null;

      await AddressService.assertCanArchive(tx, id);

      return tx.address.update({
        where: { id },
        data: { isDeleted: true, archivedAt: new Date(), archiveReason: reason },
      });
    });
  }

  /** Makes an archived address active again. Devices are not moved back.
   *  A customer can only restore their previous addresses (MOVED/ARCHIVED);
   *  an admin can restore any. */
  static async restore(id: string, userId: string, options: { asAdmin?: boolean } = {}) {
    const address = await prisma.address.findFirst({
      where: {
        id,
        userId,
        isDeleted: true,
        ...(!options.asAdmin && { archiveReason: { in: PREVIOUS_REASONS } }),
      },
    });

    if (!address) return null;

    return prisma.address.update({
      where: { id },
      data: { isDeleted: false, archivedAt: null, archiveReason: null },
    });
  }

  /** Includes archived rows — admin needs to see and toggle them back, unlike the customer's own list. */
  static async getAllByUserIncludingArchived(userId: string) {
    return prisma.address.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Move house: the customer's devices go from one of their addresses to
   * another, and the old address is archived as MOVED (unless archiveOld is
   * false, e.g. a second home). Complaints are never moved — finished jobs
   * keep the address they were done at.
   *
   * One serializable transaction: either every device moves, the old address
   * is archived and the AddressTransfer row is written, or nothing changes.
   */
  static async moveHouse(input: MoveAddressInput) {
    const { userId, fromAddressId, toAddressId, archiveOld, note, actorId, actorRole } = input;
    if (fromAddressId === toAddressId) {
      throw new ApiError(400, "Choose a different address to move to");
    }

    return withSerializableRetry(() => prisma.$transaction(async (tx) => {
      // Same lock order as booking/archive; both rows, in a fixed order so two
      // moves between the same pair of addresses can't deadlock.
      for (const id of [fromAddressId, toAddressId].sort()) await AddressService.lockAddress(tx, id);

      // The old address may already be archived (devices left behind by an
      // earlier archive can still be moved out of it).
      const from = await tx.address.findFirst({ where: { id: fromAddressId, userId } });
      if (!from) throw new ApiError(404, "Address not found");

      const to = await tx.address.findFirst({ where: { id: toAddressId, userId, isDeleted: false } });
      if (!to) throw new ApiError(404, "New address not found");

      const atFrom = await tx.device.findMany({
        where: { userId, addressId: fromAddressId, isDeleted: false },
        select: { id: true },
      });
      const atFromIds = new Set(atFrom.map((d) => d.id));

      let deviceIds: string[];
      let unassignedIds = new Set<string>();
      if (input.deviceIds) {
        deviceIds = [...new Set(input.deviceIds)];
        // Devices saved without an address can be placed at the new home in
        // the same move.
        const unassigned = await tx.device.findMany({
          where: { userId, addressId: null, isDeleted: false, id: { in: deviceIds } },
          select: { id: true },
        });
        unassignedIds = new Set(unassigned.map((d) => d.id));
        const notHere = deviceIds.filter((id) => !atFromIds.has(id) && !unassignedIds.has(id));
        if (notHere.length > 0) {
          throw new ApiError(400, "Some devices are not at this address", { deviceIds: notHere });
        }
      } else {
        deviceIds = [...atFromIds];
      }

      const archive = archiveOld && !from.isDeleted;
      if (deviceIds.length === 0 && !archive) {
        throw new ApiError(400, "Nothing to move: no devices selected and the address is not being archived");
      }

      if (deviceIds.length > 0) {
        const busy = await tx.complaintDevice.findMany({
          where: { deviceId: { in: deviceIds }, complaint: OPEN_COMPLAINT },
          select: { deviceId: true },
          distinct: ["deviceId"],
        });
        if (busy.length > 0) {
          throw new ApiError(409, "Some devices have a service request in progress. Finish or cancel it before moving them.", {
            deviceIds: busy.map((b) => b.deviceId),
          });
        }
      }

      if (archive) await AddressService.assertCanArchive(tx, fromAddressId);

      if (deviceIds.length > 0) {
        // Guarded on the address we read, so a device moved or deleted
        // meanwhile fails the whole move instead of being silently skipped.
        const moved = await tx.device.updateMany({
          where: {
            id: { in: deviceIds },
            userId,
            isDeleted: false,
            OR: [{ addressId: fromAddressId }, { id: { in: [...unassignedIds] }, addressId: null }],
          },
          data: { addressId: toAddressId },
        });
        if (moved.count !== deviceIds.length) {
          throw new ApiError(409, "Your devices changed in the meantime. Refresh and try again.");
        }

        // Each device's own service history records the move.
        const now = new Date();
        await tx.deviceWorkHistory.createMany({
          data: deviceIds.map((deviceId) => ({
            deviceId,
            event: WorkHistoryEvent.RELOCATED,
            eventDate: now,
            notes: unassignedIds.has(deviceId)
              ? `Placed at ${addressLine(to)}`
              : `Moved from ${addressLine(from)} to ${addressLine(to)}`,
          })),
        });
      }

      if (archive) {
        const archived = await tx.address.updateMany({
          where: { id: fromAddressId, isDeleted: false },
          data: { isDeleted: true, archivedAt: new Date(), archiveReason: AddressArchiveReason.MOVED },
        });
        if (archived.count === 0) {
          throw new ApiError(409, "This address changed in the meantime. Refresh and try again.");
        }
      }

      const transfer = await tx.addressTransfer.create({
        data: {
          userId,
          fromAddressId,
          toAddressId,
          deviceIds,
          actorId,
          actorRole,
          note: note || null,
        },
      });

      const [fromAddress, toAddress] = await Promise.all([
        tx.address.findUniqueOrThrow({ where: { id: fromAddressId } }),
        tx.address.findUniqueOrThrow({ where: { id: toAddressId } }),
      ]);
      return { transfer, fromAddress, toAddress };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }), "AddressService.moveHouse");
  }

  /** A customer's moves, newest first, with both addresses. */
  static async getTransfersByUser(userId: string) {
    return prisma.addressTransfer.findMany({
      where: { userId },
      include: { fromAddress: true, toAddress: true },
      orderBy: { createdAt: "desc" },
    });
  }

  // An address can't be archived while a job is open there, while a booking
  // for it is being paid for, or while it is a provider's current/Aadhaar
  // address (those are their KYC details, edited from the provider profile
  // instead).
  private static async assertCanArchive(db: Db, addressId: string) {
    const [openJobs, pendingBookings, providerSlot] = await Promise.all([
      db.complaint.count({ where: { addressId, ...OPEN_COMPLAINT } }),
      db.paymentOrder.count({
        where: {
          purpose: "complaint_payment",
          status: { in: [PaymentOrderStatus.PENDING, PaymentOrderStatus.PROCESSING] },
          isDeleted: false,
          createdAt: { gte: new Date(Date.now() - BOOKING_PAYMENT_HOLD_MINUTES * 60 * 1000) },
          meta: { path: ["addressId"], equals: addressId },
        },
      }),
      db.providerProfile.findFirst({
        where: { OR: [{ currentAddressId: addressId }, { aadharAddressId: addressId }] },
        select: { id: true },
      }),
    ]);
    if (openJobs > 0) {
      throw new ApiError(409, "This address has a service request in progress. Finish or cancel it before removing the address.");
    }
    if (pendingBookings > 0) {
      throw new ApiError(409, "A booking for this address is being paid for. Try again in a few minutes.");
    }
    if (providerSlot) {
      throw new ApiError(400, "This is a provider's profile address. Change it from the provider profile instead.");
    }
  }
}
