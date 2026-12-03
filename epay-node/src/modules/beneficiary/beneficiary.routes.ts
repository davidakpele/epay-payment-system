import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { beneficiaryService as svc } from './beneficiary.service';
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

/** userId in path must equal the JWT user, or requester is ADMIN/SUPER_USER. */
function canAccessUser(req: Request, userId: number) {
  return user(req).userId === userId || isAdmin(req);
}

/** Fetch a beneficiary row and enforce owner-or-admin. */
async function ownedOrAdmin(req: Request, id: string) {
  const row = await prisma.beneficiary.findUnique({ where: { id: BigInt(id) } });
  if (!row) throw NotFound('Beneficiary not found');
  if (!canAccessUser(req, Number(row.userId))) {
    throw Forbidden('You can only access your own beneficiaries');
  }
  return row;
}

// POST /beneficiaries/create
router.post('/create', h(async (req, res) => {
  const parsed = svc.createBeneficiarySchema.parse(req.body ?? {});
  res.status(201).json(await svc.create(user(req).userId, parsed));
}));

// GET /beneficiaries/:userId/all
router.get('/:userId(\\d+)/all', h(async (req, res) => {
  const target = Number(req.params.userId);
  if (!canAccessUser(req, target)) throw Forbidden('You can only view your own beneficiaries');
  res.json(await svc.listAll(target));
}));

// GET /beneficiaries/:userId/type/:type
router.get('/:userId(\\d+)/type/:type', h(async (req, res) => {
  const target = Number(req.params.userId);
  if (!canAccessUser(req, target)) throw Forbidden('You can only view your own beneficiaries');
  res.json(await svc.listByType(target, req.params.type));
}));

// GET /beneficiaries/:userId/search?q=
router.get('/:userId(\\d+)/search', h(async (req, res) => {
  const target = Number(req.params.userId);
  if (!canAccessUser(req, target)) throw Forbidden('You can only view your own beneficiaries');
  const q = z.string().min(1).max(100).parse(String(req.query.q ?? ''));
  res.json(await svc.search(target, q));
}));

// GET /beneficiaries/:userId/username/:recipientUsername
router.get('/:userId(\\d+)/username/:recipientUsername', h(async (req, res) => {
  const target = Number(req.params.userId);
  if (!canAccessUser(req, target)) throw Forbidden('You can only view your own beneficiaries');
  res.json(await svc.listByUsername(target, req.params.recipientUsername));
}));

// GET /beneficiaries/:id (owner or admin)
router.get('/:id(\\d+)', h(async (req, res) => {
  await ownedOrAdmin(req, req.params.id);
  const dto = await svc.getById(BigInt(req.params.id));
  res.json({ success: true, message: 'Beneficiary fetched', data: dto });
}));

// GET /beneficiaries/:id/verify (owner - re-resolve bank details)
router.get('/:id(\\d+)/verify', h(async (req, res) => {
  await ownedOrAdmin(req, req.params.id);
  res.json(await svc.verify(BigInt(req.params.id)));
}));

// PUT /beneficiaries/:id (owner)
router.put('/:id(\\d+)', h(async (req, res) => {
  const row = await prisma.beneficiary.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!row) throw NotFound('Beneficiary not found');
  if (Number(row.userId) !== user(req).userId) throw Forbidden('You can only update your own beneficiaries');
  const parsed = svc.updateBeneficiarySchema.parse(req.body ?? {});
  res.json(await svc.update(row.id, parsed));
}));

// DELETE /beneficiaries/bulk (body { ids: number[] }) - keep before /:id
router.delete('/bulk', h(async (req, res) => {
  const requester = user(req);
  const parsed = svc.bulkDeleteSchema.parse(req.body ?? {});
  const rows = await prisma.beneficiary.findMany({
    where: { id: { in: parsed.ids.map((i) => BigInt(i)) } },
  });
  const foreign = rows.find((r) => Number(r.userId) !== requester.userId);
  if (foreign && !isAdmin(req)) {
    void foreign;
    throw Forbidden('You can only delete your own beneficiaries');
  }
  res.json(await svc.bulkDelete(requester.userId, parsed.ids, isAdmin(req)));
}));

// DELETE /beneficiaries/:id (owner)
router.delete('/:id(\\d+)', h(async (req, res) => {
  const row = await prisma.beneficiary.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!row) throw NotFound('Beneficiary not found');
  if (Number(row.userId) !== user(req).userId) throw Forbidden('You can only delete your own beneficiaries');
  res.json(await svc.remove(row.id));
}));

export default router;
