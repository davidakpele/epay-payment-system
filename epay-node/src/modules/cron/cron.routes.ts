import { Router, Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { createHmac } from 'crypto';
import axios from 'axios';
import Decimal from 'decimal.js';
import { prisma } from '../../lib/prisma';
import { Forbidden } from '../../common/errors';
import { checkBalance as paystackBalance } from '../../common/services/paystack';
import { checkBalance as flutterwaveBalance } from '../../common/services/flutterwave';
import { debitWallet } from '../../common/services/wallet-core';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

/** Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. */
function cronGuard(req: Request, res: Response, next: NextFunction) {
  const secret = process.env.CRON_SECRET;
  const provided =
    (req.headers['x-cron-secret'] as string) ??
    (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ success: false, message: 'CRON_SECRET not configured' });
    }
    return next();
  }
  if (provided !== secret) return res.status(403).json({ success: false, message: 'Invalid cron secret' });
  next();
}

router.use(cronGuard);

/** GET /api/cron/liquidity-sync - every 30 min (Vercel Cron). */
router.get('/liquidity-sync', h(async (_req, res) => {
  const results: Record<string, unknown>[] = [];

  if (process.env.PAYSTACK_SECRET_KEY) {
    try {
      const balances = await paystackBalance();
      for (const b of balances) {
        const cfg = await prisma.liquidityConfig.upsert({
          where: { id: 1n },
          create: { id: 1n, gateway: 'paystack', alertThreshold: new Decimal(100000).toDP(2), blockThreshold: new Decimal(50000).toDP(2), currency: b.currency, lastKnownBalance: new Decimal(b.balance / 100).toDP(2), lastSyncAt: new Date() },
          update: { lastKnownBalance: new Decimal(b.balance / 100).toDP(2), lastSyncAt: new Date() },
        });
        await prisma.platformLedger.create({
          data: {
            gateway: 'paystack', entryType: 'SYNC', amount: new Decimal(b.balance / 100).toDP(2),
            currency: b.currency, reference: `SYNC-paystack-${Date.now().toString(36)}`, recordedBy: 'CRON',
          },
        });
        results.push({ gateway: 'paystack', currency: b.currency, balance: b.balance / 100, threshold: Number(cfg.alertThreshold) });
      }
    } catch (e) {
      results.push({ gateway: 'paystack', error: (e as Error).message });
    }
  }

  if (process.env.FLUTTERWAVE_SECRET_KEY) {
    try {
      const balances = await flutterwaveBalance('NGN');
      for (const b of balances) {
        await prisma.liquidityConfig.upsert({
          where: { id: 2n },
          create: { id: 2n, gateway: 'flutterwave', alertThreshold: new Decimal(100000).toDP(2), blockThreshold: new Decimal(50000).toDP(2), currency: b.currency, lastKnownBalance: new Decimal(b.available_balance).toDP(2), lastSyncAt: new Date() },
          update: { lastKnownBalance: new Decimal(b.available_balance).toDP(2), lastSyncAt: new Date() },
        });
        await prisma.platformLedger.create({
          data: {
            gateway: 'flutterwave', entryType: 'SYNC', amount: new Decimal(b.available_balance).toDP(2),
            currency: b.currency, reference: `SYNC-flutterwave-${Date.now().toString(36)}`, recordedBy: 'CRON',
          },
        });
        results.push({ gateway: 'flutterwave', currency: b.currency, balance: b.available_balance });
      }
    } catch (e) {
      results.push({ gateway: 'flutterwave', error: (e as Error).message });
    }
  }

  res.json({ success: true, message: 'Liquidity sync complete', data: { results } });
}));

/** GET /api/cron/webhook-retry - every minute. */
router.get('/webhook-retry', h(async (_req, res) => {
  const due = await prisma.webhookDeliveryLog.findMany({
    where: {
      status: 'FAILED',
      OR: [{ nextRetryAt: { lte: new Date() } }, { nextRetryAt: null }],
      attemptNumber: { lt: 5 },
    },
    take: 25,
  });

  let delivered = 0;
  for (const log of due) {
    const webhook = await prisma.appWebhook.findUnique({ where: { id: log.webhookId } });
    if (!webhook?.active || !log.payload) continue;
    const signature = createHmac('sha256', webhook.signingSecret).update(log.payload).digest('hex');
    const start = Date.now();
    try {
      const resp = await axios.post(webhook.url, log.payload, {
        headers: { 'Content-Type': 'application/json', 'X-ePay-Signature': signature },
        timeout: 8000,
      });
      await prisma.webhookDeliveryLog.create({
        data: {
          webhookId: log.webhookId, appId: log.appId, eventId: log.eventId, eventType: log.eventType,
          targetUrl: log.targetUrl, payload: log.payload, status: 'DELIVERED',
          httpStatusCode: resp.status, attemptNumber: log.attemptNumber + 1, durationMs: BigInt(Date.now() - start),
        },
      });
      await prisma.appWebhook.update({ where: { id: webhook.id }, data: { successCount: { increment: 1 }, lastDeliveryStatus: 'DELIVERED' } });
      delivered++;
    } catch (e) {
      const err = e as { response?: { status: number }; message: string };
      await prisma.webhookDeliveryLog.create({
        data: {
          webhookId: log.webhookId, appId: log.appId, eventId: log.eventId, eventType: log.eventType,
          targetUrl: log.targetUrl, payload: log.payload, status: 'FAILED',
          httpStatusCode: err.response?.status, errorMessage: err.message.slice(0, 500),
          attemptNumber: log.attemptNumber + 1, durationMs: BigInt(Date.now() - start),
          nextRetryAt: new Date(Date.now() + 2 ** (log.attemptNumber + 1) * 60_000),
        },
      });
    }
  }

  res.json({ success: true, message: 'Webhook retry pass complete', data: { attempted: due.length, delivered } });
}));

