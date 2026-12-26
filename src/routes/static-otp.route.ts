import { Router } from 'express';
import { Role } from '@prisma/client';
import { StaticOtpController } from '@/controllers/static-otp.controller';
import { auth } from '@/middlewares/auth.middleware';
import { authorize } from '@/middlewares/authorize.middleware';

const router = Router();

/**
 * @swagger
 * tags:
 *   name: StaticOtp
 *   description: >
 *     Phone numbers that log in with a fixed OTP instead of an SMS (serwise,
 *     radix and the website). Managed from watchtower.
 */

/**
 * @swagger
 * /static-otps:
 *   get:
 *     summary: List static OTPs (ADMIN)
 *     tags: [StaticOtp]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Static OTPs fetched }
 *   post:
 *     summary: Give a phone number a static OTP (ADMIN)
 *     tags: [StaticOtp]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [phoneNo, otp]
 *             properties:
 *               phoneNo:  { type: string, example: "9112345678" }
 *               otp:      { type: string, example: "123456" }
 *               label:    { type: string, example: "Play Store review" }
 *               isActive: { type: boolean, default: true }
 *     responses:
 *       201: { description: Static OTP created }
 *       400: { description: Invalid phone number or OTP }
 *       409: { description: The number already has a static OTP }
 */
router.get('/', auth, authorize([Role.ADMIN]), StaticOtpController.getAll);
router.post('/', auth, authorize([Role.ADMIN]), StaticOtpController.create);

/**
 * @swagger
 * /static-otps/{id}:
 *   patch:
 *     summary: Change the number, OTP, label or active state (ADMIN)
 *     tags: [StaticOtp]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               phoneNo:  { type: string }
 *               otp:      { type: string }
 *               label:    { type: string, nullable: true }
 *               isActive: { type: boolean }
 *     responses:
 *       200: { description: Static OTP updated }
 *       404: { description: Static OTP not found }
 *       409: { description: The number already has a static OTP }
 *   delete:
 *     summary: Remove a static OTP; the number goes back to real SMS (ADMIN)
 *     tags: [StaticOtp]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Static OTP deleted }
 *       404: { description: Static OTP not found }
 */
router.patch('/:id', auth, authorize([Role.ADMIN]), StaticOtpController.update);
router.delete('/:id', auth, authorize([Role.ADMIN]), StaticOtpController.remove);

export default router;
