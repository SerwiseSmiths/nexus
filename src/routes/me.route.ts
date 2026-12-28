import { Router } from 'express';
import { UserController } from '@/controllers/user.controller';
import { AddressController } from '@/controllers/address.controller';
import { SubscriptionController } from '@/controllers/subscription.controller';
import { WalletController } from '@/controllers/wallet.controller';
import { HomeController } from '@/controllers/home.controller';
import { ProviderDutyController } from '@/controllers/provider-duty.controller';
import { ProviderLocationController } from '@/controllers/provider-location.controller';
import { auth } from '@/middlewares/auth.middleware';
import { authorize } from '@/middlewares/authorize.middleware';
import { Role } from '@prisma/client';

const router = Router();

// ─── Provider Home ─────────────────────────────────────────────────────────────

/**
 * @swagger
 * /me/home:
 *   get:
 *     summary: Get provider home screen stats (wallet balance, today's earnings, open task count)
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Home stats fetched successfully
 */
router.get('/home', auth, authorize([Role.PROVIDER]), HomeController.getProviderStats);

// ─── Self (full user + optional relations) ───────────────────────────────────

/**
 * @swagger
 * /me/self:
 *   get:
 *     summary: Get own data with optional relation flags
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: address
 *         schema:
 *           type: boolean
 *         description: Include saved addresses
 *     responses:
 *       200:
 *         description: User fetched successfully
 */
router.get('/self', auth, UserController.getSelf);

// ─── Profile ─────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /me/profile:
 *   get:
 *     summary: Get own profile
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Profile fetched successfully
 *   patch:
 *     summary: Update own profile (name + avatar)
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               firstName:
 *                 type: string
 *                 nullable: true
 *               lastName:
 *                 type: string
 *                 nullable: true
 *               avatarUrl:
 *                 type: string
 *     responses:
 *       200:
 *         description: Profile updated successfully
 */
router.get('/profile', auth, UserController.getProfile);
router.patch('/profile', auth, UserController.updateProfile);

/**
 * @swagger
 * /me/skills:
 *   patch:
 *     summary: Set the device types this provider is skilled to service
 *     description: >
 *       Providers only see complaints auto-assigned for device-type groups covering
 *       these device types. Each device type belongs to exactly one group — selecting
 *       any one device type from a group grants the whole group as a skill.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [deviceTypes]
 *             properties:
 *               deviceTypes:
 *                 type: array
 *                 items:
 *                   type: string
 *                   enum: [MASTER_PURIFIER, AIR_CONDITIONER, FRIDGE, WASHING_MACHINE, GEYSER]
 *     responses:
 *       200:
 *         description: Skills updated successfully
 */
router.patch('/skills', auth, authorize([Role.PROVIDER]), UserController.updateSkills);

// ─── Duty switch (provider) ──────────────────────────────────────────────────

/**
 * @swagger
 * /me/duty:
 *   get:
 *     summary: Get own duty status (provider)
 *     description: >
 *       Only on-duty providers are offered complaints. Inside the push hours
 *       (default 9:00-17:00 IST) that is enough; outside them the provider must
 *       also have the app open (see POST /me/heartbeat).
 *       onDutySince is the start of the current on-duty stretch (null when off).
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Duty status fetched
 *   patch:
 *     summary: Switch own duty on or off (provider)
 *     description: >
 *       On: starts receiving job offers, and is offered any waiting complaint nearby.
 *       Off: no new offers; unanswered offers are withdrawn with no penalty and go to
 *       someone else; accepted jobs stay assigned. Idempotent.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [isOnDuty]
 *             properties:
 *               isOnDuty:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Duty status updated
 *       400:
 *         description: Validation error, or the provider account is inactive
 */
router.get('/duty', auth, authorize([Role.PROVIDER]), ProviderDutyController.getMyDuty);
router.patch('/duty', auth, authorize([Role.PROVIDER]), ProviderDutyController.setMyDuty);

/**
 * @swagger
 * /me/heartbeat:
 *   post:
 *     summary: Report whether the provider app is open (provider)
 *     description: >
 *       Radix sends active=true every minute while the app is open and
 *       active=false when it goes to the background. Outside the push hours
 *       (default 9:00-17:00 IST) only on-duty providers seen within the online
 *       window (default 150 s) are offered complaints; coming online then
 *       offers them waiting complaints.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [active]
 *             properties:
 *               active:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Heartbeat recorded — returns { online, isOnDuty, withinPushHours }
 *       400:
 *         description: Validation error
 */
router.post('/heartbeat', auth, authorize([Role.PROVIDER]), ProviderDutyController.heartbeat);

// ─── Location sharing while on duty (provider) ───────────────────────────────

/**
 * @swagger
 * /me/location/session:
 *   post:
 *     summary: Get a location-only upload token (provider, on duty)
 *     description: >
 *       The token can only be used for POST /provider-location/points. Radix's
 *       native service uses it, since the app's session may not be available
 *       while the app is minimised. Valid for 7 days, but uploads are refused
 *       as soon as the provider is off duty.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: 'data: { token, intervalSeconds }' }
 *       409: { description: Provider is off duty }
 *       503: { description: Location storage is not configured }
 */
router.post('/location/session', auth, authorize([Role.PROVIDER]), ProviderLocationController.createSession);

/**
 * @swagger
 * /me/location/status:
 *   post:
 *     summary: Report why location is not being shared (provider)
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [PERMISSION_DENIED, GPS_OFF] }
 *     responses:
 *       200: { description: Status recorded }
 *       400: { description: Validation error }
 *       503: { description: Location storage unavailable }
 */
router.post('/location/status', auth, authorize([Role.PROVIDER]), ProviderLocationController.reportStatus);

