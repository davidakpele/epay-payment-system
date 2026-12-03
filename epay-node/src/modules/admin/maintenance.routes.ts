import { Router } from 'express';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { randomUUID } from 'crypto';
import { prisma } from '../../lib/prisma';
import { requireRole } from '../../common/middleware/auth';
import { NotFound, BadRequest } from '../../common/errors';
import { h, paged, paginationMeta } from './admin.utils';
import { debitWallet } from '../../common/services/wallet-core';

const router = Router();

router.use(requireRole('ADMIN', 'SUPER_USER'));

// -- Overview --
router.get('/overview', h(async (_req, res) => {
  const [configs, pending, debtAgg, activeUsers] = await Promise.all([
    prisma.maintenanceFeeConfig.findMany({ where: { isActive: true } }),
    prisma.maintenanceFeeTransaction.count({ where: { status: { in: ['PENDING', 'PENDING_DEBT'] } } }),
    prisma.userDebt.aggregate({ where: { status: 'ACTIVE' }, _sum: { totalDebt: true } }),
    prisma.user.count({ where: { enabled: true } }),
  ]);
  res.json({
    success: true,
    data: {
      activeConfigs: configs.length,
      configs,
      pendingTransactions: pending,
      totalDebts: new Decimal(debtAgg._sum.totalDebt as unknown as string ?? 0).toFixed(2),
      activeUsers,
    },
  });
}));

// -- Fee configs --
const feeConfigSchema = z.object({
  currencyCode: z.string().min(2).max(3).transform((s) => s.toUpperCase()),
  feeType: z.enum(['FLAT', 'PERCENTAGE']),
  feeAmount: z.string().or(z.number()).optional(),
  feePercentage: z.string().or(z.number()).optional(),
  minimumFee: z.string().or(z.number()).optional(),
  maximumFee: z.string().or(z.number()).optional(),
});

router.get('/fee-configs', h(async (_req, res) => {
  res.json({ success: true, data: await prisma.maintenanceFeeConfig.findMany({ orderBy: { currencyCode: 'asc' } }) });
}));

router.post('/fee-configs', h(async (req, res) => {
  const parsed = feeConfigSchema.parse(req.body ?? {});
  if (parsed.feeType === 'FLAT' && parsed.feeAmount === undefined) throw BadRequest('feeAmount required for FLAT');
  if (parsed.feeType === 'PERCENTAGE' && parsed.feePercentage === undefined) throw BadRequest('feePercentage required for PERCENTAGE');
  const created = await prisma.maintenanceFeeConfig.create({
    data: {
      currencyCode: parsed.currencyCode,
      feeType: parsed.feeType,
      feeAmount: parsed.feeAmount != null ? new Decimal(String(parsed.feeAmount)).toDP(4) : null,
      feePercentage: parsed.feePercentage != null ? new Decimal(String(parsed.feePercentage)).toDP(2) : null,
      minimumFee: parsed.minimumFee != null ? new Decimal(String(parsed.minimumFee)).toDP(4) : null,
      maximumFee: parsed.maximumFee != null ? new Decimal(String(parsed.maximumFee)).toDP(4) : null,
      isActive: true,
    },
  });
  res.status(201).json({ success: true, message: 'Fee config created', data: created });
}));

router.put('/fee-configs/:id(\\d+)', h(async (req, res) => {
  const existing = await prisma.maintenanceFeeConfig.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!existing) throw NotFound('Fee config not found');
  const b = req.body ?? {};
  await prisma.maintenanceFeeConfig.update({
    where: { id: existing.id },
    data: {
      ...(b.feeAmount !== undefined ? { feeAmount: new Decimal(String(b.feeAmount)).toDP(4) } : {}),
      ...(b.feePercentage !== undefined ? { feePercentage: new Decimal(String(b.feePercentage)).toDP(2) } : {}),
      ...(b.minimumFee !== undefined ? { minimumFee: new Decimal(String(b.minimumFee)).toDP(4) } : {}),
      ...(b.maximumFee !== undefined ? { maximumFee: new Decimal(String(b.maximumFee)).toDP(4) } : {}),
    },
  });
  res.json({ success: true, message: 'Fee config updated' });
}));

