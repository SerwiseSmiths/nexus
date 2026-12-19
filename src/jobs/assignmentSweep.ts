import { ComplaintService } from '@/services/complaint.service';
import { ProviderDutyService } from '@/services/provider-duty.service';
import { logger } from '@/utils/logger';

// The complaint-assignment sweep (docs/complaint-assignment-algorithm.md):
//   1. expire offers nobody answered before their deadline,
//   2. count each as a missed offer (enough in a row switches the provider off duty),
//   3. daily pool release: pooled complaints someone declined start a new
//      round once the release hour (IST) has passed,
//   4. dispatch the pool — every unassigned complaint (just-expired, waiting,
//      just-released) matched to the free on-duty providers.
//
// Two triggers, both safe to overlap — every write it makes is guarded:
//   - a long-running server (`yarn dev` / `start`): setInterval below, every minute;
//   - Vercel (no long-running process): POST /jobs/assignment-sweep from a scheduler.

let running = false;

export interface AssignmentSweepResult {
  skipped:       boolean;
  expiredOffers: number;
  roundsStarted: number;
}

export const runAssignmentSweep = async (now: Date = new Date()): Promise<AssignmentSweepResult> => {
  // Per-instance guard so a slow run isn't overlapped by the next tick.
  if (running) return { skipped: true, expiredOffers: 0, roundsStarted: 0 };
  running = true;
  try {
    const missedBy = await ComplaintService.expireUnansweredOffers(now);
    for (const providerId of missedBy) {
      try {
        await ProviderDutyService.recordMissedOffer(providerId);
      } catch (err) {
        logger.error('[AssignmentSweep] recordMissedOffer failed', { providerId, err });
      }
    }
    const roundsStarted = await ComplaintService.startNewAssignmentRounds(now);
    await ComplaintService.dispatchUnassignedComplaints();
    return { skipped: false, expiredOffers: missedBy.length, roundsStarted };
  } finally {
    running = false;
  }
};

const SWEEP_INTERVAL_MS = 60 * 1_000;
let _sweepId: ReturnType<typeof setInterval> | null = null;

export const startAssignmentSweep = (): void => {
  if (_sweepId !== null) return;

  _sweepId = setInterval(() => {
    runAssignmentSweep().catch((err) => logger.error('[AssignmentSweep] sweep failed:', err));
  }, SWEEP_INTERVAL_MS);
};
