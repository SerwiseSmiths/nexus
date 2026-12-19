import type { Role } from '@prisma/client';

/** req.body for a move-house request (customer and admin endpoints). */
export interface MoveAddressBody {
  toAddressId: string;
  /** Devices to move. Omitted = every active device at the old address. */
  deviceIds?: string[];
  /** Archive the old address (reason MOVED). Default true. */
  archiveOld?: boolean;
  note?: string;
}

/** AddressService.moveHouse args. */
export interface MoveAddressInput {
  userId: string;
  fromAddressId: string;
  toAddressId: string;
  deviceIds?: string[];
  archiveOld: boolean;
  note?: string;
  actorId: string;
  actorRole: Role;
}
