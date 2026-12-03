import { Router, Request, Response, NextFunction } from 'express';
import { prisma } from '../../lib/prisma';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { requireRole } from '../../common/middleware/auth';
import { NotFound, BadRequest } from '../../common/errors';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

const currencySchema = z.object({
  code: z.string().min(2).max(10).transform((s) => s.toUpperCase()),
  name: z.string().min(1),
  symbol: z.string().min(1).max(10),
  exchangeRate: z.string().or(z.number()).transform((v) => new Decimal(String(v))),
  decimalPlaces: z.number().int().min(0).max(8).default(2),
  minDeposit: z.string().or(z.number()).optional(),
  minWithdrawal: z.string().or(z.number()).optional(),
  countryCode: z.string().optional(),
  defaultEligible: z.boolean().optional(),
});

// GET /admin/currencies - list all
router.get('/', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const currencies = await prisma.supportedCurrency.findMany({ orderBy: { code: 'asc' } });
  res.json({ success: true, data: currencies });
}));

// GET /admin/currencies/active
router.get('/active', h(async (req, res) => {
  res.json({ success: true, data: await prisma.supportedCurrency.findMany({ where: { active: true }, orderBy: { code: 'asc' } }) });
}));

// GET /admin/currencies/:code - allowed for any authenticated user (used by app)
router.get('/:code', h(async (req, res) => {
  const c = await prisma.supportedCurrency.findUnique({ where: { code: req.params.code.toUpperCase() } });
  if (!c) throw NotFound('Currency not found');
  res.json({ success: true, data: c });
}));

// POST /admin/currencies
router.post('/', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const parsed = currencySchema.parse(req.body ?? {});
  const created = await prisma.supportedCurrency.create({
    data: {
      code: parsed.code,
      name: parsed.name,
      symbol: parsed.symbol,
      exchangeRate: parsed.exchangeRate.toDP(8),
      decimalPlaces: parsed.decimalPlaces,
      minDeposit: parsed.minDeposit ? new Decimal(String(parsed.minDeposit)).toDP(8) : null,
      minWithdrawal: parsed.minWithdrawal ? new Decimal(String(parsed.minWithdrawal)).toDP(8) : null,
      countryCode: parsed.countryCode?.slice(0, 3),
      defaultEligible: parsed.defaultEligible ?? false,
      active: true,
    },
  });
  res.status(201).json({ success: true, message: `Currency ${parsed.code} created`, data: created });
}));

// PUT /admin/currencies/:id
router.put('/:id(\\d+)', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const existing = await prisma.supportedCurrency.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!existing) throw NotFound('Currency not found');
  const b = req.body ?? {};
  const updated = await prisma.supportedCurrency.update({
    where: { id: existing.id },
    data: {
      ...(b.name !== undefined ? { name: b.name } : {}),
      ...(b.symbol !== undefined ? { symbol: b.symbol } : {}),
      ...(b.exchangeRate !== undefined ? { exchangeRate: new Decimal(String(b.exchangeRate)).toDP(8) } : {}),
      ...(b.minDeposit !== undefined ? { minDeposit: new Decimal(String(b.minDeposit)).toDP(8) } : {}),
      ...(b.minWithdrawal !== undefined ? { minWithdrawal: new Decimal(String(b.minWithdrawal)).toDP(8) } : {}),
    },
  });
  res.json({ success: true, message: 'Currency updated', data: updated });
}));

// PATCH /admin/currencies/:id/enable | /disable
router.patch('/:id(\\d+)/enable', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  await prisma.supportedCurrency.update({ where: { id: BigInt(req.params.id) }, data: { active: true } });
  res.json({ success: true, message: 'Currency enabled' });
}));
router.patch('/:id(\\d+)/disable', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  await prisma.supportedCurrency.update({ where: { id: BigInt(req.params.id) }, data: { active: false } });
  res.json({ success: true, message: 'Currency disabled' });
}));

export default router;