/**
 * @swagger
 * /me/email:
 *   patch:
 *     summary: Update own email
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       200:
 *         description: Email updated successfully
 */
router.patch('/email', auth, UserController.updateEmail);

/**
 * @swagger
 * /me/avatar:
 *   post:
 *     summary: Upload own avatar
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [base64, mimeType]
 *             properties:
 *               base64:
 *                 type: string
 *               mimeType:
 *                 type: string
 *                 example: image/jpeg
 *     responses:
 *       200:
 *         description: Avatar uploaded successfully
 */
router.post('/avatar', auth, UserController.uploadAvatar);

// ─── Addresses ───────────────────────────────────────────────────────────────

/**
 * @swagger
 * /me/addresses:
 *   get:
 *     summary: Get own addresses
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *   post:
 *     summary: Create address
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 */
/**
 * @swagger
 * /me/active-plan:
 *   get:
 *     summary: Get the active subscription plan summary for the hero grid
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Active plan summary (hasActivePlan, planName, nextDate)
 */
router.get('/active-plan', auth, SubscriptionController.activePlanSummary);

router.get('/addresses', auth, AddressController.getAll);
router.post('/addresses', auth, AddressController.create);

/**
 * @swagger
 * /me/addresses/previous:
 *   get:
 *     summary: Get own previous addresses
 *     description: Addresses archived as MOVED or ARCHIVED, newest first. Deleted ones are not included.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Previous addresses fetched successfully }
 */
// Registered before /addresses/:id so "previous" is not read as an id.
router.get('/addresses/previous', auth, AddressController.getPrevious);

/**
 * @swagger
 * /me/addresses/transfers:
 *   get:
 *     summary: Get own move-house history
 *     description: Each move with its from/to address and the device ids that moved, newest first.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Moves fetched successfully }
 */
router.get('/addresses/transfers', auth, AddressController.getTransfers);

router.get('/addresses/:id', auth, AddressController.getOne);
router.put('/addresses/:id', auth, AddressController.update);

/**
 * @swagger
 * /me/addresses/{id}:
 *   delete:
 *     summary: Delete own address
 *     description: Soft delete (archiveReason DELETED). Not listed among previous addresses.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Address deleted successfully }
 *       404: { description: Address not found }
 *       409: { description: A service request is in progress at this address }
 */
router.delete('/addresses/:id', auth, AddressController.remove);

/**
 * @swagger
 * /me/addresses/{id}/archive:
 *   patch:
 *     summary: Archive own address
 *     description: Soft delete with archiveReason ARCHIVED; it then appears among previous addresses. Devices stay linked to it.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Address archived successfully }
 *       404: { description: Address not found }
 *       409: { description: A service request is in progress at this address }
 */
router.patch('/addresses/:id/archive', auth, AddressController.archive);

/**
 * @swagger
 * /me/addresses/{id}/restore:
 *   patch:
 *     summary: Restore one of own previous addresses
 *     description: Makes a MOVED or ARCHIVED address active again. Devices are not moved back.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Address restored successfully }
 *       404: { description: Address not found }
 */
router.patch('/addresses/:id/restore', auth, AddressController.restore);

/**
 * @swagger
 * /me/addresses/{id}/move:
 *   post:
 *     summary: Move house
 *     description: >
 *       Moves devices from this address to another of the caller's active addresses, in one transaction,
 *       and archives this address as MOVED unless archiveOld is false. Complaints are not moved.
 *     tags: [Me]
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
 *             required: [toAddressId]
 *             properties:
 *               toAddressId: { type: string }
 *               deviceIds:
 *                 type: array
 *                 items: { type: string }
 *                 description: Devices to move. Omit to move every active device at this address.
 *               archiveOld: { type: boolean, default: true }
 *               note: { type: string, maxLength: 500 }
 *     responses:
 *       200: { description: "Moved successfully: { transfer, fromAddress, toAddress }" }
 *       400: { description: Same address, a device not at this address, or nothing to move }
 *       404: { description: Address or new address not found }
 *       409: { description: A service request is in progress at this address or on a selected device }
 */
router.post('/addresses/:id/move', auth, AddressController.move);

// ─── Bank account ────────────────────────────────────────────────────────────

/**
 * @swagger
 * /me/bank-account:
 *   get:
 *     summary: Get own payout bank account details
 *     description: Returns canEdit/nextEditableAt computed from the 7-day self-service edit lock.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Bank account fetched successfully
 *   put:
 *     summary: Create or update own payout bank account details
 *     description: Rejected with 400 if the last self-service edit was within the last 7 days. Clears any prior admin approval.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [bankName, accountNumber, ifscCode, accountHolderName]
 *             properties:
 *               bankName:          { type: string }
 *               accountNumber:     { type: string }
 *               ifscCode:          { type: string }
 *               accountHolderName: { type: string }
 *     responses:
 *       200:
 *         description: Bank account updated successfully
 *       400:
 *         description: Validation error or edit lock still active
 */
router.get('/bank-account', auth, UserController.getMyBankAccount);
router.put('/bank-account', auth, authorize([Role.PROVIDER]), UserController.upsertMyBankAccount);

// ─── Wallet ───────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /me/wallet:
 *   get:
 *     summary: Get the current user's wallet
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Wallet fetched successfully
 */
router.get('/wallet', auth, WalletController.getMyWallet);

/**
 * @swagger
 * /me/wallet/transactions:
 *   get:
 *     summary: Get paginated wallet transaction history for the current user
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10 }
 *     responses:
 *       200:
 *         description: Wallet transactions fetched successfully
 */
router.get('/wallet/transactions', auth, WalletController.getHistory);

export default router;