/** GET /api/cron/maintenance-batch - monthly (Vercel Cron, 1st 00:30). */
router.get('/maintenance-batch', h(async (req, res) => {
  const limit = Math.min(Number(req.query.limit ?? 500), 500);
  const batchId = randomUUID();
  const now = new Date();
  const prevMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));

  const configs = await prisma.maintenanceFeeConfig.findMany({ where: { isActive: true } });
  if (!configs.length) {
    return res.json({ success: true, message: 'No active maintenance fee configs', data: { batchId, charged: 0, debts: 0, processed: 0 } });
  }

  const activities = await prisma.userMonthlyActivity.findMany({
    where: { monthYear: prevMonth, hasActivity: true, processed: false },
    take: limit,
  });

  let charged = 0;
  let debtCount = 0;

  for (const act of activities) {
    const cfg = configs.find((c) => c.currencyCode === act.currencyCode);
    if (!cfg) continue;
    const userId = Number(act.userId);
    const volume = new Decimal(act.totalVolume as unknown as string);

    let fee: Decimal;
    if (cfg.feeType === 'FLAT' && cfg.feeAmount) {
      fee = new Decimal(cfg.feeAmount as unknown as string);
    } else if (cfg.feeType === 'PERCENTAGE' && cfg.feePercentage) {
      fee = volume.times(new Decimal(cfg.feePercentage as unknown as string)).dividedBy(100);
      if (cfg.minimumFee) fee = Decimal.max(fee, new Decimal(cfg.minimumFee as unknown as string));
      if (cfg.maximumFee) fee = Decimal.min(fee, new Decimal(cfg.maximumFee as unknown as string));
    } else {
      continue;
    }
    if (fee.lte(0)) continue;

    let status = 'PAID';
    let deducted = new Decimal(0);
    let debt = new Decimal(0);

    try {
      const result = await debitWallet(userId, act.currencyCode, fee);
      deducted = fee;
      status = 'PAID';
      void result;
    } catch {
      status = 'PENDING_DEBT';
      debt = fee;
      debtCount++;
      await prisma.userDebt.upsert({
        where: { userId_currencyCode: { userId: act.userId, currencyCode: act.currencyCode } },
        create: { userId: act.userId, currencyCode: act.currencyCode, totalDebt: fee.toDP(4), lastActivityDate: new Date() },
        update: { totalDebt: { increment: fee.toDP(4) }, lastActivityDate: new Date() },
      });
    }
    if (status === 'PAID') charged++;

    await prisma.maintenanceFeeTransaction.create({
      data: {
        userId: act.userId,
        currencyCode: act.currencyCode,
        monthYear: act.monthYear,
        feeAmount: fee.toDP(4),
        feeType: cfg.feeType,
        status,
        deductedAmount: deducted.toDP(4),
        debtAmount: debt.toDP(4),
        repaid: status === 'PAID',
        repaidAt: status === 'PAID' ? new Date() : null,
        referenceId: `MNT-${Date.now().toString(36)}-${userId}`,
        batchId,
      },
    });

    await prisma.maintenanceFeeAuditLog.create({
      data: {
        batchId,
        userId: act.userId,
        action: status === 'PAID' ? 'FEE_CHARGED' : 'DEBT_RECORDED',
        details: JSON.stringify({ fee: fee.toString(), currency: act.currencyCode }),
        status,
      },
    });

    await prisma.userMonthlyActivity.update({ where: { id: act.id }, data: { processed: true } });
  }

  await prisma.maintenanceFeeAuditLog.create({
    data: {
      batchId,
      action: 'BATCH_COMPLETE',
      details: JSON.stringify({ processed: activities.length, charged, debts: debtCount, month: prevMonth.toISOString().slice(0, 7) }),
      status: 'COMPLETED',
    },
  });

  res.json({
    success: true,
    message: 'Maintenance batch complete',
    data: { batchId, processed: activities.length, charged, debts: debtCount, remaining: limit - activities.length > 0 },
  });
}));

export default router;
