import { DeviceType } from '@prisma/client';

export interface UploadAvatarBody {
  base64: string;
  mimeType: string;
}

export interface UpdateSkillsBody {
  // Client sends device *types* (radix's per-type checkbox UI); the server
  // resolves each to its DeviceTypeGroup and stores the group(s) as the
  // actual skill — see UserService.updateSkills.
  deviceTypes: DeviceType[];
}

export interface UpdateSkillsInput extends UpdateSkillsBody {
  userId: string;
}

export interface UpdateProfileBody {
  firstName: string | null;
  lastName: string | null;
  avatarUrl?: string;
}

export interface UpdateProfileInput {
  userId: string;
  firstName: string | null;
  lastName: string | null;
  avatarUrl?: string;
}

export interface UploadAvatarInput {
  base64: string;
  mimeType: string;
  userId: string;
}

export interface UpdateEmailInput {
  userId: string;
  email: string;
}

export interface ProviderAddressInput {
  houseNo?: string;
  addressLineOne?: string;
  addressLineTwo?: string;
  area?: string;
  city?: string;
  state?: string;
  pinCode?: string;
  country?: string;
  // Number, or a numeric string from older watchtower builds.
  latitude?: number | string;
  longitude?: number | string;
}

export interface BankAccountInput {
  bankName: string;
  accountNumber: string;
  ifscCode: string;
  accountHolderName: string;
}

export interface CreateProviderBody {
  firstName: string;
  lastName: string;
  phoneNo: string;
  email?: string;
  deviceTypes?: DeviceType[];
  currentAddress?: ProviderAddressInput;
  aadharAddress?: ProviderAddressInput;
  adminNotes?: string;
  providerTierId?: string | null;
  imageBase64?: string;
  imageMimeType?: string;
  /** Turn this existing customer (who must own phoneNo) into the provider instead of creating a new account. */
  convertCustomerId?: string;
}

export interface CreateProviderInput extends CreateProviderBody {}

export interface UpdateProviderBody {
  firstName?: string;
  lastName?: string;
  phoneNo?: string;
  email?: string;
  deviceTypes?: DeviceType[];
  currentAddress?: ProviderAddressInput;
  aadharAddress?: ProviderAddressInput;
  adminNotes?: string;
  providerTierId?: string | null;
  isActive?: boolean;
  imageBase64?: string;
  imageMimeType?: string;
  bankAccount?: BankAccountInput;
}

export interface UpdateProviderInput extends UpdateProviderBody {
  providerId: string;
}

export interface CreateCustomerBody {
  firstName: string;
  lastName: string;
  phoneNo: string;
  email?: string;
}

export interface CreateCustomerInput extends CreateCustomerBody {}

export interface UpdateCustomerBody {
  firstName?: string;
  lastName?: string;
  phoneNo?: string;
  email?: string;
  imageBase64?: string;
  imageMimeType?: string;
}

export interface UpdateCustomerInput extends UpdateCustomerBody {
  customerId: string;
}

export interface DeleteAccountInput {
  userId:  string;
  role:    'CUSTOMER' | 'PROVIDER';
  /** Admin who deleted it: a User id or "watchtower-admin". */
  actorId: string;
}