router.patch('/fee-configs/:id(\\d+)/amount', h(async (req, res) => {
  const parsed = z.object({ feeAmount: z.string().or(z.number()) }).parse(req.body ?? {});
  await prisma.maintenanceFeeConfig.update({
    where: { id: BigInt(req.params.id) },
    data: { feeAmount: new Decimal(String(parsed.feeAmount)).toDP(4) },
  });
  res.json({ success: true, message: 'Fee amount updated' });
}));

router.patch('/fee-configs/:id(\\d+)/:action(enable|disable)', h(async (req, res) => {
  await prisma.maintenanceFeeConfig.update({
    where: { id: BigInt(req.params.id) },
    data: { isActive: req.params.action === 'enable' },
  });
  res.json({ success: true, message: `Fee config ${req.params.action}d` });
}));

// -- Maintenance transactions --
router.get('/transactions', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const monthYear = req.query.monthYear ? new Date(req.query.monthYear as string) : undefined;
  const where = {
    ...(req.query.userId ? { userId: BigInt(req.query.userId as string) } : {}),
    ...(req.query.status ? { status: req.query.status as string } : {}),
    ...(monthYear ? { monthYear } : {}),
  };
  const [rows, total] = await Promise.all([
    prisma.maintenanceFeeTransaction.findMany({ where, orderBy: { id: 'desc' }, skip, take }),
    prisma.maintenanceFeeTransaction.count({ where }),
  ]);
  res.json({ success: true, data: { transactions: rows, pagination: paginationMeta(total, page, limit) } });
}));

router.get('/transactions/:id(\\d+)', h(async (req, res) => {
  const row = await prisma.maintenanceFeeTransaction.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!row) throw NotFound('Maintenance transaction not found');
  res.json({ success: true, data: row });
}));

router.get('/transactions/reference/:ref', h(async (req, res) => {
  const row = await prisma.maintenanceFeeTransaction.findUnique({ where: { referenceId: req.params.ref } });
  if (!row) throw NotFound('Maintenance transaction not found');
  res.json({ success: true, data: row });
}));

router.get('/transactions/month/:month(\\d{4}-\\d{2})', h(async (req, res) => {
  const month = new Date(`${req.params.month}-01T00:00:00Z`);
  const rows = await prisma.maintenanceFeeTransaction.findMany({ where: { monthYear: month } });
  res.json({
    success: true,
    data: {
      count: rows.length,
      byCurrency: rows.reduce<Record<string, { count: number; total: string; debts: string }>>((acc, r) => {
        const c = r.currencyCode;
        acc[c] ??= { count: 0, total: '0', debts: '0' };
        acc[c].count++;
        acc[c].total = new Decimal(acc[c].total).plus(r.feeAmount as unknown as string).toFixed(2);
        acc[c].debts = new Decimal(acc[c].debts).plus(r.debtAmount as unknown as string ?? 0).toFixed(2);
        return acc;
      }, {}),
    },
  });
}));

router.get('/transactions/user/:userId(\\d+)', h(async (req, res) => {
  const rows = await prisma.maintenanceFeeTransaction.findMany({ where: { userId: BigInt(req.params.userId) }, orderBy: { id: 'desc' } });
  res.json({ success: true, data: rows });
}));

router.post('/transactions/waive', h(async (req, res) => {
  const parsed = z.object({ maintenanceTransactionId: z.number().int().positive() }).parse(req.body ?? {});
  const txn = await prisma.maintenanceFeeTransaction.findUnique({ where: { id: BigInt(parsed.maintenanceTransactionId) } });
  if (!txn) throw NotFound('Maintenance transaction not found');
  await prisma.maintenanceFeeTransaction.update({
    where: { id: txn.id },
    data: { status: 'WAIVED', repaid: true, repaidAt: new Date(), adminNotes: 'Waived by admin' },
  });
  if (Number(txn.debtAmount ?? 0) > 0) {
    await prisma.userDebt.updateMany({
      where: { userId: txn.userId, currencyCode: txn.currencyCode },
      data: { totalRepaid: { increment: new Decimal(txn.debtAmount as unknown as string).toDP(4) } },
    });
  }
  await prisma.maintenanceFeeAuditLog.create({
    data: { batchId: txn.batchId ?? 'MANUAL', userId: txn.userId, action: 'WAIVED', details: JSON.stringify({ referenceId: txn.referenceId }), status: 'WAIVED' },
  });
  res.json({ success: true, message: 'Fee waived' });
}));

