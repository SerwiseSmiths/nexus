import { Request, Response, NextFunction } from 'express';
import { timingSafeEqual } from 'crypto';
import { config } from '@/configs';
import { ApiError, ApiResponse } from '@/utils/apiResponse';
import { runAssignmentSweep } from '@/jobs/assignmentSweep';

// `Authorization: Bearer <CRON_SECRET>` — the header Vercel Cron sends, and
// easy to set on any external scheduler. No secret configured = endpoint off.
function assertCronAuthorized(req: Request): void {
  const secret: string | undefined = config.cronSecret;
  if (!secret) throw new ApiError(503, 'Scheduled jobs are not configured');

  const header = req.headers.authorization ?? '';
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new ApiError(401, 'Unauthorized');
  }
}

export class JobsController {
  static async assignmentSweep(req: Request, res: Response, next: NextFunction) {
    try {
      assertCronAuthorized(req);
      const result = await runAssignmentSweep();
      return ApiResponse.success(res, 200, result.skipped ? 'Sweep already running' : 'Sweep complete', result);
    } catch (error) {
      next(error);
    }
  }
}
