import { z } from 'zod';
import type { DutyActor } from '@prisma/client';

export const SetDutySchema = z.object({
  isOnDuty: z.boolean({ error: 'Please specify isOnDuty as true or false' }),
});

export type SetDutyBody = z.infer<typeof SetDutySchema>;

export interface SetDutyInput {
  providerId: string;
  isOnDuty:   boolean;
  actor:      DutyActor;
  // The admin's id when actor is ADMIN.
  actorId?:   string;
}

export interface DutyState {
  isOnDuty:                boolean;
  dutyChangedAt:           Date | null;
  // Start of the current on-duty stretch, null when off duty.
  onDutySince:             Date | null;
  consecutiveMissedOffers: number;
}

// POST /me/heartbeat — radix sends active: true every minute while the app
// is open, and active: false when it goes to the background.
export const HeartbeatSchema = z.object({
  active: z.boolean({ error: 'Please specify active as true or false' }),
});

export type HeartbeatBody = z.infer<typeof HeartbeatSchema>;

export interface HeartbeatResult {
  online:         boolean;
  isOnDuty:       boolean;
  // Inside the push hours offers reach on-duty providers even with the app
  // closed; outside them only while the app is open.
  withinPushHours: boolean;
}

export interface DutySessionView {
  id:        string;
  startedAt: Date;
  endedAt:   Date | null;
  startedBy: DutyActor;
  endedBy:   DutyActor | null;
}
