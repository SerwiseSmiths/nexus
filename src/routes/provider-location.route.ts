import { Router } from 'express';
import { ProviderLocationController } from '@/controllers/provider-location.controller';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: ProviderLocation
 *   description: Location of on-duty providers, uploaded by radix's native Android service
 */

/**
 * @swagger
 * /provider-location/points:
 *   post:
 *     summary: Upload location points with a location token (no session)
 *     description: >
 *       Get the token from POST /me/location/session. Points recorded outside a
 *       duty session are dropped. data.tracking = false means the provider is no
 *       longer on duty and the phone must stop sharing; nothing was stored.
 *     tags: [ProviderLocation]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [token, sentAt, points]
 *             properties:
 *               token:  { type: string }
 *               sentAt: { type: integer, description: 'Phone clock, epoch ms' }
 *               status: { type: string, enum: [GPS_OFF] }
 *               points:
 *                 type: array
 *                 maxItems: 200
 *                 items:
 *                   type: object
 *                   required: [lat, lng, recordedAt]
 *                   properties:
 *                     lat:        { type: number }
 *                     lng:        { type: number }
 *                     accuracy:   { type: number, description: metres }
 *                     recordedAt: { type: integer, description: 'Phone clock, epoch ms' }
 *     responses:
 *       200: { description: 'data: { tracking, accepted }' }
 *       400: { description: Validation error }
 *       401: { description: Token invalid or expired }
 *       503: { description: 'Location storage unavailable, keep the points and retry' }
 */
router.post('/points', ProviderLocationController.uploadPoints);

export default router;
