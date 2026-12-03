import { Router } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma';
import { requireRole, type AuthedRequest } from '../../common/middleware/auth';
import { NotFound, BadRequest } from '../../common/errors';
import { h, user, paged, paginationMeta } from './admin.utils';
import { newTicketReference, ticketDto } from '../support/ticket.service';

const router = Router();

router.use(requireRole('ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE', 'EDITOR'));

const createSchema = z.object({
  userId: z.number().int().positive(),
  subject: z.string().min(3).max(200),
  description: z.string().min(3),
  category: z.string().max(40).default('OTHER'),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).default('MEDIUM'),
});

router.post('/', h(async (req, res) => {
  const parsed = createSchema.parse(req.body ?? {});
  const target = await prisma.user.findUnique({ where: { id: BigInt(parsed.userId) } });
  if (!target) throw NotFound('User not found');
  const ticket = await prisma.supportTicket.create({
    data: {
      ticketReference: newTicketReference(),
      userId: BigInt(parsed.userId),
      userEmail: target.email,
      userUsername: target.username,
      subject: parsed.subject,
      description: parsed.description,
      status: 'OPEN',
      priority: parsed.priority,
      category: parsed.category,
    },
  });
  res.status(201).json({ success: true, message: 'Ticket created', data: ticketDto(ticket) });
}));

router.get('/stats', h(async (_req, res) => {
  const statuses = await prisma.supportTicket.groupBy({ by: ['status'], _count: { status: true } });
  res.json({
    success: true,
    data: { byStatus: Object.fromEntries(statuses.map((s) => [s.status, s._count.status])), total: statuses.reduce((a, s) => a + s._count.status, 0) },
  });
}));

router.get('/status/:status', h(async (req, res) => {
  const tickets = await prisma.supportTicket.findMany({ where: { status: req.params.status }, orderBy: { id: 'desc' }, take: 100 });
  res.json({ success: true, data: tickets.map(ticketDto) });
}));

router.get('/assigned', h(async (req, res) => {
  const tickets = await prisma.supportTicket.findMany({ where: { assignedTo: BigInt(user(req).userId) }, orderBy: { id: 'desc' } });
  res.json({ success: true, data: tickets.map(ticketDto) });
}));

router.get('/user/:userId(\\d+)', h(async (req, res) => {
  const tickets = await prisma.supportTicket.findMany({ where: { userId: BigInt(req.params.userId) }, orderBy: { id: 'desc' } });
  res.json({ success: true, data: tickets.map(ticketDto) });
}));

router.get('/ref/:reference', h(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { ticketReference: req.params.reference } });
  if (!ticket) throw NotFound('Ticket not found');
  res.json({ success: true, data: ticketDto(ticket) });
}));

router.get('/:ticketId(\\d+)', h(async (req, res) => {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: BigInt(req.params.ticketId) }, include: { replies: true } });
  if (!ticket) throw NotFound('Ticket not found');
  res.json({
    success: true,
    data: {
      ...ticketDto(ticket),
      replies: ticket.replies.map((r) => ({ id: Number(r.id), authorName: r.authorName, isStaffReply: r.isStaffReply, isInternal: r.isInternal, message: r.message, createdAt: r.createdAt })),
    },
  });
}));

router.get('/', h(async (req, res) => {
  const { skip, take, page, limit } = paged(req);
  const where = {
    ...(req.query.status ? { status: req.query.status as string } : {}),
    ...(req.query.priority ? { priority: req.query.priority as string } : {}),
    ...(req.query.category ? { category: req.query.category as string } : {}),
    ...(req.query.assignedTo ? { assignedTo: BigInt(req.query.assignedTo as string) } : {}),
  };
  const [tickets, total] = await Promise.all([
    prisma.supportTicket.findMany({ where, orderBy: { id: 'desc' }, skip, take }),
    prisma.supportTicket.count({ where }),
  ]);
  res.json({ success: true, data: { tickets: tickets.map(ticketDto), pagination: paginationMeta(total, page, limit) } });
}));

