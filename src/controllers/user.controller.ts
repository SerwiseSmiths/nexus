import { Response, NextFunction } from 'express';
import { AddressArchiveReason, DeviceType, Role } from '@prisma/client';
import { AuthRequest } from '@/middlewares/auth.middleware';
import { UserService } from '@/services/user.service';
import { AddressService } from '@/services/address.service';
import { BankService } from '@/services/bank.service';
import { RealtimeService } from '@/services/realtime.service';
import { ApiResponse } from '@/utils/apiResponse';
import { createAddressSchema, isValidPhoneNo, moveAddressSchema, updateAddressSchema } from '@/utils/validators';
import type {
  UploadAvatarBody,
  UpdateProfileBody,
  UpdateSkillsBody,
  CreateProviderBody,
  UpdateProviderBody,
  CreateCustomerBody,
  UpdateCustomerBody,
  BankAccountInput,
} from '@/types/user.types';

interface UpdateEmailBody { email: string; }

export class UserController {
  static async uploadAvatar(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { base64, mimeType } = req.body as UploadAvatarBody;
      if (!base64 || !mimeType) {
        return ApiResponse.error(res, 400, 'base64 and mimeType are required');
      }

      const avatarUrl = await UserService.uploadAvatar({
        base64,
        mimeType,
        userId: req.user!.id,
      });

      return ApiResponse.success(res, 200, 'Avatar uploaded successfully', { avatarUrl });
    } catch (error) {
      next(error);
    }
  }

  static async updateProfile(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { firstName, lastName, avatarUrl } = req.body as UpdateProfileBody;

      const user = await UserService.updateProfile({
        userId: req.user!.id,
        firstName,
        lastName,
        avatarUrl,
      });

      return ApiResponse.success(res, 200, 'Profile updated successfully', { user });
    } catch (error) {
      next(error);
    }
  }

  static async updateEmail(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { email } = req.body as UpdateEmailBody;
      const user = await UserService.updateEmail({ userId: req.user!.id, email });
      return ApiResponse.success(res, 200, 'Email updated successfully', { user });
    } catch (error) {
      next(error);
    }
  }

  static async getProfile(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const user = await UserService.getProfile(req.user!.id);
      return ApiResponse.success(res, 200, 'Profile fetched successfully', { user });
    } catch (error) {
      next(error);
    }
  }

  static async getSelf(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const flags = {
        address: req.query.address === 'true',
      };
      const user = await UserService.getSelf(req.user!.id, flags);
      return ApiResponse.success(res, 200, 'User fetched successfully', { user });
    } catch (error) {
      next(error);
    }
  }

  static async listProviders(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const search = req.query.search as string | undefined;
      const deviceType = req.query.deviceType as DeviceType | undefined;

      if (req.query.withStats === 'true') {
        const providers = await UserService.listProvidersWithStats(search);
        return ApiResponse.success(res, 200, 'Providers fetched successfully', { providers });
      }

      const providers = await UserService.listProviders(search, deviceType);
      return ApiResponse.success(res, 200, 'Providers fetched successfully', { providers });
    } catch (error) {
      next(error);
    }
  }

  static async getProvider(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const provider = await UserService.getProviderById(req.params.id as string);
      return ApiResponse.success(res, 200, 'Provider fetched successfully', { provider });
    } catch (error) {
      next(error);
    }
  }

  static async lookupPhone(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { phoneNo } = req.query;
      if (!isValidPhoneNo(phoneNo)) {
        return ApiResponse.error(res, 400, 'Please enter a valid 10-digit phone number');
      }

      const account = await UserService.lookupPhone(phoneNo);
      return ApiResponse.success(res, 200, 'Phone number checked successfully', { account });
    } catch (error) {
      next(error);
    }
  }

  static async createProvider(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const body = req.body as CreateProviderBody;
      const provider = await UserService.createProvider(body);
      return ApiResponse.success(res, 201, 'Provider created successfully', { provider });
    } catch (error) {
      next(error);
    }
  }

  static async updateProvider(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const body = req.body as UpdateProviderBody;
      const provider = await UserService.updateProvider({ providerId: req.params.id as string, ...body });
      // Admin edit from watchtower — push it to the provider's radix app live.
      void RealtimeService.emitProviderProfileUpdated(req.params.id as string);
      if (body.bankAccount !== undefined) {
        void RealtimeService.emitProviderBankUpdated(req.params.id as string);
      }
      return ApiResponse.success(res, 200, 'Provider updated successfully', { provider });
    } catch (error) {
      next(error);
    }
  }

  static async deleteProvider(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      await UserService.deleteAccount({ userId: req.params.id as string, role: Role.PROVIDER, actorId: req.user!.id });
      return ApiResponse.success(res, 200, 'Provider deleted successfully', null);
    } catch (error) {
      next(error);
    }
  }

  static async updateSkills(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { deviceTypes } = req.body as UpdateSkillsBody;
      if (!Array.isArray(deviceTypes)) {
        return ApiResponse.error(res, 400, 'deviceTypes must be an array of device types');
      }

      const user = await UserService.updateSkills({ userId: req.user!.id, deviceTypes });
      return ApiResponse.success(res, 200, 'Skills updated successfully', { user });
    } catch (error) {
      next(error);
    }
  }

  static async updateProviderSkills(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { deviceTypes } = req.body as UpdateSkillsBody;
      if (!Array.isArray(deviceTypes)) {
        return ApiResponse.error(res, 400, 'deviceTypes must be an array of device types');
      }

      const user = await UserService.updateSkills({ userId: req.params.id as string, deviceTypes });
      void RealtimeService.emitProviderProfileUpdated(req.params.id as string);
      return ApiResponse.success(res, 200, 'Provider skills updated successfully', { user });
    } catch (error) {
      next(error);
    }
  }

  // ─── Bank account (self-service + admin approval) ─────────────────────────

  static async getMyBankAccount(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const result = await BankService.getForUser(req.user!.id);
      return ApiResponse.success(res, 200, 'Bank account fetched successfully', result);
    } catch (error) {
      next(error);
    }
  }

  static async upsertMyBankAccount(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const { bankName, accountNumber, ifscCode, accountHolderName } = req.body as BankAccountInput;
      if (!bankName?.trim() || !accountNumber?.trim() || !ifscCode?.trim() || !accountHolderName?.trim()) {
        return ApiResponse.error(res, 400, 'bankName, accountNumber, ifscCode, and accountHolderName are required');
      }

      const bankAccount = await BankService.upsertForUser(
        req.user!.id,
        { bankName, accountNumber, ifscCode, accountHolderName },
        { enforceLock: true },
      );
      return ApiResponse.success(res, 200, 'Bank account updated successfully', { bankAccount });
    } catch (error) {
      next(error);
    }
  }

  static async approveProviderBankAccount(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const bankAccount = await BankService.approve(req.params.id as string);
      void RealtimeService.emitProviderBankUpdated(req.params.id as string);
      return ApiResponse.success(res, 200, 'Bank account approved successfully', { bankAccount });
    } catch (error) {
      next(error);
    }
  }

  // ─── Customer management (admin) ───────────────────────────────────────────

  static async createCustomer(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const body = req.body as CreateCustomerBody;
      const customer = await UserService.createCustomer(body);
      return ApiResponse.success(res, 201, 'Customer created successfully', { customer });
    } catch (error) {
      next(error);
    }
  }

  static async listCustomers(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const search = req.query.search as string | undefined;
      const customers = await UserService.listCustomersWithStats(search);
      return ApiResponse.success(res, 200, 'Customers fetched successfully', { customers });
    } catch (error) {
      next(error);
    }
  }

  static async getCustomer(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const customer = await UserService.getCustomerById(req.params.id as string);
      return ApiResponse.success(res, 200, 'Customer fetched successfully', { customer });
    } catch (error) {
      next(error);
    }
  }

  static async updateCustomer(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const body = req.body as UpdateCustomerBody;
      const customer = await UserService.updateCustomer({ customerId: req.params.id as string, ...body });
      return ApiResponse.success(res, 200, 'Customer updated successfully', { customer });
    } catch (error) {
      next(error);
    }
  }

  static async deleteCustomer(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      await UserService.deleteAccount({ userId: req.params.id as string, role: Role.CUSTOMER, actorId: req.user!.id });
      return ApiResponse.success(res, 200, 'Customer deleted successfully', null);
    } catch (error) {
      next(error);
    }
  }

  static async createCustomerAddress(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = createAddressSchema.safeParse(req.body);
      if (!parsed.success) return ApiResponse.error(res, 400, parsed.error.issues[0].message);

      const address = await AddressService.create(req.params.id as string, parsed.data);
      return ApiResponse.success(res, 201, 'Address created successfully', { address });
    } catch (error) {
      next(error);
    }
  }

  static async updateCustomerAddress(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = updateAddressSchema.safeParse(req.body);
      if (!parsed.success) return ApiResponse.error(res, 400, parsed.error.issues[0].message);

      const address = await AddressService.update(req.params.addressId as string, req.params.id as string, parsed.data);
      if (!address) return ApiResponse.error(res, 404, 'Address not found');

      return ApiResponse.success(res, 200, 'Address updated successfully', { address });
    } catch (error) {
      next(error);
    }
  }

  static async archiveCustomerAddress(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const address = await AddressService.delete(
        req.params.addressId as string,
        req.params.id as string,
        AddressArchiveReason.ARCHIVED,
      );
      if (!address) return ApiResponse.error(res, 404, 'Address not found');

      return ApiResponse.success(res, 200, 'Address archived successfully', { address });
    } catch (error) {
      next(error);
    }
  }

  static async restoreCustomerAddress(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const address = await AddressService.restore(req.params.addressId as string, req.params.id as string, {
        asAdmin: true,
      });
      if (!address) return ApiResponse.error(res, 404, 'Address not found');

      return ApiResponse.success(res, 200, 'Address restored successfully', { address });
    } catch (error) {
      next(error);
    }
  }

  /** Move house for a customer: devices from addressId to body.toAddressId. */
  static async moveCustomerAddress(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = moveAddressSchema.safeParse(req.body);
      if (!parsed.success) return ApiResponse.error(res, 400, parsed.error.issues[0].message);

      const result = await AddressService.moveHouse({
        userId:        req.params.id as string,
        fromAddressId: req.params.addressId as string,
        toAddressId:   parsed.data.toAddressId,
        deviceIds:     parsed.data.deviceIds,
        archiveOld:    parsed.data.archiveOld ?? true,
        note:          parsed.data.note,
        actorId:       req.user!.id,
        actorRole:     req.user!.role,
      });
      return ApiResponse.success(res, 200, 'Moved successfully', result);
    } catch (error) {
      next(error);
    }
  }

  static async getCustomerAddressTransfers(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const transfers = await AddressService.getTransfersByUser(req.params.id as string);
      return ApiResponse.success(res, 200, 'Moves fetched successfully', { transfers });
    } catch (error) {
      next(error);
    }
  }
}
