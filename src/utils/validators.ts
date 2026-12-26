import { z } from 'zod';

// Latitude / longitude: stored as numbers, but older app builds send them as
// strings ("23.0225"), so accept both. An empty string means "not set".
const coordinate = (min: number, max: number) =>
  z.union([z.number(), z.string()])
    .transform((v, ctx) => {
      if (typeof v === 'string' && v.trim() === '') return undefined;
      const n = typeof v === 'number' ? v : Number(v.trim());
      if (!Number.isFinite(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `must be a number between ${min} and ${max}` });
        return z.NEVER;
      }
      return n;
    });
export const latitudeSchema  = coordinate(-90, 90);
export const longitudeSchema = coordinate(-180, 180);

/** Address bodies — shared by the customer's own endpoints and the admin ones. */
export const createAddressSchema = z.object({
  title: z.string().optional(),
  houseNo: z.string().min(1, 'House number is required'),
  societyName: z.string().min(1, 'Society name is required'),
  addressLineOne: z.string().optional(),
  addressLineTwo: z.string().optional(),
  area: z.string().optional(),
  pinCode: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  country: z.string().optional(),
  latitude: latitudeSchema.optional(),
  longitude: longitudeSchema.optional(),
  directionNote: z.string().optional(),
});

export const updateAddressSchema = createAddressSchema.partial();

/** Move house: devices from the address in the URL to toAddressId (same customer). */
export const moveAddressSchema = z.object({
  toAddressId: z.string({ error: 'toAddressId is required' }).min(1, 'toAddressId is required'),
  deviceIds: z.array(z.string().min(1)).max(200).optional(),
  archiveOld: z.boolean().optional(),
  note: z.string().trim().max(500, 'Note must be 500 characters or fewer').optional(),
});

// 10 plain digits, no country code/spaces/punctuation — matches the format already
// assumed everywhere else (static OTPs, HanuOTP normalization). Deliberately not
// restricted to the [6-9] Indian mobile prefix range: the static OTP list includes
// "1234567890", which must keep working in every environment including prod.
const PHONE_REGEX = /^\d{10}$/;
const OTP_REGEX = /^\d{6}$/;

export function isValidPhoneNo(phoneNo: unknown): phoneNo is string {
  return typeof phoneNo === 'string' && PHONE_REGEX.test(phoneNo);
}

export function isValidOtp(otp: unknown): otp is string {
  return typeof otp === 'string' && OTP_REGEX.test(otp);
}
