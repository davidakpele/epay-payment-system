import { Router, Request, Response } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { prisma } from '../../lib/prisma';
import { requireRole } from '../../common/middleware/auth';
import { NotFound, BadRequest } from '../../common/errors';
import { h, user, isStaff, paged, paginationMeta } from './admin.utils';

const router = Router();

const createStaffSchema = z.object({
  email: z.string().email(),
  username: z.string().min(3).max(50).regex(/^[a-zA-Z0-9_.]+$/),
  password: z.string().min(8),
  role: z.enum(['ADMIN', 'CUSTOMER_SERVICE', 'EDITOR', 'USER']),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
});

// GET /admin/users - search (staff-readable)
router.get('/', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const q = (req.query.q as string) ?? '';
  const where = {
    ...(q ? { OR: [{ email: { contains: q, mode: 'insensitive' as const } }, { username: { contains: q, mode: 'insensitive' as const } }] } : {}),
    ...(req.query.role ? { role: req.query.role as string } : {}),
    ...(req.query.kycStatus ? { kycStatus: req.query.kycStatus as string } : {}),
  };
  const [users, total] = await Promise.all([
    prisma.user.findMany({ where, orderBy: { id: 'desc' }, skip, take, include: { record: true } }),
    prisma.user.count({ where }),
  ]);
  res.json({
    success: true,
    data: {
      users: users.map((u) => ({
        userId: Number(u.id), email: u.email, username: u.username, role: u.role,
        kycTier: u.kycTier, kycStatus: u.kycStatus, enabled: u.enabled, accountLocked: u.accountLocked,
        lastLoginAt: u.lastLoginAt, createdAt: u.createdAt,
        fullName: u.record ? `${u.record.firstName} ${u.record.lastName}` : undefined,
      })),
      pagination: paginationMeta(total, page, limit),
    },
  });
}));

// GET /admin/users/stats
router.get('/stats', h(async (_req, res) => {
  const [totalUsers, enabled, locked, pendingKyc, byRoleRaw] = await Promise.all([
    prisma.user.count(),
    prisma.user.count({ where: { enabled: true } }),
    prisma.user.count({ where: { accountLocked: true } }),
    prisma.user.count({ where: { kycStatus: 'PENDING' } }),
    prisma.user.groupBy({ by: ['role'], _count: { role: true } }),
  ]);
  res.json({
    success: true,
    data: {
      totalUsers, enabled, locked, pendingKyc,
      byRole: Object.fromEntries(byRoleRaw.map((g) => [g.role, g._count.role])),
    },
  });
}));

// GET /admin/users/:userId
router.get('/:userId(\\d+)', h(async (req, res) => {
  const u = await prisma.user.findUnique({
    where: { id: BigInt(req.params.userId) },
    include: { record: true, settings: true, wallet: { include: { balances: true } } },
  });
  if (!u) throw NotFound('User not found');
  res.json({
    success: true,
    data: {
      userId: Number(u.id), email: u.email, username: u.username, role: u.role,
      accountType: u.accountType, kycTier: u.kycTier, kycStatus: u.kycStatus,
      enabled: u.enabled, accountLocked: u.accountLocked, twoFactorEnabled: u.twoFactorEnabled,
      lastLoginAt: u.lastLoginAt, record: u.record, settings: u.settings,
      wallet: u.wallet && { walletId: Number(u.wallet.id), active: u.wallet.active, balances: u.wallet.balances },
    },
  });
}));

// POST /admin/users - create staff
router.post('/', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const parsed = createStaffSchema.parse(req.body ?? {});
  const dup = await prisma.user.findFirst({ where: { OR: [{ email: parsed.email }, { username: parsed.username }] } });
  if (dup) throw BadRequest('Email or username already exists', 'DUPLICATE');
  const created = await prisma.user.create({
    data: {
      userUuid: (await import('crypto')).randomUUID(),
      email: parsed.email, username: parsed.username,
      password: await bcrypt.hash(parsed.password, 10),
      role: parsed.role, accountType: 'PERSONAL',
      kycTier: 'TIER_3', kycStatus: 'APPROVED', enabled: true, emailVerified: true,
      record: { create: { firstName: parsed.firstName, lastName: parsed.lastName, profileComplete: true } },
      settings: { create: {} },
    },
  });
  res.status(201).json({ success: true, message: `${parsed.role} created`, data: { userId: Number(created.id), username: created.username } });
}));

// PUT /admin/users/:userId
router.put('/:userId(\\d+)', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const target = BigInt(req.params.userId);
  const b = req.body ?? {};
  const updated = await prisma.user.update({
    where: { id: target },
    data: {
      ...(b.role !== undefined ? { role: b.role } : {}),
      ...(b.kycTier !== undefined ? { kycTier: b.kycTier } : {}),
      ...(b.kycStatus !== undefined ? { kycStatus: b.kycStatus } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
    },
  });
  res.json({ success: true, message: 'User updated', data: { userId: Number(updated.id) } });
}));

// DELETE /admin/users/:userId (SUPER_USER)
router.delete('/:userId(\\d+)', requireRole('SUPER_USER'), h(async (req, res) => {
  const target = BigInt(req.params.userId);
  const u = await prisma.user.findUnique({ where: { id: target }, include: { wallet: true } });
  if (!u) throw NotFound('User not found');
  if (u.role === 'SUPER_USER') throw BadRequest('Cannot delete a super admin', 'FORBIDDEN');
  if (u.wallet) {
    await prisma.currencyBalance.deleteMany({ where: { walletId: u.wallet.id } });
    await prisma.walletSettings.deleteMany({ where: { walletId: u.wallet.id } });
    await prisma.wallet.delete({ where: { id: u.wallet.id } });
  }
  await prisma.userRecord.deleteMany({ where: { userId: target } });
  await prisma.userAccountSettings.deleteMany({ where: { userId: target } });
  await prisma.user.delete({ where: { id: target } });
  res.json({ success: true, message: 'User deleted' });
}));

// POST /admin/users/:userId/block|unblock|lock|unlock
async function blockUnblock(req: Request, block: boolean) {
  const target = BigInt(req.params.userId);
  await prisma.user.update({ where: { id: target }, data: { enabled: !block } });
  await prisma.userAccountCaseReport.create({
    data: {
      username: user(req).username, userId: target,
      reasons: (req.body ?? {}).reason ?? `Admin ${block ? 'block' : 'unblock'}`,
      action: block ? 'BLOCK' : 'UNBLOCK',
    },
  });
}
router.post('/:userId(\\d+)/block', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  await blockUnblock(req, true);
  res.json({ success: true, message: 'User blocked' });
}));
router.post('/:userId(\\d+)/unblock', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  await blockUnblock(req, false);
  res.json({ success: true, message: 'User unblocked' });
}));
router.post('/:userId(\\d+)/lock', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  await prisma.user.update({
    where: { id: BigInt(req.params.userId) },
    data: { accountLocked: true, accountLockedAt: new Date(), accountLockedReason: (req.body ?? {}).reason ?? 'Locked by admin' },
  });
  res.json({ success: true, message: 'Account locked' });
}));
router.post('/:userId(\\d+)/unlock', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  await prisma.user.update({
    where: { id: BigInt(req.params.userId) },
    data: { accountLocked: false, accountLockedAt: null, accountLockedReason: null },
  });
  res.json({ success: true, message: 'Account unlocked' });
}));

export default router;
