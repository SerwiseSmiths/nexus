import { Response, NextFunction } from 'express';
import { DutyActor } from '@prisma/client';
import { AuthRequest } from '@/middlewares/auth.middleware';
import { ProviderDutyService } from '@/services/provider-duty.service';
import { ApiResponse } from '@/utils/apiResponse';
import { describeZodError } from '@/utils/zodError';
import { HeartbeatSchema, SetDutySchema } from '@/types/provider-duty.types';

export class ProviderDutyController {
  // GET /me/duty — the provider's own switch state.
  static async getMyDuty(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const duty = await ProviderDutyService.getDuty(req.user!.id);
      return ApiResponse.success(res, 200, 'Duty status fetched', duty);
    } catch (error) {
      next(error);
    }
  }

  // PATCH /me/duty — the radix switch.
  static async setMyDuty(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = SetDutySchema.safeParse(req.body);
      if (!parsed.success) return ApiResponse.error(res, 400, describeZodError(parsed.error), parsed.error.issues);

      const duty = await ProviderDutyService.setDuty({
        providerId: req.user!.id,
        isOnDuty:   parsed.data.isOnDuty,
        actor:      DutyActor.PROVIDER,
      });
      return ApiResponse.success(res, 200, duty.isOnDuty ? 'You are on duty' : 'You are off duty', duty);
    } catch (error) {
      next(error);
    }
  }

  // POST /me/heartbeat — radix, every minute while open + once on background.
  static async heartbeat(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = HeartbeatSchema.safeParse(req.body);
      if (!parsed.success) return ApiResponse.error(res, 400, describeZodError(parsed.error), parsed.error.issues);

      const result = await ProviderDutyService.heartbeat(req.user!.id, parsed.data.active);
      return ApiResponse.success(res, 200, 'Heartbeat recorded', result);
    } catch (error) {
      next(error);
    }
  }

  // PATCH /user/providers/:id/duty — an admin switches a provider (watchtower).
  static async setProviderDuty(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = SetDutySchema.safeParse(req.body);
      if (!parsed.success) return ApiResponse.error(res, 400, describeZodError(parsed.error), parsed.error.issues);

      const duty = await ProviderDutyService.setDuty({
        providerId: req.params.id as string,
        isOnDuty:   parsed.data.isOnDuty,
        actor:      DutyActor.ADMIN,
        actorId:    req.user!.id,
      });
      return ApiResponse.success(res, 200, 'Provider duty updated', duty);
    } catch (error) {
      next(error);
    }
  }

  // GET /user/providers/:id/duty — current state + recent sessions (attendance).
  static async getProviderDuty(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const providerId = req.params.id as string;
      const daysParam = Number(req.query.days);
      const days = Number.isFinite(daysParam) && daysParam > 0 ? Math.min(daysParam, 90) : 30;

      const [duty, sessions] = await Promise.all([
        ProviderDutyService.getDuty(providerId),
        ProviderDutyService.listSessions(providerId, days),
      ]);
      return ApiResponse.success(res, 200, 'Provider duty fetched', { ...duty, sessions });
    } catch (error) {
      next(error);
    }
  }
}
