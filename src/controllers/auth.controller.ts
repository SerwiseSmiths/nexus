import { Request, Response, NextFunction } from "express";
import { AuthService } from "../services/auth.service";
import { NotificationService } from "@/services/notification.service";
import type { AppContextRequest } from "@/types/appContext";
import { Role } from "@prisma/client";
import { ApiResponse } from "../utils/apiResponse";
import { isValidPhoneNo, isValidOtp } from "../utils/validators";

export class AuthController {
  static async requestOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const { phoneNo } = req.body;
      if (!phoneNo) {
        return ApiResponse.error(res, 400, "Phone number is required");
      }
      if (!isValidPhoneNo(phoneNo)) {
        return ApiResponse.error(res, 400, "Please enter a valid 10-digit phone number");
      }

      await AuthService.generateOtp(phoneNo);
      return ApiResponse.success(res, 200, "OTP sent successfully");
    } catch (error: any) {
      next(error);
    }
  }

  static async verifyOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const { phoneNo, otp, role } = req.body;
      if (!phoneNo || !otp) {
        return ApiResponse.error(res, 400, "Phone number and OTP are required");
      }
      if (!isValidPhoneNo(phoneNo)) {
        return ApiResponse.error(res, 400, "Please enter a valid 10-digit phone number");
      }
      if (!isValidOtp(otp)) {
        return ApiResponse.error(res, 400, "Please enter a valid 6-digit OTP");
      }
      // Public endpoint: it only ever signs up customers. Providers and admins are added by an admin.
      if (role != null && role !== Role.CUSTOMER) {
        return ApiResponse.error(res, 400, "Invalid role");
      }

      const result = await AuthService.verifyOtp(phoneNo, otp);
      return ApiResponse.success(res, 200, "Login successful", result);
    } catch (error: any) {
      next(error);
    }
  }

  static async refreshToken(req: Request, res: Response, next: NextFunction) {
    try {
      const { refreshToken } = req.body;
      if (!refreshToken) {
        return ApiResponse.error(res, 400, "Refresh token is required");
      }

      const result = await AuthService.refreshAccessToken(refreshToken);
      return ApiResponse.success(res, 200, "Token refreshed successfully", result);
    } catch (error: any) {
      next(error);
    }
  }

  static async logout(req: AppContextRequest, res: Response, next: NextFunction) {
    try {
      const { refreshToken } = req.body;
      if (refreshToken) {
        // Clears only the device token of the app being logged out of
        // (from x-app-id), not the user's tokens in the other app.
        await AuthService.logout(refreshToken, NotificationService.deviceAppForContext(req.appContext));
      }
      return ApiResponse.success(res, 200, "Logged out successfully");
    } catch (error: any) {
      next(error);
    }
  }

  // ── Provider (Radix) auth ─────────────────────────────────────────────────

  static async providerRequestOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const { phoneNo } = req.body;
      if (!phoneNo) {
        return ApiResponse.error(res, 400, "Phone number is required");
      }
      if (!isValidPhoneNo(phoneNo)) {
        return ApiResponse.error(res, 400, "Please enter a valid 10-digit phone number");
      }

      await AuthService.providerRequestOtp(phoneNo);
      return ApiResponse.success(res, 200, "OTP sent successfully");
    } catch (error: unknown) {
      next(error);
    }
  }

  static async providerVerifyOtp(req: Request, res: Response, next: NextFunction) {
    try {
      const { phoneNo, otp } = req.body;
      if (!phoneNo || !otp) {
        return ApiResponse.error(res, 400, "Phone number and OTP are required");
      }
      if (!isValidPhoneNo(phoneNo)) {
        return ApiResponse.error(res, 400, "Please enter a valid 10-digit phone number");
      }
      if (!isValidOtp(otp)) {
        return ApiResponse.error(res, 400, "Please enter a valid 6-digit OTP");
      }

      const result = await AuthService.providerVerifyOtp(phoneNo, otp);
      return ApiResponse.success(res, 200, "Login successful", result);
    } catch (error: unknown) {
      next(error);
    }
  }
}
