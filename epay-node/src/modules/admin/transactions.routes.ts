import { Router } from 'express';
import Decimal from 'decimal.js';
import { prisma } from '../../lib/prisma';
import { requireRole } from '../../common/middleware/auth';
import { NotFound } from '../../common/errors';
import { h, user, paged, paginationMeta } from './admin.utils';

const router = Router();

router.use(requireRole('ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE'));

router.get('/', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const q = (req.query.search as string) ?? '';
  const where = {
    ...(req.query.userId ? { userId: BigInt(req.query.userId as string) } : {}),
    ...(req.query.type ? { transactionType: req.query.type as string } : {}),
    ...(req.query.status ? { currentStatus: req.query.status as string } : {}),
    ...(req.query.currency ? { currency: req.query.currency as string } : {}),
    ...(req.query.from || req.query.to ? {
      createdAt: {
        ...(req.query.from ? { gte: new Date(req.query.from as string) } : {}),
        ...(req.query.to ? { lte: new Date(req.query.to as string) } : {}),
      },
    } : {}),
    ...(q ? { OR: [{ transactionId: { contains: q } }, { reference: { contains: q } }] } : {}),
  };
  const [txns, total] = await Promise.all([
    prisma.transaction.findMany({ where, orderBy: { id: 'desc' }, skip, take }),
    prisma.transaction.count({ where }),
  ]);
  res.json({ success: true, data: { transactions: txns, pagination: paginationMeta(total, page, limit) } });
}));

router.get('/:txnId(\\d+|[A-Za-z0-9_-]+)', h(async (req, res) => {
  const id = req.params.txnId;
  const txn = /^\d+$/.test(id)
    ? await prisma.transaction.findUnique({ where: { id: BigInt(id) } })
    : await prisma.transaction.findFirst({ where: { OR: [{ transactionId: id }, { reference: id }] } });
  if (!txn) throw NotFound('Transaction not found');
  const audit = await prisma.transactionAuditLog.findMany({ where: { transactionId: txn.transactionId }, orderBy: { id: 'desc' } });
  res.json({ success: true, data: { transaction: txn, audit } });
}));

router.get('/user/:userId(\\d+)', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const userId = BigInt(req.params.userId);
  const [txns, total] = await Promise.all([
    prisma.transaction.findMany({ where: { userId }, orderBy: { id: 'desc' }, skip, take }),
    prisma.transaction.count({ where: { userId } }),
  ]);
  res.json({ success: true, data: { transactions: txns, pagination: paginationMeta(total, page, limit) } });
}));

router.get('/user/:userId(\\d+)/stats', h(async (req, res) => {
  const userId = BigInt(req.params.userId);
  const grouped = await prisma.transaction.groupBy({
    by: ['currency', 'debitCredit'],
    where: { userId },
    _count: { id: true },
    _sum: { grossAmount: true },
  });
  res.json({
    success: true,
    data: grouped.map((g) => ({
      currency: g.currency, direction: g.debitCredit,
      count: g._count.id,
      volume: new Decimal(g._sum.grossAmount as unknown as string ?? 0).toFixed(2),
    })),
  });
}));

router.patch('/:txnId/note', h(async (req, res) => {
  const note = String((req.body ?? {}).adminNote ?? '').slice(0, 1000);
  const txn = await prisma.transaction.findFirst({ where: { OR: [{ transactionId: req.params.txnId }, { reference: req.params.txnId }] } });
  if (!txn) throw NotFound('Transaction not found');
  await prisma.transaction.update({ where: { id: txn.id }, data: { adminNote: note } });
  await prisma.transactionAuditLog.create({
    data: { transactionId: txn.transactionId, action: 'NOTE', performedBy: `ADMIN:${user(req).userId}`, reason: note || '(cleared)' },
  });
  res.json({ success: true, message: 'Note saved' });
}));

router.patch('/:txnId/flag', h(async (req, res) => {
  const flag = Boolean((req.body ?? {}).flag);
  const txn = await prisma.transaction.findFirst({ where: { OR: [{ transactionId: req.params.txnId }, { reference: req.params.txnId }] } });
  if (!txn) throw NotFound('Transaction not found');
  await prisma.transaction.update({ where: { id: txn.id }, data: { publishAccess: !flag } });
  await prisma.transactionAuditLog.create({
    data: { transactionId: txn.transactionId, action: flag ? 'FLAG' : 'UNFLAG', performedBy: `ADMIN:${user(req).userId}` },
  });
  res.json({ success: true, message: flag ? 'Transaction flagged (hidden from user)' : 'Transaction unflagged' });
}));

export default router;
