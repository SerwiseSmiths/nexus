import { Router } from 'express';
import { JobsController } from '@/controllers/jobs.controller';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Jobs
 *   description: Scheduled background jobs, called by a scheduler (not by apps)
 */

/**
 * @swagger
 * /jobs/assignment-sweep:
 *   post:
 *     summary: Run the complaint-assignment sweep once
 *     description: >
 *       Expires job offers nobody answered before their deadline, counts each as a missed
 *       offer (enough in a row switches the provider off duty), then offers every
 *       unassigned complaint to the next eligible provider. Call it every minute.
 *       Authenticated with `Authorization: Bearer <CRON_SECRET>` (not a user token).
 *       GET is accepted too, for Vercel Cron.
 *     tags: [Jobs]
 *     responses:
 *       200:
 *         description: Sweep ran (or was already running on this instance)
 *       401:
 *         description: Missing or wrong secret
 *       503:
 *         description: CRON_SECRET is not configured
 */
router.post('/assignment-sweep', JobsController.assignmentSweep);
router.get('/assignment-sweep', JobsController.assignmentSweep);

export default router;
