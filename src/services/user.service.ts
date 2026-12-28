import { ComplaintStage, DeviceType, DutyActor, PayoutRequestStatus, Prisma, Role, SubscriptionStatus, WalletType } from '@prisma/client';
import prisma from '@/services/prisma.service';
import { UploadService } from '@/services/upload.service';
import { AddressService } from '@/services/address.service';
import { BankService } from '@/services/bank.service';
import { ComplaintService } from '@/services/complaint.service';
import { DeviceTypeGroupService } from '@/services/device-type-group.service';
import { ProviderSignupService } from '@/services/provider-signup.service';
import { ProviderLocationService } from '@/services/provider-location.service';
import { runInBackground } from '@/utils/background';
import { ApiError } from '@/utils/apiResponse';
import { generateUniqueReferralCode } from '@/utils/referralCode';
import { toRupees } from '@/utils/money';
import { latitudeSchema, longitudeSchema } from '@/utils/validators';
import type {
  UpdateProfileInput,
  UploadAvatarInput,
  UpdateEmailInput,
  UpdateSkillsInput,
  CreateProviderInput,
  UpdateProviderInput,
  ProviderAddressInput,
  CreateCustomerInput,
  UpdateCustomerInput,
  DeleteAccountInput,
} from '@/types/user.types';

// A non-terminal complaint still assigned past this many hours counts as "overdue"
// for a provider — there's no per-job SLA field today, so this fixed window is a
// pragmatic stand-in rather than a configured business rule.
const OVERDUE_THRESHOLD_HOURS = 24;

const PROVIDER_ADDRESS_SELECT = {
  houseNo:        true,
  addressLineOne: true,
  addressLineTwo: true,
  area:           true,
  city:           true,
  state:          true,
  pinCode:        true,
  country:        true,
  latitude:       true,
  longitude:      true,
} satisfies Prisma.AddressSelect;

// Fields included in every public profile response — skillGroups live on the
// ProviderProfile relation, but the API keeps exposing them flat on the user
// object (see flattenProfile) so callers never need to know about the split.
const PROFILE_SELECT = {
  id:           true,
  phoneNo:      true,
  email:        true,
  firstName:    true,
  lastName:     true,
  avatar:       true,
  role:         true,
  isActive:     true,
  referralCode: true,
  createdAt:    true,
  updatedAt:    true,
  providerProfile: {
    select: {
      skillGroups: {
        where:  { isDeleted: false },
        select: { key: true, name: true, deviceTypes: true },
      },
      isOnDuty:      true,
      dutyChangedAt: true,
    },
  },
} satisfies Prisma.UserSelect;

type ProfileRow = Prisma.UserGetPayload<{ select: typeof PROFILE_SELECT }>;

function flattenProfile(user: ProfileRow) {
  const { providerProfile, ...rest } = user;
  return {
    ...rest,
    skillGroups:   providerProfile?.skillGroups ?? [],
    // Duty switch (providers only; always false for customers/admins).
    isOnDuty:      providerProfile?.isOnDuty ?? false,
    dutyChangedAt: providerProfile?.dutyChangedAt ?? null,
  };
}

const PROVIDER_DETAIL_SELECT = {
  id:        true,
  phoneNo:   true,
  email:     true,
  firstName: true,
  lastName:  true,
  avatar:    true,
  role:      true,
  isActive:  true,
  createdAt: true,
  updatedAt: true,
  providerProfile: {
    select: {
      skillGroups: {
        where:  { isDeleted: false },
        select: { key: true, name: true, deviceTypes: true },
      },
      currentAddress:  { select: PROVIDER_ADDRESS_SELECT },
      aadharAddress:   { select: PROVIDER_ADDRESS_SELECT },
      adminNotes:      true,
      isOnDuty:        true,
      dutyChangedAt:   true,
      providerTierId:  true,
      providerTier:    { select: { id: true, name: true, color: true } },
      bankAccount: {
        select: {
          bankName:          true,
          accountNumber:     true,
          ifscCode:          true,
          accountHolderName: true,
          isApproved:        true,
          approvedAt:        true,
          lastChangedAt:     true,
        },
      },
    },
  },
} satisfies Prisma.UserSelect;

type ProviderDetailRow = Prisma.UserGetPayload<{ select: typeof PROVIDER_DETAIL_SELECT }>;

