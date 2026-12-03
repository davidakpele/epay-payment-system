import { prisma } from "../../lib/prisma";
import { randomUUID } from "crypto";
import { z } from "zod";
import { BadRequest, NotFound } from "../../common/errors";

export const createTicketSchema = z.object({
  subject: z.string().min(3).max(200),
  description: z.string().min(3),
  category: z
    .enum(["PAYMENT", "WALLET", "KYC", "CARD", "ACCOUNT", "TECHNICAL", "OTHER"])
    .default("OTHER"),
  priority: z.enum(["LOW", "MEDIUM", "HIGH", "URGENT"]).default("MEDIUM"),
  relatedTransactionId: z.string().max(50).optional(),
});

export function newTicketReference(): string {
  return `TKT-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`;
}

export async function createTicket(
  userId: number,
  input: z.infer<typeof createTicketSchema>,
) {
  const user = await prisma.user.findUnique({ where: { id: BigInt(userId) } });
  if (!user) throw NotFound("User not found");

  const ticket = await prisma.supportTicket.create({
    data: {
      ticketReference: newTicketReference(),
      userId: BigInt(userId),
      userEmail: user.email,
      userUsername: user.username,
      subject: input.subject,
      description: input.description,
      status: "OPEN",
      priority: input.priority,
      category: input.category,
      relatedTransactionId: input.relatedTransactionId,
    },
  });
  return ticket;
}

export function ticketDto(t: {
  id: bigint;
  ticketReference: string;
  userId: bigint;
  subject: string;
  description: string;
  status: string;
  priority: string;
  category: string;
  assignedTo: bigint | null;
  relatedTransactionId: string | null;
  resolvedAt: Date | null;
  closedAt: Date | null;
  escalatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: Number(t.id),
    ticketReference: t.ticketReference,
    userId: Number(t.userId),
    subject: t.subject,
    description: t.description,
    status: t.status,
    priority: t.priority,
    category: t.category,
    assignedTo: t.assignedTo != null ? Number(t.assignedTo) : null,
    relatedTransactionId: t.relatedTransactionId,
    resolvedAt: t.resolvedAt,
    closedAt: t.closedAt,
    escalatedAt: t.escalatedAt,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  };
}

/** Rule-based support bot - the Java backend also has no external AI. */
export async function chatReply(
  sessionId: string,
  message: string,
  userId?: number,
) {
  await prisma.chatMessage.create({
    data: {
      sessionId,
      userId: userId != null ? BigInt(userId) : null,
      role: "USER",
      content: message,
    },
  });

  const keywords = message
    .toLowerCase()
    .split(/\W+/)
    .filter((w) => w.length > 3);
  let best: {
    slug: string;
    title: string;
    content: string;
    score: number;
  } | null = null;

  const articles = await prisma.supportArticle.findMany({
    where: { active: true },
    take: 100,
  });
  for (const a of articles) {
    const haystack = `${a.title} ${a.content}`.toLowerCase();
    const score = keywords.reduce(
      (s, w) => s + (haystack.includes(w) ? 1 : 0),
      0,
    );
    if (score > 0 && (!best || score > best.score)) {
      best = { slug: a.slug, title: a.title, content: a.content, score };
    }
  }

  const reply = best
    ? `Here's an article that may help: "${best.title}". ${best.content.slice(0, 300)}... You can read the full article at /support/articles/${best.slug}. If this doesn't solve it, open a ticket and our team will respond shortly.`
    : "I couldn't find a specific answer for that. You can browse our articles and FAQs, or open a support ticket and a human agent will get back to you within 24 hours.";

  await prisma.chatMessage.create({
    data: {
      sessionId,
      userId: userId != null ? BigInt(userId) : null,
      role: "ASSISTANT",
      content: reply,
    },
  });

  return {
    reply,
    suggestions: articles
      .slice(0, 3)
      .map((a) => ({ slug: a.slug, title: a.title })),
  };
}

export async function addReply(
  ticketId: bigint,
  authorId: number,
  message: string,
  isStaff = false,
) {
  const ticket = await prisma.supportTicket.findUnique({
    where: { id: ticketId },
  });
  if (!ticket) throw NotFound("Ticket not found");
  const author = await prisma.user.findUnique({
    where: { id: BigInt(authorId) },
    include: { record: true },
  });
  if (!author) throw BadRequest("Author not found");

  const reply = await prisma.ticketReply.create({
    data: {
      ticketId,
      authorId: BigInt(authorId),
      authorName: author.record
        ? `${author.record.firstName} ${author.record.lastName}`
        : author.username,
      isStaffReply: isStaff,
      message,
    },
  });

  if (!ticket.firstResponseAt) {
    await prisma.supportTicket.update({
      where: { id: ticketId },
      data: { firstResponseAt: new Date() },
    });
  }
  return reply;
}

// -- Aggregate export --

export const ticketService = {
  createTicketSchema,
  newTicketReference,
  createTicket,
  ticketDto,
  chatReply,
  addReply,
};
