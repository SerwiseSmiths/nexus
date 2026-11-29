import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { createHash } from "crypto";
import { config } from "../configs";
import prisma from "./prisma.service";
import { sendOtpSms } from "./hanuotp.service";
import { logger } from "@/utils/logger";
import { DeviceApp, Role, NotificationType, WalletLedgerSource, WalletType } from "@prisma/client";
import { NotificationService } from '@/services/notification.service';
import { ApiError } from "../utils/apiResponse";
import { generateUniqueReferralCode } from "../utils/referralCode";
import { StrapiService } from '@/services/strapi.service';
import { WalletService } from '@/services/wallet.service';
import { TelegramService } from '@/services/telegram.service';

const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;

const TEST_PHONES: Record<string, string> = {
  "1234567890": "123456",
  "9112345678": "123456",
  "9101234567": "123456",
  "7016301968": "123456",
  "9824157811": "123456",

};

export class AuthService {
  static async generateOtp(phoneNo: string) {
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

    // Hash OTP for storage
    const salt = await bcrypt.genSalt(10);
    const hashedOtp = await bcrypt.hash(otpCode, salt);

    // Upsert OTP record
    await prisma.otp.upsert({
      where: { phoneNo },
      update: {
        otp: hashedOtp,
        expiresAt,
        attempts: 0,
      },
      create: {
        phoneNo,
        otp: hashedOtp,
        expiresAt,
      },
    });

    // Send via HanuOTP if not a test phone
    if (phoneNo in TEST_PHONES) {
      logger.info(`[TEST] OTP for ${phoneNo}: ${TEST_PHONES[phoneNo]}`);
    } else {
      logger.info(`generateOtp: requesting HanuOTP send for ${phoneNo}`);
      const result = await sendOtpSms({
        recipientNumber: phoneNo,
        otp: otpCode,
      });

      if (!result.success) {
        logger.error(`generateOtp: HanuOTP failed to send to ${phoneNo}: ${result.error}`);
        throw new ApiError(502, "Failed to send OTP. Please try again.");
      }

      logger.info(`generateOtp: HanuOTP send succeeded for ${phoneNo}`);
    }

    return { ttlMinutes: OTP_TTL_MINUTES };
  }