// Reshapes the DB row (skills/addresses/notes nested under providerProfile) back
// into the flat shape the API has always returned — the relation split is purely
// internal, callers (watchtower, radix) never see it.
function flattenProviderDetail(user: ProviderDetailRow) {
  const { providerProfile, ...rest } = user;
  return {
    ...rest,
    skillGroups:        providerProfile?.skillGroups ?? [],
    currentAddress:     providerProfile?.currentAddress ?? null,
    aadharAddress:      providerProfile?.aadharAddress ?? null,
    adminNotes:         providerProfile?.adminNotes ?? null,
    isOnDuty:           providerProfile?.isOnDuty ?? false,
    dutyChangedAt:      providerProfile?.dutyChangedAt ?? null,
    bankAccount:        providerProfile?.bankAccount ?? null,
    providerTierId:     providerProfile?.providerTierId ?? null,
    providerTierName:   providerProfile?.providerTier?.name ?? null,
    providerTierColor:  providerProfile?.providerTier?.color ?? null,
  };
}

const EMPTY_STATS = { complaintSuccess: 0, overdue: 0, walletBalance: 0 };

async function assertValidProviderTierId(tierId: string | null | undefined): Promise<void> {
  if (!tierId) return;
  const tier = await prisma.providerTier.findFirst({ where: { id: tierId, isDeleted: false, isActive: true } });
  if (!tier) throw new ApiError(400, `Invalid or inactive provider tier: ${tierId}`);
}

/** Ensures the user has a referral code, generating one if missing (lazy backfill). */
async function ensureReferralCode(userId: string): Promise<string> {
  const code = await generateUniqueReferralCode();
  await prisma.user.update({ where: { id: userId }, data: { referralCode: code } });
  return code;
}

export class UserService {
  static async uploadAvatar({ base64, mimeType, userId }: UploadAvatarInput): Promise<string> {
    if (!base64 || !mimeType) {
      throw new ApiError(400, 'base64 and mimeType are required');
    }

    const user = await prisma.user.findUnique({ where: { id: userId, isDeleted: false } });
    if (!user) throw new ApiError(404, 'User not found');

    const avatarUrl = await UploadService.uploadAvatar(base64, mimeType, userId);
    return avatarUrl;
  }

  static async updateProfile({ userId, firstName, lastName, avatarUrl }: UpdateProfileInput) {
    const user = await prisma.user.update({
      where: { id: userId, isDeleted: false },
      data: {
        firstName: firstName?.trim() || null,
        lastName: lastName?.trim() || null,
        ...(avatarUrl && { avatar: avatarUrl }),
      },
    });

    return user;
  }

