import { Router } from 'express';
import { Role } from '@prisma/client';
import { UserController } from '@/controllers/user.controller';
import { ProviderDutyController } from '@/controllers/provider-duty.controller';
import { ProviderLocationController } from '@/controllers/provider-location.controller';
import { auth } from '@/middlewares/auth.middleware';
import { authorize } from '@/middlewares/authorize.middleware';

const router = Router();

/**
 * @swagger
 * /user/avatar:
 *   post:
 *     summary: Upload user avatar to Cloudinary
 *     tags: [User]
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
 *                 description: Base64-encoded image data (without data URI prefix)
 *               mimeType:
 *                 type: string
 *                 example: image/jpeg
 *     responses:
 *       200:
 *         description: Avatar uploaded successfully
 */
router.post('/avatar', auth, UserController.uploadAvatar);

/**
 * @swagger
 * /user/profile:
 *   patch:
 *     summary: Update user profile
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [firstName, lastName]
 *             properties:
 *               firstName:
 *                 type: string
 *               lastName:
 *                 type: string
 *               avatarUrl:
 *                 type: string
 *     responses:
 *       200:
 *         description: Profile updated successfully
 *   get:
 *     summary: Get current user profile
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Profile fetched successfully
 */
router.patch('/profile', auth, UserController.updateProfile);
router.get('/profile', auth, UserController.getProfile);

/**
 * @swagger
 * /user/email:
 *   patch:
 *     summary: Update user email
 *     tags: [User]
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
 * /user/providers:
 *   get:
 *     summary: List active providers (ADMIN)
 *     description: Used to populate a provider picker, e.g. when reassigning a complaint.
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Filter by name or phone number
 *       - in: query
 *         name: deviceType
 *         schema:
 *           type: string
 *           enum: [MASTER_PURIFIER, AIR_CONDITIONER, FRIDGE, WASHING_MACHINE, GEYSER]
 *         description: Only return providers whose skill groups cover this device type
 *       - in: query
 *         name: withStats
 *         schema: { type: boolean }
 *         description: Return full provider detail + stats (complaintSuccess, overdue, walletBalance) instead of the lightweight picker shape. Ignores isActive/deviceType filters.
 *     responses:
 *       200: { description: Providers fetched }
 *   post:
 *     summary: Create a provider account directly (ADMIN)
 *     description: Admin-created provider — active immediately, no OTP verification (unlike self-service signup).
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [firstName, lastName, phoneNo]
 *             properties:
 *               firstName: { type: string }
 *               lastName:  { type: string }
 *               phoneNo:   { type: string }
 *               email:     { type: string }
 *               deviceTypes:
 *                 type: array
 *                 items: { type: string, enum: [MASTER_PURIFIER, AIR_CONDITIONER, FRIDGE, WASHING_MACHINE, GEYSER] }
 *                 description: Resolved to their covering device-type groups, which become this provider's skills.
 *               currentAddress: { type: object }
 *               aadharAddress:  { type: object }
 *               adminNotes:     { type: string }
 *               providerTierId: { type: string, nullable: true, description: "id of a provider tier from GET /provider-tiers" }
 *               imageBase64:    { type: string }
 *               imageMimeType:  { type: string }
 *               convertCustomerId: { type: string, description: "Turn this existing customer (who must own phoneNo) into the provider, keeping their account and history, instead of creating a new account" }
 *     responses:
 *       201: { description: Provider created successfully }
 *       409: { description: "Phone number or email already in use, or the customer can't be converted (open bookings or an active plan)" }
 */
router.get('/providers', auth, authorize([Role.ADMIN]), UserController.listProviders);
router.post('/providers', auth, authorize([Role.ADMIN]), UserController.createProvider);

/**
 * @swagger
 * /user/phone-lookup:
 *   get:
 *     summary: Find the account that holds a phone number (ADMIN)
 *     description: >
 *       Used when adding a provider. For a customer, conversionBlockers lists
 *       what stops them being converted (empty when they can be).
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: phoneNo
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: "data.account is the account, or null when the number is free" }
 *       400: { description: Invalid phone number }
 */
router.get('/phone-lookup', auth, authorize([Role.ADMIN]), UserController.lookupPhone);

/**
 * @swagger
 * /user/providers/locations:
 *   get:
 *     summary: Latest location of every on-duty provider (ADMIN)
 *     description: status is null when the provider has never reported a location.
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: 'data: { providers, staleAfterSeconds }' }
 *       503: { description: Location storage unavailable }
 */
// Registered before /providers/:id so "locations" is not read as an id.
router.get('/providers/locations', auth, authorize([Role.ADMIN]), ProviderLocationController.listOnDuty);