// -- Debts --
router.get('/debts/summary', h(async (_req, res) => {
  const agg = await prisma.userDebt.aggregate({ where: { status: 'ACTIVE' }, _sum: { totalDebt: true, totalRepaid: true }, _count: { id: true } });
  res.json({
    success: true,
    data: {
      activeDebtors: agg._count.id,
      totalDebt: new Decimal(agg._sum.totalDebt as unknown as string ?? 0).toFixed(2),
      totalRepaid: new Decimal(agg._sum.totalRepaid as unknown as string ?? 0).toFixed(2),
    },
  });
}));

router.get('/debts/aging', h(async (_req, res) => {
  const debts = await prisma.userDebt.findMany({ where: { status: 'ACTIVE' } });
  const buckets = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 } as Record<string, number>;
  for (const d of debts) {
    const days = d.lastActivityDate ? Math.floor((Date.now() - d.lastActivityDate.getTime()) / 86400000) : 0;
    if (days <= 30) buckets['0-30']++;
    else if (days <= 60) buckets['31-60']++;
    else if (days <= 90) buckets['61-90']++;
    else buckets['90+']++;
  }
  res.json({ success: true, data: { buckets, total: debts.length } });
}));

router.get('/debts/user/:userId(\\d+)', h(async (req, res) => {
  const rows = await prisma.userDebt.findMany({ where: { userId: BigInt(req.params.userId) } });
  res.json({ success: true, data: rows });
}));

router.get('/debts', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const where = { status: 'ACTIVE' as const };
  const [rows, total] = await Promise.all([
    prisma.userDebt.findMany({ where, orderBy: { totalDebt: 'desc' }, skip, take }),
    prisma.userDebt.count({ where }),
  ]);
  res.json({ success: true, data: { debts: rows, pagination: paginationMeta(total, page, limit) } });
}));

// -- User composite profile --
router.get('/users/:userId(\\d+)/profile', h(async (req, res) => {
  const userId = BigInt(req.params.userId);
  const [u, wallet, activity, debts] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, include: { record: true } }),
    prisma.wallet.findUnique({ where: { userId }, include: { balances: true } }),
    prisma.userMonthlyActivity.findMany({ where: { userId }, orderBy: { monthYear: 'desc' }, take: 12 }),
    prisma.userDebt.findMany({ where: { userId } }),
  ]);
  if (!u) throw NotFound('User not found');
  res.json({ success: true, data: { user: u, wallet, activity, debts } });
}));

// -- Reports --
router.get('/reports/monthly', h(async (req, res) => {
  const month = req.query.month ? new Date(`${req.query.month}-01T00:00:00Z`) : new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1);
  const rows = await prisma.maintenanceFeeTransaction.findMany({ where: { monthYear: month } });
  res.json({
    success: true,
    data: {
      month: month.toISOString().slice(0, 7),
      count: rows.length,
      totalCharged: rows.reduce((s, r) => s + Number(r.deductedAmount ?? 0), 0),
      totalDebt: rows.reduce((s, r) => s + Number(r.debtAmount ?? 0), 0),
    },
  });
}));

router.get('/reports/debt-aging', h(async (_req, res) => {
  res.json({ success: true, data: { note: 'see /debts/aging' } });
}));

router.get('/reports/summary', h(async (_req, res) => {
  const [totalTxns, agg] = await Promise.all([
    prisma.maintenanceFeeTransaction.count(),
    prisma.maintenanceFeeTransaction.aggregate({ _sum: { feeAmount: true, deductedAmount: true, debtAmount: true } }),
  ]);
  res.json({
    success: true,
    data: {
      totalTransactions: totalTxns,
      totalFees: new Decimal(agg._sum.feeAmount as unknown as string ?? 0).toFixed(2),
      totalDeducted: new Decimal(agg._sum.deductedAmount as unknown as string ?? 0).toFixed(2),
      totalDebt: new Decimal(agg._sum.debtAmount as unknown as string ?? 0).toFixed(2),
    },
  });
}));

// -- Activity --
router.get('/activity', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const [rows, total] = await Promise.all([
    prisma.userMonthlyActivity.findMany({ orderBy: { id: 'desc' }, skip, take }),
    prisma.userMonthlyActivity.count(),
  ]);
  res.json({ success: true, data: { activity: rows, pagination: paginationMeta(total, page, limit) } });
}));

router.get('/activity/user/:userId(\\d+)', h(async (req, res) => {
  const rows = await prisma.userMonthlyActivity.findMany({ where: { userId: BigInt(req.params.userId) }, orderBy: { monthYear: 'desc' } });
  res.json({ success: true, data: rows });
}));

