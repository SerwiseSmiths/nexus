import { Response, NextFunction, Request } from "express";
import { AuthRequest } from "../middlewares/auth.middleware";
import { AddressService } from "../services/address.service";
import { autocompleteAddress, placeDetails, reverseGeocodeAddress } from "../services/geocode.service";
import { ApiResponse } from "../utils/apiResponse";
import { AddressArchiveReason } from "@prisma/client";
import { createAddressSchema, latitudeSchema, longitudeSchema, moveAddressSchema, updateAddressSchema } from "@/utils/validators";

export class AddressController {
  static async reverseGeocode(req: Request, res: Response, next: NextFunction) {
    try {
      const lat = parseFloat(req.query.lat as string);
      const lng = parseFloat(req.query.lng as string);
      if (isNaN(lat) || isNaN(lng)) {
        return ApiResponse.error(res, 400, "lat and lng are required");
      }
      const prediction = await reverseGeocodeAddress(lat, lng);
      return ApiResponse.success(res, 200, "Reverse geocode successful", { prediction });
    } catch (error) {
      next(error);
    }
  }

  static async placeDetails(req: Request, res: Response, next: NextFunction) {
    try {
      const placeId = req.query.placeId as string;
      if (!placeId) {
        return ApiResponse.error(res, 400, "placeId is required");
      }
      const prediction = await placeDetails(placeId);
      return ApiResponse.success(res, 200, "Place details fetched", { prediction });
    } catch (error) {
      next(error);
    }
  }

  static async autocomplete(req: Request, res: Response, next: NextFunction) {
    try {
      const input = req.query.input as string;
      if (!input || input.trim().length < 3) {
        return ApiResponse.success(res, 200, "Too short", { predictions: [] });
      }
      // Optional: rank results around the caller's map position
      const lat = latitudeSchema.safeParse(req.query.lat);
      const lng = longitudeSchema.safeParse(req.query.lng);
      const near =
        lat.success && lng.success && lat.data !== undefined && lng.data !== undefined
          ? { lat: lat.data, lng: lng.data }
          : undefined;
      const predictions = await autocompleteAddress(input.trim(), near);
      return ApiResponse.success(res, 200, "Predictions fetched", { predictions });
    } catch (error) {
      next(error);
    }
  }

  static async create(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = createAddressSchema.safeParse(req.body);
      if (!parsed.success) {
        return ApiResponse.error(res, 400, parsed.error.issues[0].message);
      }

      const address = await AddressService.create(req.user!.id, parsed.data);
      return ApiResponse.success(res, 201, "Address created successfully", { address });
    } catch (error) {
      next(error);
    }
  }

  static async getAll(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const addresses = await AddressService.getAllByUser(req.user!.id);
      return ApiResponse.success(res, 200, "Addresses fetched successfully", { addresses });
    } catch (error) {
      next(error);
    }
  }

  static async getOne(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const address = await AddressService.getById(id, req.user!.id);
      if (!address) {
        return ApiResponse.error(res, 404, "Address not found");
      }
      return ApiResponse.success(res, 200, "Address fetched successfully", { address });
    } catch (error) {
      next(error);
    }
  }

  static async update(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = updateAddressSchema.safeParse(req.body);
      if (!parsed.success) {
        return ApiResponse.error(res, 400, parsed.error.issues[0].message);
      }

      const id = req.params.id as string;
      const address = await AddressService.update(id, req.user!.id, parsed.data);
      if (!address) {
        return ApiResponse.error(res, 404, "Address not found");
      }
      return ApiResponse.success(res, 200, "Address updated successfully", { address });
    } catch (error) {
      next(error);
    }
  }

  /** The customer's old homes (archived as MOVED or ARCHIVED). */
  static async getPrevious(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const addresses = await AddressService.getPreviousByUser(req.user!.id);
      return ApiResponse.success(res, 200, "Previous addresses fetched successfully", { addresses });
    } catch (error) {
      next(error);
    }
  }

  static async archive(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const address = await AddressService.delete(req.params.id as string, req.user!.id, AddressArchiveReason.ARCHIVED);
      if (!address) {
        return ApiResponse.error(res, 404, "Address not found");
      }
      return ApiResponse.success(res, 200, "Address archived successfully", { address });
    } catch (error) {
      next(error);
    }
  }

  static async restore(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const address = await AddressService.restore(req.params.id as string, req.user!.id);
      if (!address) {
        return ApiResponse.error(res, 404, "Address not found");
      }
      return ApiResponse.success(res, 200, "Address restored successfully", { address });
    } catch (error) {
      next(error);
    }
  }

  /** Move house: devices from the address in the URL to toAddressId. */
  static async move(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const parsed = moveAddressSchema.safeParse(req.body);
      if (!parsed.success) {
        return ApiResponse.error(res, 400, parsed.error.issues[0].message);
      }

      const result = await AddressService.moveHouse({
        userId:        req.user!.id,
        fromAddressId: req.params.id as string,
        toAddressId:   parsed.data.toAddressId,
        deviceIds:     parsed.data.deviceIds,
        archiveOld:    parsed.data.archiveOld ?? true,
        note:          parsed.data.note,
        actorId:       req.user!.id,
        actorRole:     req.user!.role,
      });
      return ApiResponse.success(res, 200, "Moved successfully", result);
    } catch (error) {
      next(error);
    }
  }

  static async getTransfers(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const transfers = await AddressService.getTransfersByUser(req.user!.id);
      return ApiResponse.success(res, 200, "Moves fetched successfully", { transfers });
    } catch (error) {
      next(error);
    }
  }

  static async remove(req: AuthRequest, res: Response, next: NextFunction) {
    try {
      const id = req.params.id as string;
      const address = await AddressService.delete(id, req.user!.id);
      if (!address) {
        return ApiResponse.error(res, 404, "Address not found");
      }
      return ApiResponse.success(res, 200, "Address deleted successfully");
    } catch (error) {
      next(error);
    }
  }
}
