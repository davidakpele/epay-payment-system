import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { requireAuth, type AuthedRequest } from '../../common/middleware/auth';
import { ticketService, createTicketSchema } from './ticket.service';
import { NotFound } from '../../common/errors';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

router.use(requireAuth);

const isStaff = (req: Request) => ['ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE', 'EDITOR'].includes((req as AuthedRequest).user!.role);

router.post('/', h(async (req, res) => {
  const parsed = createTicketSchema.parse(req.body ?? {});
  const ticket = await ticketService.createTicket((req as AuthedRequest).user!.userId, parsed);
  res.status(201).json({ success: true, message: 'Ticket created', data: { reference: ticket.ticketReference, ...ticketService.ticketDto(ticket) } });
}));

router.get('/', h(async (req, res) => {
  const user = (req as AuthedRequest).user!;
  const status = req.query.status as string | undefined;
  const where = isStaff(req) ? (status ? { status } : {}) : { userId: BigInt(user.userId), ...(status ? { status } : {}) };
  const tickets = await prisma.supportTicket.findMany({ where, orderBy: { id: 'desc' }, take: 100 });
  res.json({ success: true, data: tickets.map(ticketService.ticketDto) });
}));

router.get('/:ticketId(\\d+)', h(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: BigInt(req.params.ticketId) } });
  if (!ticket) throw NotFound('Ticket not found');
  if ((req as AuthedRequest).user!.userId !== Number(ticket.userId) && !isStaff(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  const replies = await prisma.ticketReply.findMany({ where: { ticketId: ticket.id, isInternal: false }, orderBy: { id: 'asc' } });
  res.json({
    success: true,
    data: {
      ...ticketService.ticketDto(ticket),
      replies: replies.map((r) => ({ id: Number(r.id), authorName: r.authorName, isStaffReply: r.isStaffReply, message: r.message, createdAt: r.createdAt })),
    },
  });
}));

router.get('/ref/:reference', h(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { ticketReference: req.params.reference } });
  if (!ticket) throw NotFound('Ticket not found');
  if ((req as AuthedRequest).user!.userId !== Number(ticket.userId) && !isStaff(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  res.json({ success: true, data: ticketService.ticketDto(ticket) });
}));

router.post('/:ticketId(\\d+)/reply', h(async (req, res) => {
  const parsed = z.object({ message: z.string().min(1).max(5000) }).parse(req.body ?? {});
  const ticket = await prisma.supportTicket.findUnique({ where: { id: BigInt(req.params.ticketId) } });
  if (!ticket) throw NotFound('Ticket not found');
  if ((req as AuthedRequest).user!.userId !== Number(ticket.userId) && !isStaff(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  const reply = await ticketService.addReply(ticket.id, (req as AuthedRequest).user!.userId, parsed.message, isStaff(req));
  if (ticket.status === 'OPEN') {
    await prisma.supportTicket.update({ where: { id: ticket.id }, data: { status: 'IN_PROGRESS' } });
  }
  res.status(201).json({
    success: true,
    message: 'Reply added',
    data: { replyId: Number(reply.id), isStaffReply: reply.isStaffReply, createdAt: reply.createdAt },
  });
}));

export default router;
