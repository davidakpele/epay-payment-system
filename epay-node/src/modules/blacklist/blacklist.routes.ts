import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { requireRole, type AuthedRequest } from '../../common/middleware/auth';
import { BadRequest, NotFound } from '../../common/errors';
import { prisma } from '../../lib/prisma';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

// -- Schemas ---------------------------------------------------

const createSchema = z.object({
  type: z.enum(['USER', 'IP', 'ACCOUNT', 'DEVICE']),
  value: z.string().min(1).max(255),
  reason: z.string().max(500).optional(),
  expiresAt: z.coerce.date().optional(),
});

// -- Helpers ---------------------------------------------------

function isLive(entry: { active: boolean; expiresAt: Date | null }): boolean {
  if (!entry.active) return false;
  if (entry.expiresAt && entry.expiresAt.getTime() <= Date.now()) return false;
  return true;
}

async function findBlocked(type: 'USER' | 'IP' | 'ACCOUNT' | 'DEVICE', value: string) {
  const entries = await prisma.blacklistEntry.findMany({ where: { type, value } });
  return entries.find(isLive) ?? null;
}

// POST /blacklist - add an entry (ADMIN/SUPER_USER)
router.post('/', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const parsed = createSchema.parse(req.body ?? {});

  const existing = await prisma.blacklistEntry.findFirst({ where: { type: parsed.type, value: parsed.value } });
  if (existing && isLive(existing)) {
    return res.json({
      success: true,
      message: 'Entry already blacklisted',
      data: { id: Number(existing.id), type: existing.type, value: existing.value, active: existing.active },
    });
  }

  // For USER entries also record the user id when the value resolves to a username.
  let userId: bigint | null = null;
  if (parsed.type === 'USER') {
    const u = await prisma.user.findUnique({ where: { username: parsed.value } });
    if (!u && /^\d+$/.test(parsed.value)) {
      const byId = await prisma.user.findUnique({ where: { id: BigInt(parsed.value) } });
      if (byId) userId = byId.id;
    } else if (u) {
      userId = u.id;
    }
    if (!u && userId === null) {
      throw BadRequest('No user exists with that username/id', 'USER_NOT_FOUND');
    }
  }

  const created = await prisma.blacklistEntry.create({
    data: {
      type: parsed.type,
      value: parsed.value,
      userId,
      reason: parsed.reason,
      addedBy: user(req).username,
      expiresAt: parsed.expiresAt ?? null,
    },
  });

  res.status(201).json({
    success: true,
    message: `${parsed.type} blacklisted`,
    data: { id: Number(created.id), type: created.type, value: created.value, expiresAt: created.expiresAt },
  });
}));

// DELETE /blacklist/:id (ADMIN/SUPER_USER)
router.delete('/:id(\\d+)', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const id = BigInt(req.params.id);
  const entry = await prisma.blacklistEntry.findUnique({ where: { id } });
  if (!entry) throw NotFound('Blacklist entry not found');
  await prisma.blacklistEntry.delete({ where: { id } });
  res.json({ success: true, message: 'Blacklist entry removed' });
}));

// GET /blacklist/check/account/:userId (ADMIN/SUPER_USER)
router.get('/check/account/:userId(\\d+)', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const targetId = BigInt(req.params.userId);
  const target = await prisma.user.findUnique({ where: { id: targetId } });
  if (!target) throw NotFound('User not found');

  // ACCOUNT entries matching any of the user's saved bank account numbers
  const banks = await prisma.userBankList.findMany({ where: { userId: targetId } });
  for (const b of banks) {
    const hit = await findBlocked('ACCOUNT', b.accountNumber);
    if (hit) {
      return res.json({ success: true, data: { blocked: true, reason: hit.reason ?? 'Bank account is blacklisted' } });
    }
  }
  // USER entries matching the user's username or id
  const userHit = (await findBlocked('USER', target.username)) ?? (await findBlocked('USER', String(Number(targetId))));
  if (userHit) {
    return res.json({ success: true, data: { blocked: true, reason: userHit.reason ?? 'User is blacklisted' } });
  }
  res.json({ success: true, data: { blocked: false } });
}));

// GET /blacklist/check/ip/:ip (ADMIN/SUPER_USER)
router.get('/check/ip/:ip', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const ip = String(req.params.ip);
  const hit = await findBlocked('IP', ip);
  res.json({
    success: true,
    data: hit ? { blocked: true, reason: hit.reason ?? 'IP is blacklisted' } : { blocked: false },
  });
}));

export default router;
