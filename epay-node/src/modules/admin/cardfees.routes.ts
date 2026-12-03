import { Router } from 'express';
import Decimal from 'decimal.js';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { requireRole } from '../../common/middleware/auth';
import { NotFound } from '../../common/errors';
import { h } from './admin.utils';

const router = Router();

router.use(requireRole('ADMIN', 'SUPER_USER'));

router.get('/', h(async (_req, res) => {
  res.json({ success: true, data: await prisma.cardFeeConfig.findMany({ orderBy: { currencyCode: 'asc' } }) });
}));

router.get('/:id(\\d+)', h(async (req, res) => {
  const fee = await prisma.cardFeeConfig.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!fee) throw NotFound('Fee config not found');
  res.json({ success: true, data: fee });
}));

router.get('/currency/:code', h(async (req, res) => {
  const fees = await prisma.cardFeeConfig.findMany({ where: { currencyCode: req.params.code.toUpperCase() } });
  res.json({ success: true, data: fees });
}));

router.get('/currency/:code/:type', h(async (req, res) => {
  const fee = await prisma.cardFeeConfig.findUnique({
    where: { currencyCode_cardType: { currencyCode: req.params.code.toUpperCase(), cardType: req.params.type.toUpperCase() } },
  });
  if (!fee) throw NotFound('Fee config not found');
  res.json({ success: true, data: fee });
}));

router.put('/:id(\\d+)', h(async (req, res) => {
  const parsed = z.object({
    feeAmount: z.string().or(z.number()).optional(),
    description: z.string().max(255).optional(),
  }).parse(req.body ?? {});
  const fee = await prisma.cardFeeConfig.findUnique({ where: { id: BigInt(req.params.id) } });
  if (!fee) throw NotFound('Fee config not found');
  await prisma.cardFeeConfig.update({
    where: { id: fee.id },
    data: {
      ...(parsed.feeAmount !== undefined ? { feeAmount: new Decimal(String(parsed.feeAmount)).toDP(4) } : {}),
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
    },
  });
  res.json({ success: true, message: 'Card fee updated' });
}));

router.patch('/:id(\\d+)/amount', h(async (req, res) => {
  const parsed = z.object({ feeAmount: z.string().or(z.number()) }).parse(req.body ?? {});
  await prisma.cardFeeConfig.update({
    where: { id: BigInt(req.params.id) },
    data: { feeAmount: new Decimal(String(parsed.feeAmount)).toDP(4) },
  });
  res.json({ success: true, message: 'Fee amount updated' });
}));

router.patch('/:id(\\d+)/:action(enable|disable)', h(async (req, res) => {
  await prisma.cardFeeConfig.update({
    where: { id: BigInt(req.params.id) },
    data: { active: req.params.action === 'enable' },
  });
  res.json({ success: true, message: `Fee config ${req.params.action}d` });
}));

export default router;
