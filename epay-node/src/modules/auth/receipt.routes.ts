import { Router, Request, Response, NextFunction } from 'express';
import PDFDocument from 'pdfkit';
import { prisma } from '../../lib/prisma';
import { NotFound, Forbidden, BadRequest } from '../../common/errors';
import { notify } from '../../common/services/notification';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

/**
 * Mirrors StatementController: renders a PDF statement of the user's
 * transactions (last 90 days) and emails it. On Vercel the PDF is streamed
 * from memory.
 */
router.post('/generate-pdf/:userId', h(async (req, res) => {
  const requester = (req as any).user;
  const target = Number(req.params.userId);
  if (requester.userId !== target && !['ADMIN', 'SUPER_USER'].includes(requester.role)) throw Forbidden();

  const user = await prisma.user.findUnique({ where: { id: BigInt(target) }, include: { record: true } });
  if (!user) throw NotFound('User not found');

  const since = new Date(Date.now() - 90 * 24 * 3600 * 1000);
  const txns = await prisma.transaction.findMany({
    where: { userId: BigInt(target), createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    take: 500,
  });
  if (!txns.length) throw BadRequest('No transactions in the statement period', 'EMPTY_STATEMENT');

  const doc = new PDFDocument({ margin: 40, size: 'A4' });
  const chunks: Buffer[] = [];
  doc.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  doc.fontSize(20).text('ePay Account Statement', { align: 'center' });
  doc.moveDown();
  doc.fontSize(11).text(`Account: ${user.username} (${user.email})`);
  doc.text(`Period: ${since.toISOString().slice(0, 10)} - ${new Date().toISOString().slice(0, 10)}`);
  doc.moveDown();

  for (const t of txns) {
    doc.fontSize(9).text(
      `${t.createdAt.toISOString().slice(0, 16).replace('T', ' ')}  ${t.transactionType.padEnd(20)} ` +
      `${t.debitCredit} ${t.currency} ${Number(t.grossAmount).toFixed(2).padStart(12)}  [${t.currentStatus}]  ${t.description ?? ''}`
    );
  }
  doc.end();
  const pdf = await done;

  void notify.statement(user.email, `<p>Your statement is attached.</p>`);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename=statement-${target}.pdf`);
  res.send(pdf);
}));

export default router;