// -- Audit --
router.get('/audit', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const where = req.query.batchId ? { batchId: req.query.batchId as string } : {};
  const [rows, total] = await Promise.all([
    prisma.maintenanceFeeAuditLog.findMany({ where, orderBy: { id: 'desc' }, skip, take }),
    prisma.maintenanceFeeAuditLog.count({ where }),
  ]);
  res.json({ success: true, data: { audit: rows, pagination: paginationMeta(total, page, limit) } });
}));

router.get('/audit/batch/:batchId/stats', h(async (req, res) => {
  const rows = await prisma.maintenanceFeeAuditLog.findMany({ where: { batchId: req.params.batchId } });
  res.json({
    success: true,
    data: {
      entries: rows.length,
      charged: rows.filter((r) => r.action === 'FEE_CHARGED').length,
      debts: rows.filter((r) => r.action === 'DEBT_RECORDED').length,
      completed: rows.some((r) => r.action === 'BATCH_COMPLETE'),
    },
  });
}));

router.get('/audit/batch/:batchId', h(async (req, res) => {
  const rows = await prisma.maintenanceFeeAuditLog.findMany({ where: { batchId: req.params.batchId }, orderBy: { id: 'asc' } });
  res.json({ success: true, data: rows });
}));

router.get('/audit/failures', h(async (_req, res) => {
  const rows = await prisma.maintenanceFeeAuditLog.findMany({
    where: { OR: [{ status: 'FAILED' }, { errorMessage: { not: null } }] },
    orderBy: { id: 'desc' }, take: 100,
  });
  res.json({ success: true, data: rows });
}));

// -- Manual batch trigger (same logic as cron) --
router.post('/batch/trigger', h(async (req, res) => {
  const limit = Math.min(Number((req.body ?? {}).limit ?? 500), 500);
  const batchId = randomUUID();
  const now = new Date();
  const prevMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));

  const configs = await prisma.maintenanceFeeConfig.findMany({ where: { isActive: true } });
  const activities = await prisma.userMonthlyActivity.findMany({
    where: { monthYear: prevMonth, hasActivity: true, processed: false },
    take: limit,
  });

  let charged = 0, debtCount = 0;
  for (const act of activities) {
    const cfg = configs.find((c) => c.currencyCode === act.currencyCode);
    if (!cfg) continue;
    const userId = Number(act.userId);
    const volume = new Decimal(act.totalVolume as unknown as string);
    let fee: Decimal;
    if (cfg.feeType === 'FLAT' && cfg.feeAmount) fee = new Decimal(cfg.feeAmount as unknown as string);
    else if (cfg.feeType === 'PERCENTAGE' && cfg.feePercentage) {
      fee = volume.times(new Decimal(cfg.feePercentage as unknown as string)).dividedBy(100);
      if (cfg.minimumFee) fee = Decimal.max(fee, new Decimal(cfg.minimumFee as unknown as string));
      if (cfg.maximumFee) fee = Decimal.min(fee, new Decimal(cfg.maximumFee as unknown as string));
    } else continue;
    if (fee.lte(0)) continue;

    let status = 'PAID', debt = new Decimal(0);
    try {
      await debitWallet(userId, act.currencyCode, fee);
      charged++;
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

    await prisma.maintenanceFeeTransaction.create({
      data: {
        userId: act.userId, currencyCode: act.currencyCode, monthYear: act.monthYear,
        feeAmount: fee.toDP(4), feeType: cfg.feeType, status,
        deductedAmount: status === 'PAID' ? fee.toDP(4) : new Decimal(0).toDP(4),
        debtAmount: debt.toDP(4), repaid: status === 'PAID', repaidAt: status === 'PAID' ? new Date() : null,
        referenceId: `MNT-${Date.now().toString(36)}-${userId}`, batchId,
      },
    });
    await prisma.userMonthlyActivity.update({ where: { id: act.id }, data: { processed: true } });
  }

  await prisma.maintenanceFeeAuditLog.create({
    data: {
      batchId, action: 'BATCH_COMPLETE',
      details: JSON.stringify({ processed: activities.length, charged, debts: debtCount }),
      status: 'COMPLETED',
    },
  });

  res.json({ success: true, message: 'Batch triggered', data: { batchId, processed: activities.length, charged, debts: debtCount } });
}));

export default router;