/**
 * @swagger
 * /user/providers/{id}/route:
 *   get:
 *     summary: A provider's route on one IST day (ADMIN)
 *     description: Kept for 30 days.
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *       - { in: query, name: date, schema: { type: string, format: date }, description: 'IST day, default today' }
 *     responses:
 *       200: { description: 'data: { date, points }' }
 *       400: { description: Invalid date }
 *       404: { description: Provider not found }
 *       503: { description: Location storage unavailable }
 */
router.get('/providers/:id/route', auth, authorize([Role.ADMIN]), ProviderLocationController.getRoute);

/**
 * @swagger
 * /user/providers/{id}:
 *   get:
 *     summary: Get a single provider's full detail + stats (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Provider fetched successfully }
 *       404: { description: Provider not found }
 *   patch:
 *     summary: Update a provider (ADMIN)
 *     tags: [User]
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
 *     responses:
 *       200: { description: Provider updated successfully }
 *   delete:
 *     summary: Soft-delete a provider and release their phone number and email (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Provider deleted successfully }
 *       404: { description: Provider not found }
 *       409: { description: They still have an open ticket or an unpaid payout request }
 */
router.get('/providers/:id', auth, authorize([Role.ADMIN]), UserController.getProvider);
router.patch('/providers/:id', auth, authorize([Role.ADMIN]), UserController.updateProvider);
router.delete('/providers/:id', auth, authorize([Role.ADMIN]), UserController.deleteProvider);

/**
 * @swagger
 * /user/providers/{id}/bank-account/approve:
 *   patch:
 *     summary: Approve a provider's payout bank account details (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Bank account approved successfully }
 *       404: { description: Provider has no bank details to approve }
 */
router.patch('/providers/:id/bank-account/approve', auth, authorize([Role.ADMIN]), UserController.approveProviderBankAccount);

/**
 * @swagger
 * /user/providers/{id}/duty:
 *   get:
 *     summary: A provider's duty status and recent duty sessions (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: days
 *         schema: { type: integer, default: 30, maximum: 90 }
 *         description: How far back to list duty sessions
 *     responses:
 *       200: { description: Duty status and sessions }
 *       404: { description: Provider not found }
 *   patch:
 *     summary: Switch a provider on or off duty (ADMIN)
 *     description: Same effect as the provider's own switch; recorded with the admin as actor.
 *     tags: [User]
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
 *             required: [isOnDuty]
 *             properties:
 *               isOnDuty: { type: boolean }
 *     responses:
 *       200: { description: Provider duty updated }
 *       400: { description: Validation error, or the provider is inactive }
 *       404: { description: Provider not found }
 */
router.get('/providers/:id/duty', auth, authorize([Role.ADMIN]), ProviderDutyController.getProviderDuty);
router.patch('/providers/:id/duty', auth, authorize([Role.ADMIN]), ProviderDutyController.setProviderDuty);

/**
 * @swagger
 * /user/{id}/skills:
 *   patch:
 *     summary: Set a provider's skills (ADMIN)
 *     description: >
 *       Used by Watchtower to configure which device types a provider can be
 *       auto-assigned complaints for. Each device type resolves to its covering
 *       device-type group, so selecting one device type from a group grants the
 *       whole group as a skill.
 *     tags: [User]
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
 *             required: [deviceTypes]
 *             properties:
 *               deviceTypes:
 *                 type: array
 *                 items:
 *                   type: string
 *                   enum: [MASTER_PURIFIER, AIR_CONDITIONER, FRIDGE, WASHING_MACHINE, GEYSER]
 *     responses:
 *       200: { description: Provider skills updated successfully }
 */
router.patch('/:id/skills', auth, authorize([Role.ADMIN]), UserController.updateProviderSkills);

/**
 * @swagger
 * /user/customers:
 *   get:
 *     summary: List customers with stats (ADMIN)
 *     description: pinCode/location come from the first non-archived address added; walletBalance and connectedSince (createdAt) come from the user record.
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Filter by name, phone number, or pin code
 *     responses:
 *       200: { description: Customers fetched }
 *   post:
 *     summary: Create a customer account directly (ADMIN)
 *     description: Admin-created customer — active immediately, no OTP verification (unlike self-service signup).
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [firstName, lastName, phoneNo]
 *             properties:
 *               firstName: { type: string }
 *               lastName:  { type: string }
 *               phoneNo:   { type: string }
 *               email:     { type: string }
 *     responses:
 *       201: { description: Customer created successfully }
 *       409: { description: Phone number or email already in use }
 */
