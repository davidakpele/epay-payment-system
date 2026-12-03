import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { requireAuth, requireRole, type AuthedRequest } from '../../common/middleware/auth';
import { ticketService, createTicketSchema } from './ticket.service';
import { randomUUID } from 'crypto';

const router = Router();

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
}

const isStaff = (req: Request) => ['ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE', 'EDITOR'].includes((req as AuthedRequest).user?.role ?? '');

// -- Public endpoints (mounted before requireAuth in app.ts) --

router.get('/faqs', h(async (_req, res) => {
  const faqs = await prisma.supportFaq.findMany({ where: { active: true }, orderBy: [{ category: 'asc' }, { sortOrder: 'asc' }] });
  res.json({ success: true, data: faqs });
}));

router.get('/articles', h(async (_req, res) => {
  const articles = await prisma.supportArticle.findMany({
    where: { active: true },
    orderBy: { id: 'desc' },
    select: { id: true, slug: true, title: true, summary: true, category: true, updatedAt: true },
  });
  res.json({ success: true, data: articles });
}));

router.get('/articles/:slug', h(async (req, res) => {
  const article = await prisma.supportArticle.findFirst({ where: { slug: req.params.slug, active: true } });
  if (!article) return res.status(404).json({ success: false, message: 'Article not found' });
  res.json({ success: true, data: article });
}));

router.post('/chat', h(async (req, res) => {
  const body = z.object({ sessionId: z.string().max(64).optional(), message: z.string().min(1).max(2000) }).parse(req.body ?? {});
  const sessionId = body.sessionId ?? randomUUID();
  const user = (req as AuthedRequest).user; // absent on the public chain
  const result = await ticketService.chatReply(sessionId, body.message, user?.userId);
  res.status(201).json({ success: true, message: 'Chat processed', data: { sessionId, ...result } });
}));

// -- Authenticated endpoints --

router.post('/tickets', requireAuth, h(async (req, res) => {
  const parsed = createTicketSchema.parse(req.body ?? {});
  const ticket = await ticketService.createTicket((req as AuthedRequest).user!.userId, parsed);
  res.status(201).json({ success: true, message: 'Ticket created', data: { reference: ticket.ticketReference, ...ticketService.ticketDto(ticket) } });
}));

router.get('/tickets/user/:userId(\\d+)', requireAuth, h(async (req, res) => {
  const target = Number(req.params.userId);
  if ((req as AuthedRequest).user!.userId !== target && !isStaff(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  const tickets = await prisma.supportTicket.findMany({ where: { userId: BigInt(target) }, orderBy: { id: 'desc' } });
  res.json({ success: true, data: tickets.map(ticketService.ticketDto) });
}));

router.get('/tickets/:reference', requireAuth, h(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { ticketReference: req.params.reference } });
  if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found' });
  if ((req as AuthedRequest).user!.userId !== Number(ticket.userId) && !isStaff(req)) {
    return res.status(403).json({ success: false, message: 'Forbidden' });
  }
  const replies = await prisma.ticketReply.findMany({ where: { ticketId: ticket.id }, orderBy: { id: 'asc' } });
  res.json({
    success: true,
    data: {
      ...ticketService.ticketDto(ticket),
      replies: replies.map((r) => ({ id: Number(r.id), authorName: r.authorName, isStaffReply: r.isStaffReply, isInternal: r.isInternal, message: r.message, createdAt: r.createdAt })),
    },
  });
}));

export default router;
