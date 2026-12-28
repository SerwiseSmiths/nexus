import { NextFunction, Request, Response } from 'express';
import { AuthRequest } from '@/middlewares/auth.middleware';
import { ProviderLocationService } from '@/services/provider-location.service';
import { ApiError, ApiResponse } from '@/utils/apiResponse';
import { describeZodError } from '@/utils/zodError';
import { ReportLocationStatusSchema, RouteQuerySchema, UploadPointsSchema } from '@/types/provider-location.types';

export class ProviderLocationController {
  // POST /me/location/session
  static async createSession(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const session = await ProviderLocationService.createSession(req.user!.id);
      return ApiResponse.success(res, 200, 'Location session created', session);
    } catch (error) {
      next(error);
    }
  }

  // POST /me/location/status
  static async reportStatus(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = ReportLocationStatusSchema.safeParse(req.body);
      if (!parsed.success) throw new ApiError(400, describeZodError(parsed.error), parsed.error.issues);

      await ProviderLocationService.reportStatus(req.user!.id, parsed.data.status);
      return ApiResponse.success(res, 200, 'Location status recorded');
    } catch (error) {
      next(error);
    }
  }

  // POST /provider-location/points — no session: the location token names the provider.
  static async uploadPoints(req: Request, res: Response, next: NextFunction) {
    try {
      const parsed = UploadPointsSchema.safeParse(req.body);
      if (!parsed.success) throw new ApiError(400, describeZodError(parsed.error), parsed.error.issues);

      const { token, ...upload } = parsed.data;
      const providerId = ProviderLocationService.verifyToken(token);
      const result = await ProviderLocationService.uploadPoints({ providerId, ...upload });
      return ApiResponse.success(res, 200, 'Location updated', result);
    } catch (error) {
      next(error);
    }
  }

  // GET /user/providers/locations
  static async listOnDuty(_req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const result = await ProviderLocationService.listOnDuty();
      return ApiResponse.success(res, 200, 'Provider locations fetched', result);
    } catch (error) {
      next(error);
    }
  }

  // GET /user/providers/:id/route?date=YYYY-MM-DD
  static async getRoute(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = RouteQuerySchema.safeParse(req.query);
      if (!parsed.success) throw new ApiError(400, describeZodError(parsed.error), parsed.error.issues);

      const route = await ProviderLocationService.getRoute(req.params.id as string, parsed.data.date);
      return ApiResponse.success(res, 200, 'Provider route fetched', route);
    } catch (error) {
      next(error);
    }
  }
}
