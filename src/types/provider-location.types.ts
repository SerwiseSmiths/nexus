import { z } from 'zod';

export const LOCATION_STATUSES = ['ACTIVE', 'PERMISSION_DENIED', 'GPS_OFF'] as const;
export type LocationStatus = (typeof LOCATION_STATUSES)[number];

const PointSchema = z.object({
  lat:        z.number().min(-90).max(90),
  lng:        z.number().min(-180).max(180),
  accuracy:   z.number().min(0).max(100_000).optional(),
  // Device clock, epoch ms.
  recordedAt: z.number().int().positive(),
});

// POST /provider-location/points — sent by radix's native service.
export const UploadPointsSchema = z.object({
  token:  z.string().min(1, 'token is required'),
  // Device clock when the request was made, so a wrong phone clock can be corrected.
  sentAt: z.number().int().positive(),
  points: z.array(PointSchema).max(200),
  // The service is running but the phone's location switch is off.
  status: z.literal('GPS_OFF').optional(),
});

export const ReportLocationStatusSchema = z.object({
  status: z.enum(['PERMISSION_DENIED', 'GPS_OFF']),
});

export const RouteQuerySchema = z.object({
  date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD')
    .refine((d) => {
      const t = Date.parse(`${d}T00:00:00Z`);
      return !Number.isNaN(t) && new Date(t).toISOString().startsWith(d);
    }, 'date is not a real day')
    .optional(),
});

export type UploadPointsBody = z.infer<typeof UploadPointsSchema>;

export interface UploadPointsInput extends Omit<UploadPointsBody, 'token'> {
  providerId: string;
}

export interface LocationPoint {
  lat:        number;
  lng:        number;
  accuracy:   number | null;
  recordedAt: Date;
}

// provider_locations: one per provider, overwritten by each update.
export interface ProviderLocationDoc {
  _id:            string; // providerId
  status:         LocationStatus;
  statusAt:       Date;
  position?:      LocationPoint;
  // Last point added to the route, for thinning.
  lastRoutePoint?: LocationPoint;
  expiresAt:      Date;
}

// provider_routes: one per provider per IST day.
export interface ProviderRouteDoc {
  _id:        string; // `${providerId}:${day}`
  providerId: string;
  day:        string;
  points:     LocationPoint[];
  lastAt:     Date;
  expiresAt:  Date;
}

export interface UploadPointsResult {
  // false tells the phone to stop its location service.
  tracking: boolean;
  accepted: number;
}

export interface OnDutyProviderLocation {
  id:          string;
  firstName:   string | null;
  lastName:    string | null;
  phoneNo:     string;
  avatar:      string | null;
  onDutySince: Date | null;
  status:      LocationStatus | null;
  statusAt:    Date | null;
  position:    LocationPoint | null;
}