  static async verifyOtp(phoneNo: string, otp: string, role: Role = Role.CUSTOMER) {
    const record = await prisma.otp.findUnique({ where: { phoneNo } });

    if (!record) {
      throw new ApiError(400, "OTP not found or expired");
    }

    if (record.expiresAt < new Date()) {
      await prisma.otp.delete({ where: { phoneNo } });
      throw new ApiError(400, "OTP expired");
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      throw new ApiError(429, "Maximum OTP attempts exceeded");
    }

    const isMatch = (phoneNo in TEST_PHONES && otp === TEST_PHONES[phoneNo]) ||
      (await bcrypt.compare(otp, record.otp));

    if (!isMatch) {
      await prisma.otp.update({
        where: { phoneNo },
        data: { attempts: { increment: 1 } },
      });
      throw new ApiError(400, "Invalid OTP");
    }

    // OTP verified, delete it
    await prisma.otp.delete({ where: { phoneNo } });

    // Find or create user
    let user = await prisma.user.findUnique({ where: { phoneNo } });
    const isNewUser = !user;

    if (!user) {
      const referralCode = await generateUniqueReferralCode();
      user = await prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: { phoneNo, role, referralCode },
        });
        await tx.wallet.create({
          data: { userId: created.id, walletType: role === Role.PROVIDER ? WalletType.PROVIDER : WalletType.CUSTOMER },
        });
        return created;
      });
      TelegramService.notifyNewUser(user).catch(() => {});
    } else if (!user.referralCode) {
      const referralCode = await generateUniqueReferralCode();
      await prisma.user.update({ where: { id: user.id }, data: { referralCode } });
      user = { ...user, referralCode };
    }

    // Credit welcome bonus for new users if the feature is enabled in CMS
    if (isNewUser) {
      const bonus = await StrapiService.fetchWelcomeBonus().catch(() => null);
      if (bonus?.isEnabled && bonus.amount > 0) {
        await WalletService.creditWallet({
          userId: user.id,
          amount: bonus.amount,
          source: WalletLedgerSource.CASHBACK,
          updateBalance: true,
          meta: { reason: 'welcome_bonus' },
        }).catch(() => {});
      }
    }

    // Generate tokens
    const tokens = await this.generateAuthTokens(user.id, user.phoneNo, user.role);

    // Notify other devices of a new sign-in (skip for brand-new accounts — no devices registered yet)
    if (!isNewUser) {
      NotificationService.sendToUser({
        userId: user.id,
        title:  'New Sign-In Detected',
        body:   'Your Serwise account was just signed in. If this wasn\'t you, contact support.',
        type:   NotificationType.SECURITY,
      }).catch(() => {});
    }

    return {
      user,
      tokens,
      isNewUser,
    };
  }

  static async generateAuthTokens(userId: string, phoneNo: string, role: Role) {
    const accessToken = jwt.sign(
      { id: userId, phoneNo, role },
      config.jwt.secret as jwt.Secret,
      { expiresIn: config.jwt.accessExpiry as any }
    );

    const refreshToken = jwt.sign(
      { id: userId },
      config.jwt.secret as jwt.Secret,
      { expiresIn: config.jwt.refreshExpiry as any }
    );

    // Save refresh token in DB
    const expiresAt = new Date();
    // Parse JWT expiry string (e.g. 60d) to Date
    const days = parseInt(config.jwt.refreshExpiry);
    expiresAt.setDate(expiresAt.getDate() + (isNaN(days) ? 60 : days));

    await prisma.refreshToken.create({
      data: {
        tokenHash: AuthService.hashToken(refreshToken),
        userId,
        expiresAt,
      },
    });

    return { accessToken, refreshToken };
  }

  // Refresh tokens are stored as their SHA-256 hex, never raw, so reading the
  // RefreshToken table doesn't hand out live sessions. SHA-256 (not bcrypt) is
  // enough here: the input is a long random JWT, not a guessable secret, and
  // the hash has to be looked up directly. The migration that introduced this
  // hashed existing rows with the same function, so old sessions still work.
  static hashToken(token: string): string {
    return createHash("sha256").update(token, "utf8").digest("hex");
  }

  static async refreshAccessToken(oldRefreshToken: string) {
    try {
      jwt.verify(oldRefreshToken, config.jwt.secret as jwt.Secret);
    } catch (err) {
      throw new ApiError(401, "Your session has expired. Please log in again");
    }

    const dbToken = await prisma.refreshToken.findUnique({
      where: { tokenHash: AuthService.hashToken(oldRefreshToken) },
      include: { user: true }
    });

    if (!dbToken || dbToken.expiresAt < new Date()) {
      if (dbToken) await prisma.refreshToken.delete({ where: { id: dbToken.id } });
      throw new ApiError(401, "Your session has expired. Please log in again");
    }

    const user = dbToken.user;
    const accessToken = jwt.sign(
      { id: user.id, phoneNo: user.phoneNo, role: user.role },
      config.jwt.secret as jwt.Secret,
      { expiresIn: config.jwt.accessExpiry as any }
    );

    return { accessToken };
  }

  static async logout(refreshToken: string, app?: DeviceApp) {
    const tokenHash = AuthService.hashToken(refreshToken);
    const record = await prisma.refreshToken.findUnique({
      where:  { tokenHash },
      select: { userId: true },
    });

    await prisma.refreshToken.deleteMany({ where: { tokenHash } });

    if (record?.userId) {
      // Cleared before the "Signed Out" notice below so the signed-out device
      // stops receiving this user's pushes — the notice is still recorded in
      // the user's notification list.
      await NotificationService.clearDeviceTokens(record.userId, app);
      NotificationService.sendToUser({
        userId: record.userId,
        title:  'Signed Out',
        body:   'Your Serwise account has been signed out.',
        type:   NotificationType.SECURITY,
      }).catch(() => {});
    }
  }

  // ── Provider (Radix) auth ─────────────────────────────────────────────────
  // Only allows existing PROVIDER accounts — never creates a user.

  static async providerRequestOtp(phoneNo: string) {
    const user = await prisma.user.findUnique({ where: { phoneNo } });

    if (!user || user.isDeleted || !user.isActive) {
      throw new ApiError(403, "This number is not registered as a professional");
    }

    if (user.role !== Role.PROVIDER) {
      throw new ApiError(403, "This number is not registered as a professional");
    }

    return this.generateOtp(phoneNo);
  }

  static async providerVerifyOtp(phoneNo: string, otp: string) {
    const record = await prisma.otp.findUnique({ where: { phoneNo } });

    if (!record) {
      throw new ApiError(400, "OTP not found or expired");
    }

    if (record.expiresAt < new Date()) {
      await prisma.otp.delete({ where: { phoneNo } });
      throw new ApiError(400, "OTP expired");
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      throw new ApiError(429, "Maximum OTP attempts exceeded");
    }

    const isMatch =
      (phoneNo in TEST_PHONES && otp === TEST_PHONES[phoneNo]) ||
      (await bcrypt.compare(otp, record.otp));

    if (!isMatch) {
      await prisma.otp.update({
        where: { phoneNo },
        data: { attempts: { increment: 1 } },
      });
      throw new ApiError(400, "Invalid OTP");
    }

    await prisma.otp.delete({ where: { phoneNo } });

    // No user creation — provider must already exist
    const user = await prisma.user.findUnique({ where: { phoneNo } });

    if (!user || user.isDeleted || !user.isActive || user.role !== Role.PROVIDER) {
      throw new ApiError(403, "Provider account not found");
    }

    const tokens = await this.generateAuthTokens(user.id, user.phoneNo, user.role);

    return { user, tokens };
  }
}
