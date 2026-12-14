import { DutyActor, NotificationType, Role } from '@prisma/client';
import prisma from '@/services/prisma.service';
import { ApiError } from '@/utils/apiResponse';
import { logger } from '@/utils/logger';
import { runInBackground } from '@/utils/background';
import { ComplaintService } from '@/services/complaint.service';
import { NotificationService } from '@/services/notification.service';
import { RealtimeService } from '@/services/realtime.service';
import { getAssignmentSettings, isWithinPushHours } from '@/services/assignment-ranking.service';
import type { DutySessionView, DutyState, HeartbeatResult, SetDutyInput } from '@/types/provider-duty.types';

function emit(fn: () => Promise<unknown>): void {
  runInBackground('ProviderDuty', fn);
}

// ---------------------------------------------------------------------------
// The provider duty switch decides whether a provider is offered complaints.
// Inside the push hours (default 9:00–17:00 IST) that's all; outside them the
// provider must also have radix open (heartbeat). See
// docs/complaint-assignment-algorithm.md §3.
// ---------------------------------------------------------------------------
export class ProviderDutyService {
  static async getDuty(providerId: string): Promise<DutyState> {
    const [profile, openSession] = await Promise.all([
      prisma.providerProfile.findUnique({
        where:  { userId: providerId },
        select: { isOnDuty: true, dutyChangedAt: true, consecutiveMissedOffers: true },
      }),
      prisma.providerDutySession.findFirst({
        where:   { providerId, endedAt: null, isDeleted: false },
        orderBy: { startedAt: 'desc' },
        select:  { startedAt: true },
      }),
    ]);
    const isOnDuty = profile?.isOnDuty ?? false;
    return {
      isOnDuty,
      dutyChangedAt:           profile?.dutyChangedAt ?? null,
      onDutySince:             isOnDuty ? (openSession?.startedAt ?? null) : null,
      consecutiveMissedOffers: profile?.consecutiveMissedOffers ?? 0,
    };
  }

  // Idempotent: switching to the state the provider is already in changes
  // nothing and triggers no side effects.
  //   On  → open a duty session, clear the missed-offer count, and offer them
  //         any waiting complaints in range.
  //   Off → close the open session and withdraw every offer they haven't
  //         answered (no penalty). Accepted jobs stay theirs.
  static async setDuty({ providerId, isOnDuty, actor, actorId }: SetDutyInput): Promise<DutyState> {
    const provider = await prisma.user.findFirst({
      where:  { id: providerId, role: Role.PROVIDER, isDeleted: false },
      select: { id: true, isActive: true },
    });
    if (!provider) throw new ApiError(404, 'Provider not found');
    if (isOnDuty && !provider.isActive) throw new ApiError(400, 'An inactive provider cannot go on duty');

    const now = new Date();
    const changed = await prisma.$transaction(async (tx) => {
      await tx.providerProfile.upsert({
        where:  { userId: providerId },
        create: { userId: providerId },
        update: {},
      });
      // Guarded flip, so two quick taps (or a tap racing an auto switch-off)
      // can't open two sessions.
      const { count } = await tx.providerProfile.updateMany({
        where: { userId: providerId, isOnDuty: !isOnDuty },
        data:  {
          isOnDuty,
          dutyChangedAt: now,
          ...(isOnDuty && { consecutiveMissedOffers: 0 }),
        },
      });
      if (count === 0) return false;

      if (isOnDuty) {
        await tx.providerDutySession.create({
          data: { providerId, startedAt: now, startedBy: actor, startedByActorId: actorId ?? null },
        });
      } else {
        await tx.providerDutySession.updateMany({
          where: { providerId, endedAt: null, isDeleted: false },
          data:  { endedAt: now, endedBy: actor, endedByActorId: actorId ?? null },
        });
      }
      return true;
    });

    if (changed) {
      logger.info('[ProviderDuty] Duty changed', { providerId, isOnDuty, actor });
      if (isOnDuty) {
        emit(() => ComplaintService.dispatchUnassignedComplaints());
      } else {
        await ComplaintService.withdrawPendingOffers(providerId);
      }
      // radix flips its switch; watchtower's mirror updates the provider list.
      emit(() => RealtimeService.emitToProvider(providerId, 'duty:changed', { isOnDuty, changedBy: actor }));
    }

    return ProviderDutyService.getDuty(providerId);
  }

  // Called by the assignment sweep for each offer the provider let expire.
  // Reaching the configured run of misses switches them off duty, so a
  // provider who forgot the switch (or fell asleep) stops holding up jobs.
  static async recordMissedOffer(providerId: string): Promise<void> {
    const { missedOffersBeforeOffDuty } = getAssignmentSettings();
    await prisma.providerProfile.updateMany({
      where: { userId: providerId },
      data:  { consecutiveMissedOffers: { increment: 1 } },
    });
    const profile = await prisma.providerProfile.findUnique({
      where:  { userId: providerId },
      select: { isOnDuty: true, consecutiveMissedOffers: true },
    });
    if (!profile?.isOnDuty || profile.consecutiveMissedOffers < missedOffersBeforeOffDuty) return;

    await ProviderDutyService.setDuty({ providerId, isOnDuty: false, actor: DutyActor.AUTO });
    emit(() =>
      NotificationService.sendToUser({
        userId: providerId,
        title:  'You are now off duty',
        body:   `You were set off duty because you missed ${profile.consecutiveMissedOffers} jobs in a row. Switch on duty when you're available.`,
        type:   NotificationType.GENERAL,
      }),
    );
  }

  // Radix calls this every minute while the app is open (active: true) and
  // once when it goes to the background (active: false). Outside the push
  // hours only providers seen within the online window are offered
  // complaints (docs/complaint-assignment-algorithm.md §3.6), so a provider
  // coming online then gets the waiting pool dispatched to them.
  static async heartbeat(providerId: string, active: boolean): Promise<HeartbeatResult> {
    const settings = getAssignmentSettings();
    const now = new Date();
    const profile = await prisma.providerProfile.findUnique({
      where:  { userId: providerId },
      select: { isOnDuty: true, lastSeenAt: true },
    });
    const withinPushHours = isWithinPushHours(now, settings);
    if (!profile) return { online: false, isOnDuty: false, withinPushHours };

    const onlineSince = now.getTime() - settings.onlineWindowSeconds * 1000;
    const wasOnline = profile.lastSeenAt != null && profile.lastSeenAt.getTime() >= onlineSince;
    await prisma.providerProfile.update({
      where: { userId: providerId },
      data:  { lastSeenAt: active ? now : null },
    });

    if (active && !wasOnline && profile.isOnDuty && !withinPushHours) {
      logger.info('[ProviderDuty] Provider came online outside push hours — dispatching pool', { providerId });
      emit(() => ComplaintService.dispatchUnassignedComplaints());
    }
    return { online: active, isOnDuty: profile.isOnDuty, withinPushHours };
  }

  // Admin attendance view (watchtower): duty sessions overlapping the last `days` days.
  static async listSessions(providerId: string, days = 30): Promise<DutySessionView[]> {
    const provider = await prisma.user.findFirst({
      where:  { id: providerId, role: Role.PROVIDER, isDeleted: false },
      select: { id: true },
    });
    if (!provider) throw new ApiError(404, 'Provider not found');

    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    return prisma.providerDutySession.findMany({
      where:   { providerId, isDeleted: false, OR: [{ endedAt: null }, { endedAt: { gte: since } }] },
      orderBy: { startedAt: 'desc' },
      select:  { id: true, startedAt: true, endedAt: true, startedBy: true, endedBy: true },
      take:    200,
    });
  }
}
