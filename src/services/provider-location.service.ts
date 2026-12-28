import jwt from 'jsonwebtoken';
import { Role } from '@prisma/client';
import { MongoServerError, type Db } from 'mongodb';
import { config } from '@/configs';
import { getMongoDb, isMongoConfigured, PROVIDER_LOCATIONS, PROVIDER_ROUTES } from '@/configs/mongo.config';
import prisma from '@/services/prisma.service';
import { haversineKm, istDayKey } from '@/services/assignment-ranking.service';
import { ApiError } from '@/utils/apiResponse';
import { logger } from '@/utils/logger';
import type {
  LocationPoint,
  LocationStatus,
  OnDutyProviderLocation,
  ProviderLocationDoc,
  ProviderRouteDoc,
  UploadPointsInput,
  UploadPointsResult,
} from '@/types/provider-location.types';

const TOKEN_PURPOSE = 'provider-location';
const TOKEN_EXPIRY = '7d';
const DAY_MS = 24 * 60 * 60 * 1000;

export const LOCATION_RETENTION_DAYS = 30;
const UPDATE_INTERVAL_SECONDS = 60;
// Admins see "Not updating" after this long without a position.
const STALE_AFTER_SECONDS = 5 * 60;
// A route point is kept after this much movement, or this long standing still.
const ROUTE_MIN_DISTANCE_KM = 0.05;
const ROUTE_MIN_INTERVAL_MS = 10 * 60 * 1000;
// Phone clocks this far out are corrected using the request's sentAt.
const CLOCK_SKEW_MS = 30 * 1000;
const MAX_POINT_AGE_MS = DAY_MS;

// A separate secret per purpose, so this token can't be used as a session or
// a job-action token, nor the other way round.
const tokenSecret = (): jwt.Secret => `${config.jwt.secret}:${TOKEN_PURPOSE}`;

const expiryFrom = (date: Date): Date => new Date(date.getTime() + LOCATION_RETENTION_DAYS * DAY_MS);

// Any MongoDB problem becomes a 503: the phone keeps its points and retries.
async function withDb<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  if (!isMongoConfigured()) throw new ApiError(503, 'Location tracking is not available');
  try {
    return await fn(await getMongoDb());
  } catch (err) {
    if (err instanceof ApiError) throw err;
    logger.error('[ProviderLocation] MongoDB error', { message: (err as Error)?.message });
    throw new ApiError(503, 'Location tracking is temporarily unavailable');
  }
}

const locations = (db: Db) => db.collection<ProviderLocationDoc>(PROVIDER_LOCATIONS);
const routes = (db: Db) => db.collection<ProviderRouteDoc>(PROVIDER_ROUTES);

// ---------------------------------------------------------------------------
// Where on-duty providers are. Positions live in MongoDB; who the provider is
// and whether they are on duty stays in Postgres. See docs/provider-location.md.
// ---------------------------------------------------------------------------
export class ProviderLocationService {
  static async createSession(providerId: string): Promise<{ token: string; intervalSeconds: number }> {
    if (!isMongoConfigured()) throw new ApiError(503, 'Location tracking is not available');
    if (!(await ProviderLocationService.isTrackable(providerId))) {
      throw new ApiError(409, 'Location is only shared while you are on duty');
    }
    const token = jwt.sign({ purpose: TOKEN_PURPOSE, providerId }, tokenSecret(), { expiresIn: TOKEN_EXPIRY });
    return { token, intervalSeconds: UPDATE_INTERVAL_SECONDS };
  }

  static verifyToken(token: string): string {
    let claims: { purpose?: string; providerId?: string };
    try {
      claims = jwt.verify(token, tokenSecret()) as typeof claims;
    } catch {
      throw new ApiError(401, 'Location session has expired');
    }
    if (claims.purpose !== TOKEN_PURPOSE || !claims.providerId) throw new ApiError(401, 'Invalid location session');
    return claims.providerId;
  }

  static async uploadPoints({ providerId, points, sentAt, status }: UploadPointsInput): Promise<UploadPointsResult> {
    // Checked on every upload, so switching off duty by any route (provider,
    // admin, missed offers) stops tracking even if the phone wasn't told.
    if (!(await ProviderLocationService.isTrackable(providerId))) return { tracking: false, accepted: 0 };

    const now = new Date();
    const onDutyPoints = await ProviderLocationService.pointsWhileOnDuty(providerId, points, sentAt, now);

    const accepted = await withDb(async (db) => {
      const current = await locations(db).findOne({ _id: providerId });
      // Points come in order from one queue; anything not newer is a resend.
      const lastSeen = current?.position?.recordedAt.getTime() ?? 0;
      const fresh = onDutyPoints.filter((p) => p.recordedAt.getTime() > lastSeen);

      const routePoints: LocationPoint[] = [];
      let last = current?.lastRoutePoint;
      for (const point of fresh) {
        if (last && !ProviderLocationService.isRouteWorthy(last, point)) continue;
        routePoints.push(point);
        last = point;
      }
      await ProviderLocationService.appendRoute(db, providerId, routePoints);

      const latest = fresh[fresh.length - 1];
      if (latest || status) {
        await locations(db).updateOne(
          { _id: providerId },
          {
            $set: {
              status:    status ?? 'ACTIVE',
              statusAt:  now,
              expiresAt: expiryFrom(now),
              ...(latest && { position: latest }),
              ...(last && { lastRoutePoint: last }),
            },
          },
          { upsert: true },
        );
      }
      return fresh.length;
    });
    return { tracking: true, accepted };
  }

