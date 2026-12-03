import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { bankService as svc } from './bank.service';
import { type AuthedRequest } from '../../common/middleware/auth';
import { Forbidden, NotFound } from '../../common/errors';
import { prisma } from '../../lib/prisma';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

function user(req: Request) {
  return (req as AuthedRequest).user!;
}

function isAdmin(req: Request) {
  return ['ADMIN', 'SUPER_USER'].includes(user(req).role);
}

function canAccessUser(req: Request, userId: number) {
  return user(req).userId === userId || isAdmin(req);
}

// GET /bank/list - Paystack bank list (static fallback)
router.get('/list', h(async (_req, res) => {
  res.json(await svc.bankList());
}));

// GET /bank/verify?accountNumber=&bankCode= - resolve account name
router.get('/verify', h(async (req, res) => {
  const q = z
    .object({
      accountNumber: z.string().regex(/^\d{6,20}$/),
      bankCode: z.string().min(2).max(20),
    })
    .parse(req.query ?? {});
  res.json(await svc.verifyAccount(q.accountNumber, q.bankCode));
}));

// POST /bank - add a bank account (userId from JWT)
router.post('/', h(async (req, res) => {
  const parsed = svc.addBankSchema.parse(req.body ?? {});
  res.status(201).json(await svc.addBankAccount(user(req).userId, parsed));
}));

// GET /bank/user/:userId - list a user's accounts (owner or admin)
router.get('/user/:userId(\\d+)', h(async (req, res) => {
  const target = Number(req.params.userId);
  if (!canAccessUser(req, target)) return res.status(403).json({ success: false, message: 'Forbidden' });
  res.json(await svc.listForUser(target));
}));

// GET /bank/:id - single account (owner or admin)
router.get('/:id(\\d+)', h(async (req, res) => {
  const row = await prisma.userBankList.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!row) throw NotFound('Bank account not found');
  if (!canAccessUser(req, Number(row.userId))) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  res.json(await svc.getById(row.id));
}));

// DELETE /bank - bulk delete (body { ids: number[] }, owner-only rows)
router.delete('/', h(async (req, res) => {
  const requester = user(req);
  const parsed = svc.bulkDeleteSchema.parse(req.body ?? {});

  const rows = await prisma.userBankList.findMany({
    where: { id: { in: parsed.ids.map((i) => BigInt(i)) } },
  });
  const foreign = rows.find((r) => Number(r.userId) !== requester.userId);
  if (foreign && !isAdmin(req)) {
    void foreign;
    throw Forbidden('You can only delete your own bank accounts');
  }

  res.json(await svc.bulkDelete(requester.userId, parsed.ids, isAdmin(req)));
}));

export default router;