const updateSchema = z.object({
  subject: z.string().min(3).max(200).optional(),
  description: z.string().min(3).optional(),
  priority: z.enum(['LOW', 'MEDIUM', 'HIGH', 'URGENT']).optional(),
  category: z.string().max(40).optional(),
  assignedTo: z.number().int().positive().nullable().optional(),
  internalNote: z.string().max(5000).optional(),
});

async function getTicket(id: string) {
  const ticket = await prisma.supportTicket.findUnique({ where: { id: BigInt(id) } });
  if (!ticket) throw NotFound('Ticket not found');
  return ticket;
}

router.put('/:ticketId(\\d+)', h(async (req, res) => {
  const ticket = await getTicket(req.params.ticketId);
  const parsed = updateSchema.parse(req.body ?? {});
  const assigned = parsed.assignedTo != null ? await prisma.user.findUnique({ where: { id: BigInt(parsed.assignedTo) } }) : null;
  if (parsed.assignedTo != null && !assigned) throw BadRequest('Assignee not found');
  await prisma.supportTicket.update({
    where: { id: ticket.id },
    data: {
      ...(parsed.subject !== undefined ? { subject: parsed.subject } : {}),
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.priority !== undefined ? { priority: parsed.priority } : {}),
      ...(parsed.category !== undefined ? { category: parsed.category } : {}),
      ...(parsed.assignedTo !== undefined ? { assignedTo: parsed.assignedTo != null ? BigInt(parsed.assignedTo) : null, assignedToName: assigned?.username ?? null } : {}),
      ...(parsed.internalNote !== undefined ? { internalNote: parsed.internalNote } : {}),
    },
  });
  res.json({ success: true, message: 'Ticket updated' });
}));

const staffWrite = requireRole('ADMIN', 'SUPER_USER', 'CUSTOMER_SERVICE');
router.patch('/:ticketId(\\d+)/:action(resolve|close|reopen|escalate)', staffWrite, h(async (req, res) => {
  const ticket = await getTicket(req.params.ticketId);
  const action = req.params.action as 'resolve' | 'close' | 'reopen' | 'escalate';
  if (action === 'escalate' && !['ADMIN', 'SUPER_USER'].includes(user(req).role)) {
    return res.status(403).json({ success: false, message: 'Only ADMIN/SUPER_USER can escalate' });
  }
  const data: Record<string, unknown> = {
    resolve: { status: 'RESOLVED', resolvedAt: new Date() },
    close: { status: 'CLOSED', closedAt: new Date() },
    reopen: { status: 'OPEN', resolvedAt: null, closedAt: null },
    escalate: { status: 'ESCALATED', escalatedAt: new Date(), escalatedBy: BigInt(user(req).userId) },
  }[action];
  await prisma.supportTicket.update({ where: { id: ticket.id }, data: data as never });
  res.json({ success: true, message: `Ticket ${action}d` });
}));

router.post('/:ticketId(\\d+)/reply', staffWrite, h(async (req, res) => {
  const ticket = await getTicket(req.params.ticketId);
  const parsed = z.object({ message: z.string().min(1).max(5000), isInternal: z.boolean().default(false) }).parse(req.body ?? {});
  const author = await prisma.user.findUnique({ where: { id: BigInt(user(req).userId) }, include: { record: true } });
  const reply = await prisma.ticketReply.create({
    data: {
      ticketId: ticket.id,
      authorId: BigInt(user(req).userId),
      authorName: author?.record ? `${author.record.firstName} ${author.record.lastName}` : author?.username,
      isStaffReply: true,
      isInternal: parsed.isInternal,
      message: parsed.message,
    },
  });
  if (!ticket.firstResponseAt) {
    await prisma.supportTicket.update({ where: { id: ticket.id }, data: { firstResponseAt: new Date() } });
  }
  res.status(201).json({ success: true, message: 'Reply added', data: { replyId: Number(reply.id) } });
}));

router.delete('/:ticketId(\\d+)', requireRole('ADMIN', 'SUPER_USER'), h(async (req, res) => {
  const ticket = await getTicket(req.params.ticketId);
  await prisma.ticketReply.deleteMany({ where: { ticketId: ticket.id } });
  await prisma.supportTicket.delete({ where: { id: ticket.id } });
  res.json({ success: true, message: 'Ticket deleted' });
}));

export default router;
