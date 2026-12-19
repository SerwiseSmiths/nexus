import { ComplaintStage, WorkHistoryEvent, Prisma, Role } from '@prisma/client';
import prisma from '@/services/prisma.service';
import { RealtimeService } from '@/services/realtime.service';
import { AddressService } from '@/services/address.service';
import { ApiError } from '@/utils/apiResponse';
import { logger } from '@/utils/logger';
import { describeZodError } from '@/utils/zodError';
import {
  DEVICE_META_VALIDATORS,
  DEVICE_KEY_TO_TYPE,
  type DeviceKey,
  type AddDeviceInput,
  type UpdateDeviceInput,
  type AddWorkHistoryInput,
  type AddDeviceForCustomerInput,
  type ListCustomerDevicesInput,
} from '@/types/device.types';

const VALID_EVENTS = new Set(Object.values(WorkHistoryEvent));

// Purchase date is stored as either a full ISO date ("YYYY-MM-DD") or a
// month-precision value ("YYYY-MM") from radix's month/year picker.
function parsePurchaseDate(value: string): Date {
  const trimmed = value.trim();
  const normalized = /^\d{4}-\d{2}$/.test(trimmed) ? `${trimmed}-01` : trimmed;
  const parsed = new Date(normalized);
  return isNaN(parsed.getTime()) ? new Date() : parsed;
}

export class DeviceService {
  // A PROVIDER may only touch a customer's devices if they've actually been
  // assigned to serve that customer (i.e. there's a complaint linking them) —
  // otherwise any authenticated provider could read or add devices for any
  // customer just by knowing/guessing a userId. ADMIN bypasses this by design.
  private static async assertProviderCanAccessCustomer(
    requesterId: string,
    requesterRole: Role,
    targetUserId: string,
  ) {
    if (requesterRole === Role.ADMIN) return;

    const relationship = await prisma.complaint.findFirst({
      where: { providerId: requesterId, userId: targetUserId, isDeleted: false },
      select: { id: true },
    });

    if (!relationship) {
      throw new ApiError(403, 'You are not assigned to this customer');
    }
  }

  // A device may only be placed at one of its owner's own active addresses —
  // otherwise any addressId (another customer's, or an archived one) was
  // stored as-is and the device showed up at someone else's home.
  private static async assertAddressBelongsTo(addressId: string | undefined, userId: string) {
    if (!addressId) return;
    const address = await prisma.address.findFirst({
      where:  { id: addressId, userId, isDeleted: false },
      select: { id: true },
    });
    if (!address) throw new ApiError(404, 'Address not found');
  }

  static async addDevice({ userId, addressId, deviceKey, imageUrl, metadata }: AddDeviceInput) {
    const validator = DEVICE_META_VALIDATORS[deviceKey];
    if (!validator) throw new ApiError(400, `Unknown device key: ${deviceKey}`);

    const result = validator.safeParse(metadata);
    if (!result.success) throw new ApiError(400, describeZodError(result.error), result.error.issues);

    await DeviceService.assertAddressBelongsTo(addressId, userId);

    const device = await prisma.device.create({
      data: {
        userId,
        addressId: addressId ?? null,
        deviceKey,
        type: DEVICE_KEY_TO_TYPE[deviceKey],
        imageUrl: imageUrl ?? null,
        metadata: result.data,
      },
      include: { address: { select: { id: true, title: true, houseNo: true, societyName: true, city: true, state: true } } },
    });

    await DeviceService.recordDeviceAddedHistory(device.id, result.data.purchaseDate);

    return device;
  }

