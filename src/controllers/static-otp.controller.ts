import { NextFunction, Response } from 'express';
import type { AuthRequest } from '@/middlewares/auth.middleware';
import { StaticOtpService } from '@/services/static-otp.service';
import { ApiResponse } from '@/utils/apiResponse';
import type { CreateStaticOtpBody, UpdateStaticOtpBody } from '@/types/static-otp.types';

export class StaticOtpController {
  static async getAll(_req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const staticOtps = await StaticOtpService.findAll();
      return ApiResponse.success(res, 200, 'Static OTPs fetched successfully', { staticOtps });
    } catch (error) {
      next(error);
    }
  }

  static async create(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { phoneNo, otp, label, isActive } = (req.body ?? {}) as CreateStaticOtpBody;
      const staticOtp = await StaticOtpService.create({ phoneNo, otp, label, isActive });
      return ApiResponse.success(res, 201, 'Static OTP created successfully', { staticOtp });
    } catch (error) {
      next(error);
    }
  }

  static async update(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { phoneNo, otp, label, isActive } = (req.body ?? {}) as UpdateStaticOtpBody;
      const staticOtp = await StaticOtpService.update({ id: req.params.id as string, phoneNo, otp, label, isActive });
      return ApiResponse.success(res, 200, 'Static OTP updated successfully', { staticOtp });
    } catch (error) {
      next(error);
    }
  }

  static async remove(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      await StaticOtpService.remove(req.params.id as string);
      return ApiResponse.success(res, 200, 'Static OTP deleted successfully', null);
    } catch (error) {
      next(error);
    }
  }
}