router.get('/customers', auth, authorize([Role.ADMIN]), UserController.listCustomers);
router.post('/customers', auth, authorize([Role.ADMIN]), UserController.createCustomer);

/**
 * @swagger
 * /user/customers/{id}:
 *   get:
 *     summary: Get a single customer's full detail, including archived addresses (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Customer fetched successfully }
 *       404: { description: Customer not found }
 *   patch:
 *     summary: Update a customer's basic details (ADMIN)
 *     tags: [User]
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
 *               firstName: { type: string }
 *               lastName:  { type: string }
 *               phoneNo:   { type: string }
 *               email:     { type: string }
 *               imageBase64:   { type: string, description: New profile picture }
 *               imageMimeType: { type: string, example: image/jpeg }
 *     responses:
 *       200: { description: Customer updated successfully }
 *   delete:
 *     summary: Soft-delete a customer and release their phone number and email (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Customer deleted successfully }
 *       404: { description: Customer not found }
 *       409: { description: They still have an open ticket or an unpaid payout request }
 */
router.get('/customers/:id', auth, authorize([Role.ADMIN]), UserController.getCustomer);
router.patch('/customers/:id', auth, authorize([Role.ADMIN]), UserController.updateCustomer);
router.delete('/customers/:id', auth, authorize([Role.ADMIN]), UserController.deleteCustomer);

/**
 * @swagger
 * /user/customers/{id}/addresses:
 *   post:
 *     summary: Add an address for a customer (ADMIN)
 *     tags: [User]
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
 *             required: [houseNo, societyName]
 *             properties:
 *               title:          { type: string, example: Home }
 *               houseNo:        { type: string }
 *               societyName:    { type: string }
 *               addressLineOne: { type: string }
 *               addressLineTwo: { type: string }
 *               area:           { type: string }
 *               pinCode:        { type: string }
 *               city:           { type: string }
 *               state:          { type: string }
 *               country:        { type: string }
 *     responses:
 *       201: { description: Address created successfully }
 */
router.post('/customers/:id/addresses', auth, authorize([Role.ADMIN]), UserController.createCustomerAddress);

/**
 * @swagger
 * /user/customers/{id}/addresses/{addressId}:
 *   patch:
 *     summary: Update a customer's address (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: addressId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Address updated successfully }
 *       404: { description: Address not found }
 */
router.patch('/customers/:id/addresses/:addressId', auth, authorize([Role.ADMIN]), UserController.updateCustomerAddress);

/**
 * @swagger
 * /user/customers/{id}/addresses/{addressId}/archive:
 *   patch:
 *     summary: Archive a customer's address — soft-delete (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: addressId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Address archived successfully }
 *       404: { description: Address not found }
 *       409: { description: A service request is in progress at this address }
 */
router.patch('/customers/:id/addresses/:addressId/archive', auth, authorize([Role.ADMIN]), UserController.archiveCustomerAddress);

/**
 * @swagger
 * /user/customers/{id}/addresses/{addressId}/restore:
 *   patch:
 *     summary: Restore an archived customer address (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: addressId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Address restored successfully }
 *       404: { description: Address not found }
 */
router.patch('/customers/:id/addresses/:addressId/restore', auth, authorize([Role.ADMIN]), UserController.restoreCustomerAddress);

/**
 * @swagger
 * /user/customers/{id}/addresses/{addressId}/move:
 *   post:
 *     summary: Move house for a customer (ADMIN)
 *     description: >
 *       Moves the customer's devices from addressId to another of their active addresses, in one
 *       transaction, and archives addressId as MOVED unless archiveOld is false. Complaints are not moved.
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *       - in: path
 *         name: addressId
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
 *                 description: Devices to move. Omit to move every active device at addressId.
 *               archiveOld: { type: boolean, default: true }
 *               note: { type: string, maxLength: 500 }
 *     responses:
 *       200: { description: "Moved successfully: { transfer, fromAddress, toAddress }" }
 *       400: { description: Same address, a device not at this address, or nothing to move }
 *       404: { description: Address or new address not found }
 *       409: { description: A service request is in progress at this address or on a selected device }
 */
router.post('/customers/:id/addresses/:addressId/move', auth, authorize([Role.ADMIN]), UserController.moveCustomerAddress);

/**
 * @swagger
 * /user/customers/{id}/address-transfers:
 *   get:
 *     summary: A customer's move-house history (ADMIN)
 *     tags: [User]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: Moves fetched successfully }
 */
router.get('/customers/:id/address-transfers', auth, authorize([Role.ADMIN]), UserController.getCustomerAddressTransfers);

export default router;