  static async getDevices(userId: string, deviceKey?: string) {
    return prisma.device.findMany({
      where: {
        userId,
        isDeleted: false,
        ...(deviceKey && { deviceKey }),
      },
      include: {
        address: {
          select: { id: true, title: true, houseNo: true, societyName: true, city: true, state: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  static async getDevice(deviceId: string, userId: string) {
    const device = await prisma.device.findFirst({
      where: { id: deviceId, userId, isDeleted: false },
      include: {
        address: {
          select: { id: true, title: true, houseNo: true, societyName: true, city: true, state: true },
        },
        workHistory: {
          where: { isDeleted: false },
          orderBy: { eventDate: 'desc' },
        },
      },
    });
    if (!device) throw new ApiError(404, 'Device not found');
    return device;
  }

  static async updateDevice({ deviceId, userId, imageUrl, metadata, addressId }: UpdateDeviceInput) {
    const device = await prisma.device.findFirst({
      where: { id: deviceId, userId, isDeleted: false },
    });
    if (!device) throw new ApiError(404, 'Device not found');

    let validatedMeta: Record<string, unknown> | undefined;
    if (metadata !== undefined) {
      const validator = DEVICE_META_VALIDATORS[device.deviceKey as DeviceKey];
      if (!validator) throw new ApiError(400, `Unknown device key: ${device.deviceKey}`);

      const result = validator.safeParse(metadata);
      if (!result.success) throw new ApiError(400, describeZodError(result.error), result.error.issues);
      validatedMeta = result.data as Record<string, unknown>;
    }

    if (addressId !== undefined && addressId !== device.addressId) {
      await DeviceService.setAddress(deviceId, userId, addressId);
    }

    return prisma.device.update({
      where: { id: deviceId },
      data: {
        ...(imageUrl !== undefined && { imageUrl }),
        ...(validatedMeta !== undefined && { metadata: validatedMeta as Prisma.InputJsonValue }),
      },
    });
  }

  /**
   * Places one device at another of its owner's active addresses — e.g. a
   * device saved without an address, or a single appliance moved between two
   * homes. Refused (409) while a job is open on the device. Moving from an
   * address writes a RELOCATED history entry. Several devices at once, with
   * the old address archived, is AddressService.moveHouse.
   */
  static async setAddress(deviceId: string, ownerId: string, addressId: string) {
    if (!addressId) throw new ApiError(400, 'addressId is required');

    return prisma.$transaction(async (tx) => {
      await AddressService.lockAddress(tx, addressId);

      const device = await tx.device.findFirst({
        where:   { id: deviceId, userId: ownerId, isDeleted: false },
        include: { address: { select: { houseNo: true, societyName: true } } },
      });
      if (!device) throw new ApiError(404, 'Device not found');

      const to = await tx.address.findFirst({ where: { id: addressId, userId: ownerId, isDeleted: false } });
      if (!to) throw new ApiError(404, 'Address not found');
      if (device.addressId === addressId) return device;

      const openJob = await tx.complaintDevice.findFirst({
        where: {
          deviceId,
          complaint: { isDeleted: false, stage: { notIn: [ComplaintStage.COMPLETED, ComplaintStage.REJECTED] } },
        },
        select: { complaintId: true },
      });
      if (openJob) {
        throw new ApiError(409, 'This device has a service request in progress. Finish or cancel it before moving the device.');
      }

      const line = (a: { houseNo: string; societyName: string }) =>
        [a.houseNo, a.societyName].map((s) => s.trim()).filter(Boolean).join(', ');
      await tx.deviceWorkHistory.create({
        data: {
          deviceId,
          event:     WorkHistoryEvent.RELOCATED,
          eventDate: new Date(),
          notes:     device.address ? `Moved from ${line(device.address)} to ${line(to)}` : `Placed at ${line(to)}`,
        },
      });

      return tx.device.update({
        where:   { id: deviceId },
        data:    { addressId },
        include: { address: { select: { id: true, title: true, houseNo: true, societyName: true, city: true, state: true } } },
      });
    });
  }

  static async deleteDevice(deviceId: string, userId: string) {
    const device = await prisma.device.findFirst({
      where: { id: deviceId, userId, isDeleted: false },
    });
    if (!device) throw new ApiError(404, 'Device not found');

    return prisma.device.update({
      where: { id: deviceId },
      data: { isDeleted: true },
    });
  }

  static async addWorkHistory({ deviceId, userId, event, eventDate, notes }: AddWorkHistoryInput) {
    const device = await prisma.device.findFirst({
      where: { id: deviceId, userId, isDeleted: false },
    });
    if (!device) throw new ApiError(404, 'Device not found');

    if (!VALID_EVENTS.has(event as WorkHistoryEvent)) {
      throw new ApiError(400, `Invalid event. Valid values: ${[...VALID_EVENTS].join(', ')}`);
    }

    const parsedDate = new Date(eventDate);
    if (isNaN(parsedDate.getTime())) throw new ApiError(400, 'Invalid eventDate — use ISO 8601 format');

    return prisma.deviceWorkHistory.create({
      data: {
        deviceId,
        event: event as WorkHistoryEvent,
        eventDate: parsedDate,
        notes: notes ?? null,
      },
    });
  }

  static async getWorkHistory(deviceId: string, userId: string) {
    const device = await prisma.device.findFirst({
      where: { id: deviceId, userId, isDeleted: false },
    });
    if (!device) throw new ApiError(404, 'Device not found');

    return prisma.deviceWorkHistory.findMany({
      where: { deviceId, isDeleted: false },
      orderBy: { eventDate: 'desc' },
    });
  }

  static async getDevicesByUserId({
    targetUserId,
    requesterId,
    requesterRole,
    addressId,
    deviceKey,
  }: ListCustomerDevicesInput) {
    await DeviceService.assertProviderCanAccessCustomer(requesterId, requesterRole, targetUserId);

    return prisma.device.findMany({
      where: {
        userId:    targetUserId,
        isDeleted: false,
        ...(addressId && { addressId }),
        ...(deviceKey && { deviceKey }),
      },
      include: {
        address: {
          select: { id: true, title: true, houseNo: true, societyName: true, city: true, state: true },
        },
        workHistory: {
          where: { isDeleted: false },
          orderBy: { eventDate: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  static async addDeviceForCustomer({
    targetUserId,
    providerId,
    requesterRole,
    deviceKey,
    addressId,
    imageUrl,
    metadata,
  }: AddDeviceForCustomerInput) {
    await DeviceService.assertProviderCanAccessCustomer(providerId, requesterRole, targetUserId);

    const validator = DEVICE_META_VALIDATORS[deviceKey];
    if (!validator) throw new ApiError(400, `Unknown device key: ${deviceKey}`);

    const result = validator.safeParse(metadata);
    if (!result.success) throw new ApiError(400, describeZodError(result.error), result.error.issues);

    await DeviceService.assertAddressBelongsTo(addressId, targetUserId);

    const device = await prisma.device.create({
      data: {
        userId:    targetUserId,
        addressId: addressId ?? null,
        deviceKey,
        type:      DEVICE_KEY_TO_TYPE[deviceKey],
        imageUrl:  imageUrl ?? null,
        metadata:  result.data,
      },
      include: {
        address: { select: { id: true, title: true, houseNo: true, societyName: true, city: true, state: true } },
      },
    });

    await DeviceService.recordDeviceAddedHistory(device.id, result.data.purchaseDate);

    // Added by an admin (watchtower) rather than the provider on-site — let
    // any provider with an open job for this customer see it in radix live.
    if (requesterRole === Role.ADMIN) {
      DeviceService.notifyProvidersOfCustomerDevices(targetUserId).catch((err) =>
        logger.error('[Device] Failed to notify providers of device change:', err),
      );
    }

    return device;
  }

  private static async notifyProvidersOfCustomerDevices(customerId: string) {
    const openJobs = await prisma.complaint.findMany({
      where: {
        userId:     customerId,
        isDeleted:  false,
        providerId: { not: null },
        stage:      { notIn: [ComplaintStage.COMPLETED, ComplaintStage.REJECTED] },
      },
      select:   { providerId: true },
      distinct: ['providerId'],
    });
    const providerIds = openJobs.map((c) => c.providerId).filter((id): id is string => !!id);
    if (providerIds.length === 0) return;
    await RealtimeService.emitCustomerDevicesUpdated(providerIds, customerId);
  }

  // Auto-records the acquisition timeline for a newly added device: PURCHASED
  // (dated to the customer-entered purchase date) and INSTALLED (dated to now).
  private static async recordDeviceAddedHistory(deviceId: string, purchaseDate?: string) {
    try {
      const entries: Prisma.DeviceWorkHistoryCreateManyInput[] = [
        { deviceId, event: WorkHistoryEvent.INSTALLED, eventDate: new Date() },
      ];
      if (purchaseDate) {
        entries.push({ deviceId, event: WorkHistoryEvent.PURCHASED, eventDate: parsePurchaseDate(purchaseDate) });
      }
      await prisma.deviceWorkHistory.createMany({ data: entries });
    } catch (error) {
      logger.error('Failed to record device acquisition history', { error, deviceId });
    }
  }

  static async deleteWorkHistoryEntry(entryId: string, deviceId: string, userId: string) {
    const device = await prisma.device.findFirst({
      where: { id: deviceId, userId, isDeleted: false },
    });
    if (!device) throw new ApiError(404, 'Device not found');

    const entry = await prisma.deviceWorkHistory.findFirst({
      where: { id: entryId, deviceId, isDeleted: false },
    });
    if (!entry) throw new ApiError(404, 'Work history entry not found');

    return prisma.deviceWorkHistory.update({
      where: { id: entryId },
      data: { isDeleted: true },
    });
  }
}
