import { Router, Request, Response } from 'express';
import bcrypt from 'bcryptjs';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { requireRole } from '../../common/middleware/auth';
import { NotFound, BadRequest } from '../../common/errors';
import { h, paged, paginationMeta } from './admin.utils';

const router = Router();

router.use(requireRole('ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE'));

router.get('/', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const where = {
    ...(req.query.userId ? { userId: BigInt(req.query.userId as string) } : {}),
    ...(req.query.active !== undefined ? { active: req.query.active === 'true' } : {}),
  };
  const [wallets, total] = await Promise.all([
    prisma.wallet.findMany({ where, orderBy: { id: 'desc' }, skip, take, include: { balances: true } }),
    prisma.wallet.count({ where }),
  ]);
  res.json({
    success: true,
    data: {
      wallets: wallets.map((w) => ({
        walletId: Number(w.id), userId: Number(w.userId), active: w.active, createdAt: w.createdAt,
        balances: w.balances.map((b) => ({ currency: b.currencyCode, balance: new Decimal(b.balance as unknown as string).toFixed(2), isDefault: b.isDefault })),
      })),
      pagination: paginationMeta(total, page, limit),
    },
  });
}));

router.get('/frozen', h(async (_req, res) => {
  const wallets = await prisma.wallet.findMany({ where: { active: false }, take: 200, include: { balances: true } });
  res.json({ success: true, data: { wallets, count: wallets.length } });
}));

router.get('/stats', h(async (_req, res) => {
  const [total, active, frozen] = await Promise.all([
    prisma.wallet.count(),
    prisma.wallet.count({ where: { active: true } }),
    prisma.wallet.count({ where: { active: false } }),
  ]);
  const byCurrency = await prisma.currencyBalance.groupBy({
    by: ['currencyCode'],
    _sum: { balance: true },
    _count: { id: true },
  });
  res.json({
    success: true,
    data: {
      total, active, frozen,
      totalBalancesByCurrency: byCurrency.map((g) => ({
        currency: g.currencyCode,
        wallets: g._count.id,
        total: new Decimal(g._sum.balance as unknown as string ?? 0).toFixed(2),
      })),
    },
  });
}));

router.get('/user/:userId(\\d+)', h(async (req, res) => {
  const wallet = await prisma.wallet.findUnique({ where: { userId: BigInt(req.params.userId) }, include: { balances: true, settings: true } });
  if (!wallet) throw NotFound('Wallet not found');
  res.json({
    success: true,
    data: {
      walletId: Number(wallet.id), userId: Number(wallet.userId), active: wallet.active,
      hasPin: wallet.settings?.isSecure ?? false,
      balances: wallet.balances.map((b) => ({ currency: b.currencyCode, balance: new Decimal(b.balance as unknown as string).toFixed(2), isDefault: b.isDefault })),
    },
  });
}));

router.get('/user/:userId(\\d+)/transactions', h(async (req, res) => {
  const wallet = await prisma.wallet.findUnique({ where: { userId: BigInt(req.params.userId) } });
  if (!wallet) throw NotFound('Wallet not found');
  const { skip, take, page, limit } = paged(req);
  const [txns, total] = await Promise.all([
    prisma.transaction.findMany({ where: { walletId: wallet.id }, orderBy: { id: 'desc' }, skip, take }),
    prisma.transaction.count({ where: { walletId: wallet.id } }),
  ]);
  res.json({ success: true, data: { transactions: txns, pagination: paginationMeta(total, page, limit) } });
}));

router.patch('/user/:userId(\\d+)/freeze', h(async (req, res) => {
  await prisma.wallet.update({ where: { userId: BigInt(req.params.userId) }, data: { active: false } });
  res.json({ success: true, message: 'Wallet frozen' });
}));

router.patch('/user/:userId(\\d+)/unfreeze', h(async (req, res) => {
  await prisma.wallet.update({ where: { userId: BigInt(req.params.userId) }, data: { active: true } });
  res.json({ success: true, message: 'Wallet unfrozen' });
}));

const pinSchema = z.object({ pin: z.string().regex(/^\d{4,6}$/) });

router.post('/user/:userId(\\d+)/pin', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const parsed = pinSchema.parse(req.body ?? {});
  const wallet = await prisma.wallet.findUnique({ where: { userId: BigInt(req.params.userId) } });
  if (!wallet) throw NotFound('Wallet not found');
  await prisma.walletSettings.upsert({
    where: { walletId: wallet.id },
    create: { walletId: wallet.id, password: await bcrypt.hash(parsed.pin, 10), isSecure: true },
    update: { password: await bcrypt.hash(parsed.pin, 10), isSecure: true },
  });
  res.json({ success: true, message: 'Wallet PIN reset' });
}));

router.delete('/user/:userId(\\d+)/pin', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const wallet = await prisma.wallet.findUnique({ where: { userId: BigInt(req.params.userId) } });
  if (!wallet) throw NotFound('Wallet not found');
  await prisma.walletSettings.updateMany({ where: { walletId: wallet.id }, data: { password: null, isSecure: false } });
  res.json({ success: true, message: 'Wallet PIN removed' });
}));

export default router;
