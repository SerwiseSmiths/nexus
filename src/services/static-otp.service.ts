import { Prisma } from '@prisma/client';
import prisma from '@/services/prisma.service';
import { ApiError } from '@/utils/apiResponse';
import { logger } from '@/utils/logger';
import { isValidOtp, isValidPhoneNo } from '@/utils/validators';
import type { CreateStaticOtpInput, UpdateStaticOtpBody, UpdateStaticOtpInput } from '@/types/static-otp.types';

const LABEL_MAX_LENGTH = 100;

export class StaticOtpService {
  /** The fixed login code for a number, or null if it should get a real SMS.
   *  Read on every login, uncached, so a watchtower change applies immediately.
   *  A failed read counts as "no static OTP": it must never block real logins. */
  static async findActiveCode(phoneNo: string): Promise<string | null> {
    try {
      const row = await prisma.staticOtp.findFirst({
        where: { phoneNo, isActive: true, isDeleted: false },
        select: { otp: true },
      });
      return row?.otp ?? null;
    } catch (error) {
      logger.error('StaticOtpService.findActiveCode failed', { error });
      return null;
    }
  }

  private static validate(input: UpdateStaticOtpBody) {
    if (input.phoneNo !== undefined && !isValidPhoneNo(input.phoneNo)) {
      throw new ApiError(400, 'Please enter a valid 10-digit phone number');
    }
    if (input.otp !== undefined && !isValidOtp(input.otp)) {
      throw new ApiError(400, 'Please enter a valid 6-digit OTP');
    }
    if (input.label != null && (typeof input.label !== 'string' || input.label.length > LABEL_MAX_LENGTH)) {
      throw new ApiError(400, `Label must be ${LABEL_MAX_LENGTH} characters or fewer`);
    }
    if (input.isActive !== undefined && typeof input.isActive !== 'boolean') {
      throw new ApiError(400, 'isActive must be true or false');
    }
  }

  private static toData(input: UpdateStaticOtpBody) {
    return {
      ...(input.otp !== undefined && { otp: input.otp }),
      ...(input.label !== undefined && { label: input.label?.trim() || null }),
      ...(input.isActive !== undefined && { isActive: input.isActive }),
    };
  }

  private static rethrowDuplicate(error: unknown): never {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new ApiError(409, 'This number already has a static OTP');
    }
    throw error;
  }

  static async findAll() {
    return prisma.staticOtp.findMany({ where: { isDeleted: false }, orderBy: { createdAt: 'desc' } });
  }

  static async findById(id: string) {
    const row = await prisma.staticOtp.findFirst({ where: { id, isDeleted: false } });
    if (!row) throw new ApiError(404, 'Static OTP not found');
    return row;
  }

  static async create(input: CreateStaticOtpInput) {
    if (!input.phoneNo || !input.otp) throw new ApiError(400, 'Phone number and OTP are required');
    StaticOtpService.validate(input);
    return prisma.staticOtp
      .create({ data: { phoneNo: input.phoneNo, otp: input.otp, ...StaticOtpService.toData(input) } })
      .catch(StaticOtpService.rethrowDuplicate);
  }

  static async update({ id, ...input }: UpdateStaticOtpInput) {
    StaticOtpService.validate(input);
    await StaticOtpService.findById(id);
    return prisma.staticOtp
      .update({
        where: { id },
        data: { ...(input.phoneNo !== undefined && { phoneNo: input.phoneNo }), ...StaticOtpService.toData(input) },
      })
      .catch(StaticOtpService.rethrowDuplicate);
  }

  static async remove(id: string) {
    const row = await StaticOtpService.findById(id);
    await prisma.staticOtp.update({
      where: { id },
      data: { isDeleted: true, isActive: false, phoneNo: `deleted_${row.phoneNo}_${id}` },
    });
  }
}
