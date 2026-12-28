import { Router, type Request, type Response } from 'express';
import healthRoutes from './healthRoutes';
import authRoutes from './auth.route';
import meRoutes from './me.route';
import userRoutes from './user.route';
import addressRoutes from './address.route';
import geocodeRoutes from './geocode.route';
import deviceRoutes from './device.route';
import complaintRoutes from './complaint.route';
import notificationRoutes from './notification.route';
import notificationEventRoutes from './notification-event.route';
import walletRoutes from './wallet.route';
import partsRoutes from './parts.route';
import deviceTypesRoutes from './device-types.route';
import providerTierRoutes from './provider-tier.route';
import deviceTypeGroupRoutes from './device-type-group.route';
import servicePartPricingRoutes from './service-part-pricing.route';
import paymentRoutes from './payment.route';
import subscriptionRoutes from './subscription.route';
import otaRoutes from './ota.route';
import cacheRoutes from './cache.route';
import whatsappRoutes from './whatsapp.route';
import providerSignupRoutes from './provider-signup.route';
import jobsRoutes from './jobs.route';
import staticOtpRoutes from './static-otp.route';
import providerLocationRoutes from './provider-location.route';
import { RealtimeService } from '@/services/realtime.service';
import { getSupabaseConfig } from '@/configs/supabase.config';

const router = Router();

router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
router.use('/me', meRoutes);
router.use('/user', userRoutes);
router.use('/address', addressRoutes);        // autocomplete (no auth)
router.use('/geocode', geocodeRoutes);
router.use('/device', deviceRoutes);
router.use('/complaint', complaintRoutes);
router.use('/notification', notificationRoutes);
router.use('/notification-events', notificationEventRoutes);  // POST /token is session-less (action token)
router.use('/wallet', walletRoutes);
router.use('/parts', partsRoutes);
router.use('/device-types', deviceTypesRoutes);
router.use('/provider-tiers', providerTierRoutes);
router.use('/device-type-groups', deviceTypeGroupRoutes);
router.use('/service-part-pricing', servicePartPricingRoutes);
router.use('/payments', paymentRoutes);
router.use('/subscription', subscriptionRoutes);
router.use('/ota', otaRoutes);
router.use('/cache', cacheRoutes);
router.use('/whatsapp', whatsappRoutes);
router.use('/provider-signup', providerSignupRoutes);  // POST is public (website "Join Serwise")
router.use('/static-otps', staticOtpRoutes);  // ADMIN — fixed login codes, managed in watchtower
router.use('/provider-location', providerLocationRoutes);  // session-less (location token), native radix service
router.use('/jobs', jobsRoutes);  // scheduler-only, CRON_SECRET bearer (assignment sweep)

// ─── Dev-only: test Supabase broadcast ───────────────────────────────────────
// POST /api/debug/broadcast  { userId, event?, payload? }
// Fires a payment:verified broadcast so you can verify the Supabase connection
// without waiting for a real Razorpay webhook.
if (process.env.NODE_ENV !== 'production') {
  router.post('/debug/broadcast', async (req: Request, res: Response) => {
    const { userId, event = 'payment:verified', payload = { debug: true, amount: 100 } } = req.body ?? {};
    if (!userId) return res.status(400).json({ error: 'userId required' });

    const { url } = getSupabaseConfig();
    await RealtimeService.emitToUser(userId, event, payload);

    return res.json({ ok: true, supabaseUrl: url, channel: `user:${userId}`, event, payload });
  });
}

export default router;
