import { createClient } from '@supabase/supabase-js';
import { getSupabaseConfig } from '@/configs/supabase.config';

// ---------------------------------------------------------------------------
// RealtimeService
//
// Broadcasts events to Supabase Realtime channels via the Supabase JS client
// (WebSocket channel.send), matching the exact pattern apps use to receive:
//   .on('broadcast', { event: 'payment:verified' }, handler)
//
// Client apps subscribe to:
//   - channel "user:{userId}"     → customer events
//   - channel "provider:{userId}" → provider events
//   - channel "admin:{SUPABASE_ADMIN_CHANNEL}" → watchtower; gets ONE copy of
//     every event above (see emitToAdmin), never two when an event goes to
//     both the customer and the provider.
// ---------------------------------------------------------------------------

interface BroadcastPayload {
  [key: string]: unknown;
}

export class RealtimeService {
  private static async broadcast(
    channelName: string,
    event: string,
    payload: BroadcastPayload,
  ): Promise<void> {
    const { url, serviceRoleKey } = getSupabaseConfig();

    console.log(`[Realtime] connecting to broadcast on channel=${channelName} event=${event}`, { supabaseUrl: url });

    const supabase = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const channel = supabase.channel(channelName);

    const disconnect = (reason: string) => {
      console.log(`[Realtime][disconnected] channel=${channelName} reason=${reason}`);
      supabase.removeChannel(channel);
    };

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        disconnect('timeout');
        reject(new Error(`[Realtime] broadcast timed out — channel=${channelName}`));
      }, 10_000);

      channel.subscribe((status: string, err?: Error) => {
        console.log(`[Realtime] channel status`, { channel: channelName, status });

        if (err) {
          clearTimeout(timeout);
          console.error(`[Realtime] channel error — channel=${channelName}`, { error: err.message });
          disconnect('error');
          reject(err);
          return;
        }

        if (status === 'SUBSCRIBED') {
          console.log(`[Realtime][connected] channel=${channelName}`);
          console.log(`[Realtime][event:emitted] channel=${channelName} event=${event}`, { payload });
          channel
            .send({ type: 'broadcast', event, payload })
            .then((sendStatus) => {
              clearTimeout(timeout);
              console.log(`[Realtime] broadcast send status`, { channel: channelName, event, sendStatus });
              disconnect('sent');
              resolve();
            })
            .catch((sendErr: unknown) => {
              clearTimeout(timeout);
              disconnect('send_failed');
              reject(sendErr);
            });
        } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          console.warn(`[Realtime][disconnected] channel=${channelName} status=${status}`);
        }
      });
    });
  }

  // Whether anyone is currently subscribed to a provider's channel — radix
  // tracks presence there once its socket connects (see realtime.service.ts's
  // channel.track() call). Used to skip a redundant FCM push when the app is
  // already live and about to get the same event over the socket instead
  // (see ComplaintService.assignProvider). Fire-and-forget callers should
  // treat a timeout/error as "assume offline" — better to over-notify via FCM
  // than to silently drop the only alert the provider gets.
  static async isProviderOnline(providerId: string, timeoutMs = 3_000): Promise<boolean> {
    const channelName = `provider:${providerId}`;
    const { url, serviceRoleKey } = getSupabaseConfig();

    const supabase = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const channel = supabase.channel(channelName);

    console.log(`[Realtime] isProviderOnline — checking`, { providerId, channel: channelName });

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (online: boolean, reason: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        supabase.removeChannel(channel);
        console.log(`[Realtime] isProviderOnline — resolved`, { providerId, online, reason });
        resolve(online);
      };

      const timeout = setTimeout(() => {
        finish(false, 'timeout');
      }, timeoutMs);

      // Supabase sends the channel's current presence state as soon as this
      // subscriber syncs — we never call channel.track() ourselves, so any
      // key present here is a real client (the radix app).
      channel.on('presence', { event: 'sync' }, () => {
        const state = channel.presenceState();
        const keys = Object.keys(state);
        console.log(`[Realtime] isProviderOnline — presence sync`, { providerId, presentKeys: keys });
        finish(keys.length > 0, keys.length > 0 ? 'presence_found' : 'presence_empty');
      });

      channel.subscribe((status: string, err?: Error) => {
        console.log(`[Realtime] isProviderOnline — subscribe status`, { providerId, status, err: err?.message });
        if (err || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          finish(false, `subscribe_${status}`);
        }
      });
    });
  }

  // ─── Per-user / per-provider / admin emit ─────────────────────────────────

  // Public entry points for one-off events (controllers, debug route): deliver
  // to the app AND mirror to watchtower. The complaint-specific methods below
  // use deliverTo* + a single emitToAdmin instead, so watchtower never sees an
  // event twice just because both parties received it.
  static async emitToUser(
    userId: string,
    event: string,
    payload: BroadcastPayload,
  ): Promise<void> {
    await Promise.allSettled([
      this.deliverToUser(userId, event, payload),
      this.emitToAdmin(event, { ...payload, target: { role: 'CUSTOMER', id: userId } }),
    ]);
  }

  static async emitToProvider(
    providerId: string,
    event: string,
    payload: BroadcastPayload,
  ): Promise<void> {
    await Promise.allSettled([
      this.deliverToProvider(providerId, event, payload),
      this.emitToAdmin(event, { ...payload, target: { role: 'PROVIDER', id: providerId } }),
    ]);
  }

  // Watchtower's live feed. Skipped (not an error) when SUPABASE_ADMIN_CHANNEL
  // isn't configured — admins then just fall back to the page cache TTL.
  static async emitToAdmin(event: string, payload: BroadcastPayload): Promise<void> {
    const { adminChannel } = getSupabaseConfig();
    if (!adminChannel) return;
    // A short name is guessable — refuse to broadcast customer data on it.
    if (adminChannel.length < 16) {
      console.warn('[Realtime] SUPABASE_ADMIN_CHANNEL is shorter than 16 chars — admin feed disabled');
      return;
    }
    try {
      await this.broadcast(`admin:${adminChannel}`, event, payload);
      console.log(`[Realtime] ✓ ${event} delivered — admin`);
    } catch (err: any) {
      console.error(`[Realtime] ✗ ${event} FAILED — admin`, { message: err?.message });
    }
  }

  private static async deliverToUser(
    userId: string,
    event: string,
    payload: BroadcastPayload,
  ): Promise<void> {
    try {
      await this.broadcast(`user:${userId}`, event, payload);
      console.log(`[Realtime] ✓ ${event} delivered — userId=${userId}`);
    } catch (err: any) {
      console.error(`[Realtime] ✗ ${event} FAILED — userId=${userId}`, {
        status:  err?.response?.status,
        data:    err?.response?.data ?? err?.responseData,
        message: err?.message,
      });
    }
  }

  private static async deliverToProvider(
    providerId: string,
    event: string,
    payload: BroadcastPayload,
  ): Promise<void> {
    try {
      await this.broadcast(`provider:${providerId}`, event, payload);
      console.log(`[Realtime] ✓ ${event} delivered — providerId=${providerId}`);
    } catch (err: any) {
      console.error(`[Realtime] ✗ ${event} FAILED — providerId=${providerId}`, {
        status:  err?.response?.status,
        data:    err?.response?.data ?? err?.responseData,
        message: err?.message,
      });
    }
  }

  // ─── Complaint-specific events ────────────────────────────────────────────

  static async emitComplaintCreated(complaint: BroadcastPayload): Promise<void> {
    const payload = { complaint };
    await Promise.allSettled([
      this.deliverToUser(complaint.userId as string, 'complaint:created', payload),
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:created', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:created', payload),
    ]);
  }

  static async emitStageChanged(
    complaint: BroadcastPayload,
    oldStage: string,
    newStage: string,
  ): Promise<void> {
    const payload = { complaint, oldStage, newStage };
    await Promise.allSettled([
      this.deliverToUser(complaint.userId as string, 'complaint:stage_changed', payload),
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:stage_changed', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:stage_changed', payload),
    ]);
  }

  // notifyProvider=false skips the provider's own `complaint:assigned` (which
  // drives radix's full-screen accept/reject popup) — used for force
  // assignment, where there is nothing to accept. The customer and watchtower
  // always hear about it.
  static async emitProviderAssigned(complaint: BroadcastPayload, notifyProvider = true): Promise<void> {
    const payload = { complaint };
    await Promise.allSettled([
      this.deliverToUser(complaint.userId as string, 'complaint:provider_assigned', payload),
      complaint.providerId && notifyProvider
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:assigned', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:provider_assigned', payload),
    ]);
  }

  static async emitProviderAccepted(complaint: BroadcastPayload): Promise<void> {
    const payload = { complaint };
    await Promise.allSettled([
      this.deliverToUser(complaint.userId as string, 'complaint:provider_accepted', payload),
      this.emitToAdmin('complaint:provider_accepted', payload),
    ]);
  }

  static async emitProviderRejected(complaint: BroadcastPayload): Promise<void> {
    const payload = { complaint };
    await Promise.allSettled([
      this.deliverToUser(complaint.userId as string, 'complaint:provider_rejected', payload),
      this.emitToAdmin('complaint:provider_rejected', payload),
    ]);
  }

  // The provider gets this too — a quote can be entered by an admin from
  // watchtower on the provider's behalf, and radix needs to see the complaint
  // move to APPROVAL without the provider having submitted anything itself.
  // `revised` = an admin edited a pending quote (same event name, so existing
  // app listeners just refetch it; watchtower words its toast differently).
  static async emitQuoteAdded(complaint: BroadcastPayload, revised = false): Promise<void> {
    const payload = { complaint, revised };
    await Promise.allSettled([
      this.deliverToUser(complaint.userId as string, 'complaint:quote_added', payload),
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:quote_added', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:quote_added', payload),
    ]);
  }

  // Generic "this complaint changed, refetch it" signal for the assigned
  // provider — for changes that aren't a stage transition (devices linked,
  // complaint deleted, a silent out-of-hours assignment, …). Radix only
  // invalidates its caches on this; it never shows UI for it. Watchtower gets
  // it even when no provider is assigned yet (it refreshes the tickets table).
  static async emitComplaintUpdated(complaint: BroadcastPayload): Promise<void> {
    const payload = { complaint };
    await Promise.allSettled([
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:updated', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:updated', payload),
    ]);
  }

  // Sent to the provider a complaint was just taken away from (admin
  // reassigned it to someone else) so it drops off their list immediately.
  // Not mirrored to watchtower — the same reassignment already reaches it as
  // complaint:provider_assigned.
  static async emitProviderUnassigned(providerId: string, complaint: BroadcastPayload): Promise<void> {
    await this.deliverToProvider(providerId, 'complaint:unassigned', { complaint });
  }

  // ─── Provider account events (admin edits from watchtower) ────────────────

  // Name / avatar / skills / active status changed — radix re-pulls /me/self.
  static async emitProviderProfileUpdated(providerId: string): Promise<void> {
    await this.emitToProvider(providerId, 'profile:updated', {});
  }

  // Bank account approved/edited — radix refetches its bank-details query.
  static async emitProviderBankUpdated(providerId: string): Promise<void> {
    await this.emitToProvider(providerId, 'bank:updated', {});
  }

  // Wallet credited/debited (manual adjustment or payout) — radix refetches
  // home stats, whose earnings figures are read straight off the wallet.
  static async emitProviderWalletUpdated(providerId: string): Promise<void> {
    await this.emitToProvider(providerId, 'wallet:updated', {});
  }

  // A customer's device list changed outside radix (e.g. admin added a device
  // from watchtower) — sent to every provider with an open job for that
  // customer so their appliance-select / work-history lists refresh.
  static async emitCustomerDevicesUpdated(providerIds: string[], customerId: string): Promise<void> {
    await Promise.allSettled([
      ...providerIds.map(id => this.deliverToProvider(id, 'devices:updated', { customerId })),
      this.emitToAdmin('devices:updated', { customerId }),
    ]);
  }

  static async emitQuoteResponded(
    complaint: BroadcastPayload,
    approved: boolean,
  ): Promise<void> {
    const payload = { complaint, approved };
    await Promise.allSettled([
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:quote_responded', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:quote_responded', payload),
    ]);
  }

  // A complaint's payment was settled — drives radix's PaymentCollectionScreen
  // from "showing the QR" to its success state. Sent for every method (UPI
  // QR via webhook, admin-recorded cash, provider cash/wallet) since the
  // provider may still be on that screen when someone else settles it.
  static async emitPaymentReceived(complaint: BroadcastPayload, method: string): Promise<void> {
    const payload = { complaint, method };
    await Promise.allSettled([
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:payment_received', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:payment_received', payload),
    ]);
  }

  // The customer paid part of the job from their wallet; the rest is still to
  // be collected. (Paying all of it goes through emitPaymentReceived.)
  static async emitWalletPayment(
    complaint: BroadcastPayload,
    { amount, remaining }: { amount: number; remaining: number },
  ): Promise<void> {
    const payload = { complaint, amount, remaining };
    await Promise.allSettled([
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:wallet_payment', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:wallet_payment', payload),
    ]);
  }

  // The customer's UPI attempt on the provider's QR failed at their bank — no
  // money was received, so the provider can retry or take cash.
  static async emitPaymentDeclined(complaint: BroadcastPayload, failedPaymentId: string): Promise<void> {
    if (!complaint.providerId) return;
    await this.deliverToProvider(complaint.providerId as string, 'complaint:payment_declined', { complaint, failedPaymentId });
  }

  // The customer paid the provider's UPI QR but the payment couldn't be
  // applied to the job (already settled, amount short, ...). Tells radix to
  // stop waiting on the collection screen instead of collecting again.
  static async emitPaymentFailed(complaint: BroadcastPayload, reason: string): Promise<void> {
    const payload = { complaint, reason };
    await Promise.allSettled([
      complaint.providerId
        ? this.deliverToProvider(complaint.providerId as string, 'complaint:payment_failed', payload)
        : Promise.resolve(),
      this.emitToAdmin('complaint:payment_failed', payload),
    ]);
  }

  // Deliberately not mirrored to watchtower — the payload carries the
  // customer's entry-QR token, and there's no admin-side state to refresh.
  static async emitQrScanRequested(
    complaint: BroadcastPayload,
    token: string,
  ): Promise<void> {
    await this.deliverToUser(complaint.userId as string, 'complaint:qr_scan_requested', {
      complaint,
      token,
    });
  }

  // ─── Payment events ───────────────────────────────────────────────────────

  static async emitPaymentVerified(
    userId: string,
    payload: BroadcastPayload,
  ): Promise<void> {
    // Watchtower isn't racing a screen navigation — tell it right away.
    void this.emitToAdmin('payment:verified', { ...payload, target: { role: 'CUSTOMER', id: userId } });

    // No delay before broadcasting: this runs inside the Razorpay webhook
    // request, and a slow response makes Razorpay mark the delivery failed
    // (and eventually disable the webhook). The serwise app joins the user
    // channel at login and also polls GET /payments/razorpay/order/:orderId,
    // so an event that lands before PaymentVerificationScreen mounts isn't lost.
    console.log(`[Realtime] broadcasting payment:verified — channel=user:${userId}`, { payload });
    try {
      await this.broadcast(`user:${userId}`, 'payment:verified', payload);
      console.log(`[Realtime] ✓ payment:verified delivered — userId=${userId}`);
    } catch (err: any) {
      console.error(`[Realtime] ✗ payment:verified FAILED — userId=${userId}`, {
        status:  err?.response?.status,
        data:    err?.response?.data ?? err?.responseData,
        message: err?.message,
      });
    }
  }
}
