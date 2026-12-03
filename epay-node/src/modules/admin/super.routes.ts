import { Router } from 'express';
import { z } from 'zod';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'crypto';
import { prisma } from '../../lib/prisma';
import { requireRole, type AuthedRequest } from '../../common/middleware/auth';
import { NotFound, BadRequest } from '../../common/errors';
import { h, user, paged, paginationMeta } from './admin.utils';

const router = Router();

router.use(requireRole('SUPER_USER'));

const STAFF_ROLES = ['ADMIN', 'CUSTOMER_SERVICE', 'EDITOR'] as const;

const staffSchema = z.object({
  email: z.string().email(),
  username: z.string().min(3).max(50).regex(/^[a-zA-Z0-9_.]+$/),
  password: z.string().min(8),
  role: z.enum(STAFF_ROLES),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
});

const staffDto = (u: { id: bigint; email: string; username: string; role: string; enabled: boolean; lastLoginAt: Date | null; createdAt: Date }) => ({
  staffId: Number(u.id), email: u.email, username: u.username, role: u.role,
  enabled: u.enabled, lastLoginAt: u.lastLoginAt, createdAt: u.createdAt,
});

router.get('/stats', h(async (_req, res) => {
  const [totalUsers, totalWallets, staffByRoleRaw] = await Promise.all([
    prisma.user.count(),
    prisma.wallet.count(),
    prisma.user.groupBy({ by: ['role'], _count: { role: true } }),
  ]);
  res.json({
    success: true,
    data: { totalUsers, totalWallets, staffByRole: Object.fromEntries(staffByRoleRaw.map((g) => [g.role, g._count.role])) },
  });
}));

router.post('/staff', h(async (req, res) => {
  const parsed = staffSchema.parse(req.body ?? {});
  const dup = await prisma.user.findFirst({ where: { OR: [{ email: parsed.email }, { username: parsed.username }] } });
  if (dup) throw BadRequest('Email or username already exists', 'DUPLICATE');
  const created = await prisma.user.create({
    data: {
      userUuid: randomUUID(),
      email: parsed.email, username: parsed.username,
      password: await bcrypt.hash(parsed.password, 10),
      role: parsed.role, accountType: 'PERSONAL',
      kycTier: 'TIER_3', kycStatus: 'APPROVED', enabled: true, emailVerified: true,
      record: { create: { firstName: parsed.firstName, lastName: parsed.lastName, profileComplete: true } },
      settings: { create: {} },
    },
  });
  res.status(201).json({ success: true, message: `${parsed.role} created`, data: staffDto(created) });
}));

router.get('/staff', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const where = { role: { in: [...STAFF_ROLES] } };
  const [staff, total] = await Promise.all([
    prisma.user.findMany({ where, orderBy: { id: 'desc' }, skip, take }),
    prisma.user.count({ where }),
  ]);
  res.json({ success: true, data: { staff: staff.map(staffDto), pagination: paginationMeta(total, page, limit) } });
}));

router.get('/staff/role/:role', h(async (req, res) => {
  const role = req.params.role;
  if (!STAFF_ROLES.includes(role as (typeof STAFF_ROLES)[number])) throw BadRequest('Invalid staff role');
  const staff = await prisma.user.findMany({ where: { role } });
  res.json({ success: true, data: staff.map(staffDto) });
}));

router.get('/staff/:staffId(\\d+)', h(async (req, res) => {
  const s = await prisma.user.findFirst({ where: { id: BigInt(req.params.staffId), role: { in: [...STAFF_ROLES] } } });
  if (!s) throw NotFound('Staff member not found');
  res.json({ success: true, data: staffDto(s) });
}));

router.put('/staff/:staffId(\\d+)', h(async (req, res) => {
  const s = await prisma.user.findFirst({ where: { id: BigInt(req.params.staffId), role: { in: [...STAFF_ROLES] } } });
  if (!s) throw NotFound('Staff member not found');
  const b = req.body ?? {};
  await prisma.user.update({
    where: { id: s.id },
    data: {
      ...(b.email !== undefined ? { email: b.email } : {}),
      ...(b.username !== undefined ? { username: b.username } : {}),
      ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
    },
  });
  res.json({ success: true, message: 'Staff updated' });
}));

router.patch('/staff/:staffId(\\d+)/role', h(async (req, res) => {
  const parsed = z.object({ role: z.enum(STAFF_ROLES) }).parse(req.body ?? {});
  const s = await prisma.user.findFirst({ where: { id: BigInt(req.params.staffId), role: { in: [...STAFF_ROLES] } } });
  if (!s) throw NotFound('Staff member not found');
  await prisma.user.update({ where: { id: s.id }, data: { role: parsed.role } });
  res.json({ success: true, message: `Role changed to ${parsed.role}` });
}));

router.delete('/staff/:staffId(\\d+)', h(async (req, res) => {
  const s = await prisma.user.findFirst({ where: { id: BigInt(req.params.staffId), role: { in: [...STAFF_ROLES] } } });
  if (!s) throw NotFound('Staff member not found');
  await prisma.user.delete({ where: { id: s.id } });
  res.json({ success: true, message: 'Staff member removed' });
}));

export default router;