  static async updateEmail({ userId, email }: UpdateEmailInput) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email || !emailRegex.test(email)) {
      throw new ApiError(400, 'Valid email is required');
    }

    const existing = await prisma.user.findFirst({ where: { email, isDeleted: false } });
    if (existing && existing.id !== userId) {
      throw new ApiError(409, 'Email already in use');
    }

    const user = await prisma.user.update({
      where: { id: userId, isDeleted: false },
      data: { email: email.trim().toLowerCase() },
    });

    return user;
  }

  static async getProfile(userId: string) {
    let user = await prisma.user.findUnique({
      where:  { id: userId, isDeleted: false },
      select: PROFILE_SELECT,
    });

    if (!user) throw new ApiError(404, 'User not found');

    if (!user.referralCode) {
      const code = await ensureReferralCode(userId);
      user = { ...user, referralCode: code };
    }

    return flattenProfile(user);
  }

  static async getSelf(userId: string, flags: { address?: boolean }) {
    let user = await prisma.user.findUnique({
      where:  { id: userId, isDeleted: false },
      select: {
        ...PROFILE_SELECT,
        ...(flags.address && {
          addresses: {
            where:   { isDeleted: false },
            orderBy: { createdAt: 'desc' as const },
          },
        }),
      },
    });

    if (!user) throw new ApiError(404, 'User not found');

    if (!user.referralCode) {
      const code = await ensureReferralCode(userId);
      user = { ...user, referralCode: code };
    }

    return flattenProfile(user);
  }

  static async listProviders(search?: string, deviceType?: DeviceType) {
    const providers = await prisma.user.findMany({
      where: {
        role: Role.PROVIDER,
        isDeleted: false,
        isActive: true,
        ...(deviceType && {
          providerProfile: { skillGroups: { some: { isDeleted: false, deviceTypes: { has: deviceType } } } },
        }),
        ...(search && {
          OR: [
            { firstName: { contains: search, mode: 'insensitive' } },
            { lastName: { contains: search, mode: 'insensitive' } },
            { phoneNo: { contains: search, mode: 'insensitive' } },
          ],
        }),
      },
      select: {
        id: true, firstName: true, lastName: true, phoneNo: true, email: true, avatar: true,
        providerProfile: {
          select: { skillGroups: { where: { isDeleted: false }, select: { key: true, name: true, deviceTypes: true } } },
        },
      },
      orderBy: { firstName: 'asc' },
    });

    return providers.map(({ providerProfile, ...provider }) => ({
      ...provider,
      skillGroups: providerProfile?.skillGroups ?? [],
    }));
  }

  // Providers self-edit their own skills; admins may edit any provider's skills
  // via the same method (see UserController.updateSkills / updateProviderSkills).
  // The client always sends device *types* (radix keeps its per-device-type
  // checkbox UI unchanged) — this resolves them to the group(s) that cover
  // them and stores the group(s) as the actual skill. Picking one device type
  // out of a multi-type group grants the whole group.
  static async updateSkills({ userId, deviceTypes }: UpdateSkillsInput) {
    const user = await prisma.user.findFirst({ where: { id: userId, isDeleted: false } });
    if (!user) throw new ApiError(404, 'User not found');
    if (user.role !== Role.PROVIDER) throw new ApiError(400, 'Only providers can have skills');

    const groupIds = await DeviceTypeGroupService.resolveGroupIdsForDeviceTypes(Array.from(new Set(deviceTypes)));

    await prisma.providerProfile.upsert({
      where:  { userId },
      update: { skillGroups: { set: groupIds.map((id) => ({ id })) } },
      create: { userId, skillGroups: { connect: groupIds.map((id) => ({ id })) } },
    });

    const updated = await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: PROFILE_SELECT });
    return flattenProfile(updated);
  }

  // ─── Provider management (admin) ───────────────────────────────────────────

  // Batched so a provider list never fans out into 3 queries per row — one groupBy per
  // stat across all requested providerIds, joined back into a per-provider map.
  private static async computeProviderStatsBatch(
    providerIds: string[],
  ): Promise<Map<string, { complaintSuccess: number; overdue: number; walletBalance: number }>> {
    const stats = new Map<string, { complaintSuccess: number; overdue: number; walletBalance: number }>();
    if (providerIds.length === 0) return stats;
    for (const id of providerIds) stats.set(id, { complaintSuccess: 0, overdue: 0, walletBalance: 0 });

    const overdueSince = new Date(Date.now() - OVERDUE_THRESHOLD_HOURS * 60 * 60 * 1000);

    const [successGroups, overdueGroups, wallets] = await Promise.all([
      prisma.complaint.groupBy({
        by: ['providerId'],
        where: { providerId: { in: providerIds }, stage: ComplaintStage.COMPLETED, isDeleted: false },
        _count: { _all: true },
      }),
      prisma.complaint.groupBy({
        by: ['providerId'],
        where: {
          providerId: { in: providerIds },
          isDeleted:  false,
          stage:      { notIn: [ComplaintStage.COMPLETED, ComplaintStage.REJECTED] },
          createdAt:  { lt: overdueSince },
        },
        _count: { _all: true },
      }),
      prisma.wallet.findMany({ where: { userId: { in: providerIds } } }),
    ]);

    for (const group of successGroups) {
      if (group.providerId) stats.get(group.providerId)!.complaintSuccess = group._count._all;
    }
    for (const group of overdueGroups) {
      if (group.providerId) stats.get(group.providerId)!.overdue = group._count._all;
    }
    for (const wallet of wallets) {
      const entry = stats.get(wallet.userId);
      if (entry) entry.walletBalance = toRupees(wallet.balance);
    }

    return stats;
  }

  static async listProvidersWithStats(search?: string) {
    const providers = await prisma.user.findMany({
      where: {
        role: Role.PROVIDER,
        isDeleted: false,
        ...(search && {
          OR: [
            { firstName: { contains: search, mode: 'insensitive' } },
            { lastName: { contains: search, mode: 'insensitive' } },
            { phoneNo: { contains: search, mode: 'insensitive' } },
          ],
        }),
      },
      select: PROVIDER_DETAIL_SELECT,
      orderBy: { createdAt: 'desc' },
    });

    const statsByProvider = await UserService.computeProviderStatsBatch(providers.map((p) => p.id));

    return providers.map((provider) => ({
      ...flattenProviderDetail(provider),
      stats: statsByProvider.get(provider.id) ?? EMPTY_STATS,
    }));
  }

  static async getProviderById(providerId: string) {
    const provider = await prisma.user.findFirst({
      where:  { id: providerId, role: Role.PROVIDER, isDeleted: false },
      select: PROVIDER_DETAIL_SELECT,
    });
    if (!provider) throw new ApiError(404, 'Provider not found');

    const statsByProvider = await UserService.computeProviderStatsBatch([provider.id]);
    return { ...flattenProviderDetail(provider), stats: statsByProvider.get(provider.id) ?? EMPTY_STATS };
  }

  private static async resolveProviderImage(
    providerId: string,
    imageBase64?: string,
    imageMimeType?: string,
  ): Promise<string | undefined> {
    if (!imageBase64 || !imageMimeType) return undefined;
    return UploadService.uploadProviderImage(imageBase64, imageMimeType, providerId);
  }

  private static hasAddressContent(address?: ProviderAddressInput): boolean {
    if (!address) return false;
    return Object.values(address).some(v => v !== undefined && v !== null && v !== '');
  }

  private static addressWriteData(address: ProviderAddressInput, providerId: string) {
    return {
      userId:         providerId,
      houseNo:        address.houseNo ?? '',
      societyName:    '',
      addressLineOne: address.addressLineOne,
      addressLineTwo: address.addressLineTwo,
      area:           address.area,
      city:           address.city,
      state:          address.state,
      pinCode:        address.pinCode,
      country:        address.country ?? 'India',
      latitude:       UserService.parseCoordinate(latitudeSchema, address.latitude, 'latitude'),
      longitude:      UserService.parseCoordinate(longitudeSchema, address.longitude, 'longitude'),
    };
  }

  private static parseCoordinate(
    schema: typeof latitudeSchema,
    value: number | string | undefined,
    field: string,
  ): number | undefined {
    if (value === undefined) return undefined;
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ApiError(400, `Invalid ${field}`);
    return parsed.data;
  }

  /** Creates or updates the Address row backing a provider's current/Aadhar address
   *  slot — reuses the existing Address table rather than an embedded blob, so a
   *  second save on the same provider updates the same row instead of piling up new ones. */
  private static async upsertProviderAddress(
    existingAddressId: string | null | undefined,
    address: ProviderAddressInput | undefined,
    providerId: string,
  ): Promise<string | null> {
    if (!UserService.hasAddressContent(address)) return existingAddressId ?? null;

    const data = UserService.addressWriteData(address!, providerId);
    if (existingAddressId) {
      await prisma.address.update({ where: { id: existingAddressId }, data });
      return existingAddressId;
    }

    const created = await prisma.address.create({ data });
    return created.id;
  }

  // phoneNo is unique across every role and includes soft-deleted accounts, so
  // the check must cover those too. Says which kind of account holds the number
  // so the admin knows where to look.
  private static async assertPhoneAvailable(phoneNo: string): Promise<void> {
    const existing = await prisma.user.findUnique({
      where:  { phoneNo: phoneNo.trim() },
      select: { role: true, isDeleted: true },
    });
    if (!existing) return;

    const account = `${existing.isDeleted ? 'deleted ' : ''}${existing.role.toLowerCase()}`;
    throw new ApiError(409, `A user with this phone number already exists (existing ${account} account)`);
  }

  // What stops a customer becoming a provider. A provider can't reach the
  // customer endpoints, so an open booking or a paid plan would be stranded.
  private static async getConversionBlockers(db: Prisma.TransactionClient, customerId: string): Promise<string[]> {
    const [openBookings, activePlans] = await Promise.all([
      db.complaint.count({
        where: {
          userId:    customerId,
          isDeleted: false,
          stage:     { notIn: [ComplaintStage.COMPLETED, ComplaintStage.REJECTED] },
        },
      }),
      db.subscription.count({
        where: { userId: customerId, isDeleted: false, status: SubscriptionStatus.ACTIVE, endDate: { gt: new Date() } },
      }),
    ]);

    return [
      ...(openBookings > 0 ? [`${openBookings} open booking${openBookings > 1 ? 's' : ''}`] : []),
      ...(activePlans > 0 ? [`${activePlans} active plan${activePlans > 1 ? 's' : ''}`] : []),
    ];
  }

  static async lookupPhone(phoneNo: string) {
    const user = await prisma.user.findUnique({
      where:  { phoneNo },
      select: {
        id: true, role: true, isDeleted: true, firstName: true, lastName: true, email: true, avatar: true,
        wallet: { select: { balance: true } },
      },
    });
    if (!user) return null;

    const { wallet, ...account } = user;
    return {
      ...account,
      walletBalance:      toRupees(wallet?.balance),
      conversionBlockers: user.role === Role.CUSTOMER ? await UserService.getConversionBlockers(prisma, user.id) : [],
    };
  }

  // Keeps the account (and so its bookings, addresses and wallet ledger) and
  // switches its role. The wallet type must follow the role: payouts and
  // transfers check it.
  private static async convertCustomerTx(
    tx: Prisma.TransactionClient,
    customerId: string,
    { firstName, lastName, phoneNo, email }: Pick<CreateProviderInput, 'firstName' | 'lastName' | 'phoneNo' | 'email'>,
  ) {
    const blockers = await UserService.getConversionBlockers(tx, customerId);
    if (blockers.length > 0) {
      throw new ApiError(409, `This customer can't be converted to a provider while they have ${blockers.join(' and ')}`);
    }

    // Guarded on role and phone, so a double submit or an edited number can't
    // convert the wrong account.
    const { count } = await tx.user.updateMany({
      where: { id: customerId, phoneNo: phoneNo.trim(), role: Role.CUSTOMER, isDeleted: false },
      data:  {
        role:      Role.PROVIDER,
        isActive:  true,
        firstName: firstName.trim(),
        lastName:  lastName.trim(),
        ...(email?.trim() && { email: email.trim().toLowerCase() }),
      },
    });
    if (count === 0) {
      throw new ApiError(409, 'This phone number no longer belongs to that customer — check the number and try again');
    }

    await tx.wallet.updateMany({ where: { userId: customerId }, data: { walletType: WalletType.PROVIDER } });
    return tx.user.findUniqueOrThrow({ where: { id: customerId } });
  }

  static async createProvider({
    firstName,
    lastName,
    phoneNo,
    email,
    deviceTypes,
    currentAddress,
    aadharAddress,
    adminNotes,
    providerTierId,
    imageBase64,
    imageMimeType,
    convertCustomerId,
  }: CreateProviderInput) {
    if (!firstName?.trim() || !lastName?.trim()) {
      throw new ApiError(400, 'First and last name are required');
    }
    if (!phoneNo?.trim()) {
      throw new ApiError(400, 'Phone number is required');
    }

    if (!convertCustomerId) await UserService.assertPhoneAvailable(phoneNo);

    if (email) {
      const existingEmail = await prisma.user.findFirst({ where: { email, isDeleted: false } });
      if (existingEmail && existingEmail.id !== convertCustomerId) throw new ApiError(409, 'Email already in use');
    }

    await assertValidProviderTierId(providerTierId);
    const groupIds = await DeviceTypeGroupService.resolveGroupIdsForDeviceTypes(Array.from(new Set(deviceTypes ?? [])));

    const provider = await prisma.$transaction(async (tx) => {
      const created = convertCustomerId
        ? await UserService.convertCustomerTx(tx, convertCustomerId, { firstName, lastName, phoneNo, email })
        : await tx.user.create({
            data: {
              firstName: firstName.trim(),
              lastName:  lastName.trim(),
              phoneNo:   phoneNo.trim(),
              email:     email?.trim().toLowerCase() || null,
              role:      Role.PROVIDER,
              isActive:  true,
            },
          });

      const currentAddressId = UserService.hasAddressContent(currentAddress)
        ? (await tx.address.create({ data: UserService.addressWriteData(currentAddress!, created.id) })).id
        : null;
      const aadharAddressId = UserService.hasAddressContent(aadharAddress)
        ? (await tx.address.create({ data: UserService.addressWriteData(aadharAddress!, created.id) })).id
        : null;

      await tx.providerProfile.create({
        data: {
          userId: created.id,
          skillGroups: { connect: groupIds.map((id) => ({ id })) },
          adminNotes: adminNotes ?? null,
          providerTierId: providerTierId ?? null,
          currentAddressId,
          aadharAddressId,
        },
      });

      // Onboarding a "Join Serwise" applicant closes their pending request
      await ProviderSignupService.markApprovedForProvider(tx, created.phoneNo, created.id);

      return tx.user.findUniqueOrThrow({ where: { id: created.id }, select: PROVIDER_DETAIL_SELECT });
    });

    // A converted customer can bring a wallet balance with them
    const stats = convertCustomerId
      ? (await UserService.computeProviderStatsBatch([provider.id])).get(provider.id) ?? EMPTY_STATS
      : EMPTY_STATS;

    const avatarUrl = await UserService.resolveProviderImage(provider.id, imageBase64, imageMimeType);
    if (!avatarUrl) return { ...flattenProviderDetail(provider), stats };

    const updated = await prisma.user.update({
      where: { id: provider.id },
      data:  { avatar: avatarUrl },
      select: PROVIDER_DETAIL_SELECT,
    });
    return { ...flattenProviderDetail(updated), stats };
  }

  static async updateProvider({
    providerId,
    firstName,
    lastName,
    phoneNo,
    email,
    deviceTypes,
    currentAddress,
    aadharAddress,
    adminNotes,
    providerTierId,
    isActive,
    imageBase64,
    imageMimeType,
    bankAccount,
  }: UpdateProviderInput) {
    const provider = await prisma.user.findFirst({
      where:   { id: providerId, role: Role.PROVIDER, isDeleted: false },
      include: { providerProfile: true },
    });
    if (!provider) throw new ApiError(404, 'Provider not found');

    if (providerTierId !== undefined) {
      await assertValidProviderTierId(providerTierId);
    }

    if (phoneNo && phoneNo.trim() !== provider.phoneNo) {
      await UserService.assertPhoneAvailable(phoneNo);
    }
    if (email && email !== provider.email) {
      const existingEmail = await prisma.user.findFirst({ where: { email, isDeleted: false } });
      if (existingEmail) throw new ApiError(409, 'Email already in use');
    }

    const avatarUrl = await UserService.resolveProviderImage(providerId, imageBase64, imageMimeType);

    const currentAddressId = currentAddress !== undefined
      ? await UserService.upsertProviderAddress(provider.providerProfile?.currentAddressId, currentAddress, providerId)
      : undefined;
    const aadharAddressId = aadharAddress !== undefined
      ? await UserService.upsertProviderAddress(provider.providerProfile?.aadharAddressId, aadharAddress, providerId)
      : undefined;

    const groupIds = deviceTypes !== undefined
      ? await DeviceTypeGroupService.resolveGroupIdsForDeviceTypes(Array.from(new Set(deviceTypes)))
      : undefined;

    if (
      groupIds !== undefined ||
      currentAddressId !== undefined ||
      aadharAddressId !== undefined ||
      adminNotes !== undefined ||
      providerTierId !== undefined
    ) {
      await prisma.providerProfile.upsert({
        where: { userId: providerId },
        update: {
          ...(groupIds !== undefined && { skillGroups: { set: groupIds.map((id) => ({ id })) } }),
          ...(currentAddressId !== undefined && { currentAddressId }),
          ...(aadharAddressId !== undefined && { aadharAddressId }),
          ...(adminNotes !== undefined && { adminNotes }),
          ...(providerTierId !== undefined && { providerTierId }),
        },
        create: {
          userId: providerId,
          skillGroups: { connect: (groupIds ?? []).map((id) => ({ id })) },
          currentAddressId: currentAddressId ?? null,
          aadharAddressId:  aadharAddressId ?? null,
          adminNotes: adminNotes ?? null,
          providerTierId: providerTierId ?? null,
        },
      });
    }

    const updated = await prisma.user.update({
      where: { id: providerId },
      data: {
        ...(firstName !== undefined && { firstName: firstName.trim() }),
        ...(lastName !== undefined && { lastName: lastName.trim() }),
        ...(phoneNo !== undefined && { phoneNo: phoneNo.trim() }),
        ...(email !== undefined && { email: email.trim().toLowerCase() || null }),
        ...(isActive !== undefined && { isActive }),
        ...(avatarUrl && { avatar: avatarUrl }),
      },
      select: PROVIDER_DETAIL_SELECT,
    });

    // Admin edits bypass the provider's 7-day self-service lock.
    if (bankAccount !== undefined) {
      await BankService.upsertForUser(providerId, bankAccount, { enforceLock: false });
    }

    const stats = (await UserService.computeProviderStatsBatch([providerId])).get(providerId) ?? EMPTY_STATS;
    const final = bankAccount !== undefined
      ? await prisma.user.findUniqueOrThrow({ where: { id: providerId }, select: PROVIDER_DETAIL_SELECT })
      : updated;
    return { ...flattenProviderDetail(final), stats };
  }

  // ─── Account deletion (admin) ──────────────────────────────────────────────

  // What stops an account being deleted: work or money someone else is waiting
  // on. An offer the provider hasn't answered doesn't count — it is withdrawn.
  private static async getDeletionBlockers(
    db: Prisma.TransactionClient,
    userId: string,
    role: DeleteAccountInput['role'],
  ): Promise<string[]> {
    const [openTickets, openPayouts] = await Promise.all([
      db.complaint.count({
        where: {
          isDeleted: false,
          stage:     { notIn: [ComplaintStage.COMPLETED, ComplaintStage.REJECTED] },
          ...(role === Role.CUSTOMER
            ? { userId }
            : { providerId: userId, NOT: { providerAccepted: false, stage: ComplaintStage.ENTRANCE } }),
        },
      }),
      db.payoutRequest.count({
        where: { userId, isDeleted: false, status: { in: [PayoutRequestStatus.PENDING, PayoutRequestStatus.APPROVED] } },
      }),
    ]);

    return [
      ...(openTickets > 0 ? [`${openTickets} open ticket${openTickets > 1 ? 's' : ''}`] : []),
      ...(openPayouts > 0 ? [`${openPayouts} unpaid payout request${openPayouts > 1 ? 's' : ''}`] : []),
    ];
  }

  // Soft delete: tickets, addresses and the wallet ledger stay. phoneNo and
  // email are unique across deleted rows too, and customer sign-in looks the
  // account up by phone alone, so both are released here — signing in with the
  // number again starts a new account instead of reopening this one.
  static async deleteAccount({ userId, role, actorId }: DeleteAccountInput): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const user = await tx.user.findFirst({
        where:  { id: userId, role, isDeleted: false },
        select: { phoneNo: true },
      });
      if (!user) throw new ApiError(404, `${role === Role.PROVIDER ? 'Provider' : 'Customer'} not found`);

      const blockers = await UserService.getDeletionBlockers(tx, userId, role);
      if (blockers.length > 0) {
        throw new ApiError(409, `This ${role.toLowerCase()} can't be deleted while they have ${blockers.join(' and ')}`);
      }

      const { count } = await tx.user.updateMany({
        where: { id: userId, role, isDeleted: false },
        data:  {
          isDeleted: true,
          isActive:  false,
          phoneNo:   `deleted_${user.phoneNo}_${userId}`,
          email:     null,
        },
      });
      if (count === 0) throw new ApiError(409, 'This account was just changed — refresh and try again');

      await tx.refreshToken.deleteMany({ where: { userId } });
      await tx.deviceToken.deleteMany({ where: { userId } });

      if (role === Role.PROVIDER) {
        const now = new Date();
        await tx.providerProfile.updateMany({
          where: { userId, isOnDuty: true },
          data:  { isOnDuty: false, dutyChangedAt: now },
        });
        await tx.providerDutySession.updateMany({
          where: { providerId: userId, endedAt: null, isDeleted: false },
          data:  { endedAt: now, endedBy: DutyActor.ADMIN, endedByActorId: actorId },
        });
      }
    });

    // After the commit, so re-offering can't pick this provider again.
    if (role === Role.PROVIDER) {
      await ComplaintService.withdrawPendingOffers(userId, 'provider account deleted');
      // Separate database, so not part of the transaction. If this fails, the
      // 30-day expiry still removes everything.
      runInBackground('ProviderLocation', () => ProviderLocationService.deleteForProvider(userId));
    }
  }

  // ─── Customer management (admin) ───────────────────────────────────────────

  static async createCustomer({ firstName, lastName, phoneNo, email }: CreateCustomerInput) {
    if (!firstName?.trim() || !lastName?.trim()) {
      throw new ApiError(400, 'First and last name are required');
    }
    if (!phoneNo?.trim()) {
      throw new ApiError(400, 'Phone number is required');
    }

    await UserService.assertPhoneAvailable(phoneNo);

    if (email) {
      const existingEmail = await prisma.user.findFirst({ where: { email, isDeleted: false } });
      if (existingEmail) throw new ApiError(409, 'Email already in use');
    }

    const customer = await prisma.user.create({
      data: {
        firstName: firstName.trim(),
        lastName:  lastName.trim(),
        phoneNo:   phoneNo.trim(),
        email:     email?.trim().toLowerCase() || null,
        role:      Role.CUSTOMER,
        isActive:  true,
      },
      select: {
        id: true, phoneNo: true, email: true, firstName: true, lastName: true, avatar: true, createdAt: true, updatedAt: true,
      },
    });

    return { ...customer, addresses: [], walletBalance: 0 };
  }

  private static async getCustomerWalletBalance(customerId: string): Promise<number> {
    const wallet = await prisma.wallet.findUnique({ where: { userId: customerId } });
    return toRupees(wallet?.balance);
  }

  static async listCustomersWithStats(search?: string) {
    const customers = await prisma.user.findMany({
      where: {
        role: Role.CUSTOMER,
        isDeleted: false,
        ...(search && {
          OR: [
            { firstName: { contains: search, mode: 'insensitive' } },
            { lastName: { contains: search, mode: 'insensitive' } },
            { phoneNo: { contains: search, mode: 'insensitive' } },
            { addresses: { some: { pinCode: { contains: search, mode: 'insensitive' } } } },
          ],
        }),
      },
      select: {
        id: true, phoneNo: true, email: true, firstName: true, lastName: true, avatar: true, createdAt: true,
        // First address added is treated as "primary" for the table's pin code/location
        // columns — customers aren't asked to designate one explicitly today.
        addresses: {
          where:   { isDeleted: false },
          orderBy: { createdAt: 'asc' },
          take:    1,
          select:  { pinCode: true, city: true, state: true, country: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return Promise.all(
      customers.map(async ({ addresses, ...customer }) => {
        const primary = addresses[0];
        return {
          ...customer,
          pinCode:  primary?.pinCode ?? null,
          location: primary ? [primary.city, primary.state, primary.country].filter(Boolean).join(', ') || null : null,
          walletBalance: await UserService.getCustomerWalletBalance(customer.id),
        };
      }),
    );
  }

  static async getCustomerById(customerId: string) {
    const customer = await prisma.user.findFirst({
      where:  { id: customerId, role: Role.CUSTOMER, isDeleted: false },
      select: {
        id: true, phoneNo: true, email: true, firstName: true, lastName: true, avatar: true, createdAt: true, updatedAt: true,
      },
    });
    if (!customer) throw new ApiError(404, 'Customer not found');

    const [addresses, walletBalance] = await Promise.all([
      AddressService.getAllByUserIncludingArchived(customerId),
      UserService.getCustomerWalletBalance(customerId),
    ]);

    return { ...customer, addresses, walletBalance };
  }

  static async updateCustomer({
    customerId, firstName, lastName, phoneNo, email, imageBase64, imageMimeType,
  }: UpdateCustomerInput) {
    const customer = await prisma.user.findFirst({
      where: { id: customerId, role: Role.CUSTOMER, isDeleted: false },
    });
    if (!customer) throw new ApiError(404, 'Customer not found');

    if (phoneNo && phoneNo !== customer.phoneNo) {
      const existing = await prisma.user.findFirst({ where: { phoneNo, isDeleted: false } });
      if (existing) throw new ApiError(409, 'A user with this phone number already exists');
    }
    if (email && email !== customer.email) {
      const existingEmail = await prisma.user.findFirst({ where: { email, isDeleted: false } });
      if (existingEmail) throw new ApiError(409, 'Email already in use');
    }

    let avatar: string | undefined;
    if (imageBase64) {
      if (!imageMimeType || !['image/jpeg', 'image/png', 'image/webp'].includes(imageMimeType)) {
        throw new ApiError(400, 'Profile picture must be a JPG, PNG or WebP image');
      }
      avatar = await UploadService.uploadAvatar(imageBase64, imageMimeType, customerId);
    }

    return prisma.user.update({
      where: { id: customerId },
      data: {
        ...(avatar && { avatar }),
        ...(firstName !== undefined && { firstName: firstName.trim() }),
        ...(lastName !== undefined && { lastName: lastName.trim() }),
        ...(phoneNo !== undefined && { phoneNo: phoneNo.trim() }),
        ...(email !== undefined && { email: email.trim().toLowerCase() || null }),
      },
      select: {
        id: true, phoneNo: true, email: true, firstName: true, lastName: true, avatar: true, createdAt: true, updatedAt: true,
      },
    });
  }
}