  static async reportStatus(providerId: string, status: LocationStatus): Promise<void> {
    const now = new Date();
    await withDb((db) =>
      locations(db).updateOne(
        { _id: providerId },
        { $set: { status, statusAt: now, expiresAt: expiryFrom(now) } },
        { upsert: true },
      ),
    );
  }

  static async listOnDuty(): Promise<{ providers: OnDutyProviderLocation[]; staleAfterSeconds: number }> {
    const onDuty = await prisma.user.findMany({
      where:   { role: Role.PROVIDER, isDeleted: false, isActive: true, providerProfile: { isOnDuty: true } },
      orderBy: [{ firstName: 'asc' }, { phoneNo: 'asc' }],
      select:  {
        id: true, firstName: true, lastName: true, phoneNo: true, avatar: true,
        dutySessions: {
          where:   { endedAt: null, isDeleted: false },
          orderBy: { startedAt: 'desc' },
          take:    1,
          select:  { startedAt: true },
        },
      },
    });
    const docs = await withDb((db) =>
      locations(db).find({ _id: { $in: onDuty.map((p) => p.id) } }).toArray(),
    );
    const byProvider = new Map(docs.map((d) => [d._id, d]));

    return {
      staleAfterSeconds: STALE_AFTER_SECONDS,
      providers: onDuty.map(({ dutySessions, ...provider }) => {
        const doc = byProvider.get(provider.id);
        return {
          ...provider,
          onDutySince: dutySessions[0]?.startedAt ?? null,
          status:      doc?.status ?? null,
          statusAt:    doc?.statusAt ?? null,
          position:    doc?.position ?? null,
        };
      }),
    };
  }

  static async getRoute(providerId: string, date?: string): Promise<{ date: string; points: LocationPoint[] }> {
    const provider = await prisma.user.findFirst({
      where:  { id: providerId, role: Role.PROVIDER, isDeleted: false },
      select: { id: true },
    });
    if (!provider) throw new ApiError(404, 'Provider not found');

    const day = date ?? istDayKey(new Date());
    const route = await withDb((db) => routes(db).findOne({ _id: `${providerId}:${day}` }));
    return { date: day, points: route?.points ?? [] };
  }

  static async deleteForProvider(providerId: string): Promise<void> {
    if (!isMongoConfigured()) return;
    await withDb((db) =>
      Promise.all([locations(db).deleteOne({ _id: providerId }), routes(db).deleteMany({ providerId })]),
    );
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private static async isTrackable(providerId: string): Promise<boolean> {
    const provider = await prisma.user.findFirst({
      where:  { id: providerId, role: Role.PROVIDER, isDeleted: false, isActive: true, providerProfile: { isOnDuty: true } },
      select: { id: true },
    });
    return provider !== null;
  }

  // Corrects the phone's clock, then keeps only points recorded during a duty
  // session: a late upload must never reveal where someone was off duty.
  private static async pointsWhileOnDuty(
    providerId: string,
    points: UploadPointsInput['points'],
    sentAt: number,
    now: Date,
  ): Promise<LocationPoint[]> {
    if (points.length === 0) return [];
    const offset = now.getTime() - sentAt;
    const shift = Math.abs(offset) > CLOCK_SKEW_MS ? offset : 0;
    const oldest = now.getTime() - MAX_POINT_AGE_MS;

    const recent = points
      .map((p) => ({ lat: p.lat, lng: p.lng, accuracy: p.accuracy ?? null, recordedAt: new Date(p.recordedAt + shift) }))
      .filter((p) => p.recordedAt.getTime() >= oldest && p.recordedAt.getTime() <= now.getTime() + CLOCK_SKEW_MS)
      .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime());
    if (recent.length === 0) return [];

    const sessions = await prisma.providerDutySession.findMany({
      where:  { providerId, isDeleted: false, OR: [{ endedAt: null }, { endedAt: { gte: recent[0].recordedAt } }] },
      select: { startedAt: true, endedAt: true },
    });
    return recent.filter((p) => sessions.some((s) => p.recordedAt >= s.startedAt && (!s.endedAt || p.recordedAt <= s.endedAt)));
  }

  private static isRouteWorthy(last: LocationPoint, next: LocationPoint): boolean {
    return (
      next.recordedAt.getTime() - last.recordedAt.getTime() >= ROUTE_MIN_INTERVAL_MS ||
      haversineKm(last, next) >= ROUTE_MIN_DISTANCE_KM
    );
  }

  private static async appendRoute(db: Db, providerId: string, points: LocationPoint[]): Promise<void> {
    const byDay = new Map<string, LocationPoint[]>();
    for (const point of points) {
      const day = istDayKey(point.recordedAt);
      byDay.set(day, [...(byDay.get(day) ?? []), point]);
    }
    for (const [day, dayPoints] of byDay) {
      const lastAt = dayPoints[dayPoints.length - 1].recordedAt;
      try {
        // If these points are already stored (the same batch sent twice at
        // once), the filter misses, the upsert hits the existing _id and fails
        // with a duplicate key — which means there is nothing to add.
        await routes(db).updateOne(
          { _id: `${providerId}:${day}`, lastAt: { $not: { $gte: dayPoints[0].recordedAt } } },
          {
            $set:         { lastAt },
            $setOnInsert: { providerId, day, expiresAt: expiryFrom(new Date(`${day}T23:59:59.999+05:30`)) },
            $push:        { points: { $each: dayPoints } },
          },
          { upsert: true },
        );
      } catch (err) {
        if (!(err instanceof MongoServerError && err.code === 11000)) throw err;
      }
    }
  }
}
