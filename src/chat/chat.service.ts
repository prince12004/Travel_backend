import { HttpStatus, Injectable, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AppError } from "../common/http";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";

export const MAX_MESSAGE = 2000;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export type ChatMessageView = { id: string; sender: "visitor" | "bot" | "staff" | "system"; body: string; createdAt: Date; staffName?: string | null };

/**
 * Live chat. A visitor's conversation starts from the enquiry the chat bot
 * collected (so staff always know who they're talking to) and is reached with
 * a secret token only that browser holds. Staff take a conversation over, and
 * only the assigned staff member can reply.
 */
@Injectable()
export class ChatService {
  constructor(private readonly prisma: PrismaService, private readonly notifications: NotificationsService) {}

  /** Starts a live conversation for a chat enquiry, carrying over the bot transcript. */
  async start(input: { leadReference: string; transcript: { from: "bot" | "you"; text: string }[] }) {
    const lead = await this.prisma.lead.findUnique({ where: { reference: input.leadReference } });
    // Only fresh chat enquiries can open a live conversation, and only once.
    if (!lead || lead.type !== "chat" || Date.now() - lead.createdAt.getTime() > 2 * 3600_000) throw new AppError("This enquiry can't start a live chat. Please send a new enquiry.", HttpStatus.BAD_REQUEST, "BAD_LEAD");
    if (await this.prisma.conversation.count({ where: { leadId: lead.id } })) throw new AppError("A live chat is already open for this enquiry.", HttpStatus.CONFLICT, "ALREADY_OPEN");
    const token = randomBytes(24).toString("base64url");
    const conversation = await this.prisma.conversation.create({
      data: {
        leadId: lead.id, visitorKey: hash(token), status: "WAITING",
        messages: { create: [
          ...input.transcript.slice(-40).map((line) => ({ sender: line.from === "you" ? "visitor" : "bot", body: line.text.slice(0, MAX_MESSAGE) })),
          { sender: "system", body: "Waiting for a travel expert to join." },
        ] },
      },
    });
    await this.notifications.notifyStaff("leads.write", { title: "Live chat waiting", body: `${lead.name} (${lead.reference})`, href: `/admin/chat?c=${conversation.id}` });
    return { id: conversation.id, token };
  }

  /** Checks a visitor's token for a conversation (constant-time). */
  async visitor(conversationId: string, token: string) {
    const conversation = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!conversation || !token) return null;
    const expected = Buffer.from(conversation.visitorKey);
    const given = Buffer.from(hash(token));
    return expected.length === given.length && timingSafeEqual(expected, given) ? conversation : null;
  }

  async messages(conversationId: string): Promise<ChatMessageView[]> {
    const rows = await this.prisma.chatMessage.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" }, take: 500 });
    const staff = await this.names(rows.map((row) => row.staffId).filter((id): id is string => !!id));
    return rows.map((row) => ({ id: row.id, sender: row.sender as ChatMessageView["sender"], body: row.body, createdAt: row.createdAt, staffName: row.staffId ? staff.get(row.staffId) ?? "Travel expert" : null }));
  }

  private async names(ids: string[]) {
    const users = ids.length ? await this.prisma.user.findMany({ where: { id: { in: [...new Set(ids)] } }, select: { id: true, email: true, profile: { select: { name: true } } } }) : [];
    return new Map(users.map((user) => [user.id, user.profile?.name ?? user.email]));
  }

  async add(conversationId: string, sender: "visitor" | "staff" | "system", body: string, staffId?: string): Promise<ChatMessageView> {
    const text = body.trim().slice(0, MAX_MESSAGE);
    if (!text) throw new AppError("Type a message first.", HttpStatus.BAD_REQUEST, "EMPTY");
    const row = await this.prisma.chatMessage.create({ data: { conversationId, sender, body: text, staffId } });
    const staffName = staffId ? (await this.names([staffId])).get(staffId) : null;
    return { id: row.id, sender, body: row.body, createdAt: row.createdAt, staffName };
  }

  /** Staff list: waiting first, then assigned, newest activity first. */
  async list(query: { status?: string; mine?: string }, staffId: string) {
    const where: Prisma.ConversationWhereInput = {
      ...(query.status ? { status: query.status } : { status: { in: ["WAITING", "ASSIGNED"] } }),
      ...(query.mine === "true" ? { assigneeId: staffId } : {}),
    };
    const rows = await this.prisma.conversation.findMany({ where, orderBy: { createdAt: "desc" }, take: 100, include: { lead: { select: { id: true, reference: true, name: true, mobile: true } }, messages: { orderBy: { createdAt: "desc" }, take: 1 } } });
    const names = await this.names(rows.map((row) => row.assigneeId).filter((id): id is string => !!id));
    const order = { WAITING: 0, ASSIGNED: 1, CLOSED: 2, BOT: 3 } as Record<string, number>;
    return rows
      .map((row) => ({ id: row.id, status: row.status, createdAt: row.createdAt, lead: row.lead, assignee: row.assigneeId ? { id: row.assigneeId, name: names.get(row.assigneeId) ?? "Staff" } : null, last: row.messages[0] ? { sender: row.messages[0].sender, body: row.messages[0].body, createdAt: row.messages[0].createdAt } : null }))
      .sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || +(b.last?.createdAt ?? b.createdAt) - +(a.last?.createdAt ?? a.createdAt));
  }

  async detail(conversationId: string) {
    const row = await this.prisma.conversation.findUnique({ where: { id: conversationId }, include: { lead: true } });
    if (!row) throw new NotFoundException({ message: "Conversation not found", code: "NOT_FOUND" });
    const assignee = row.assigneeId ? (await this.names([row.assigneeId])).get(row.assigneeId) : null;
    return { id: row.id, status: row.status, createdAt: row.createdAt, lead: row.lead, assignee: row.assigneeId ? { id: row.assigneeId, name: assignee ?? "Staff" } : null, messages: await this.messages(row.id) };
  }

  /** Assigns the conversation to a staff member. Taking over from a colleague is allowed and noted. */
  async takeOver(conversationId: string, staffId: string) {
    const row = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!row) throw new NotFoundException({ message: "Conversation not found", code: "NOT_FOUND" });
    if (row.status === "CLOSED") throw new AppError("This chat is closed.", HttpStatus.CONFLICT, "CLOSED");
    if (row.assigneeId === staffId) return { conversation: row, message: null };
    const conversation = await this.prisma.conversation.update({ where: { id: conversationId }, data: { assigneeId: staffId, status: "ASSIGNED" } });
    const name = (await this.names([staffId])).get(staffId) ?? "A travel expert";
    const message = await this.add(conversationId, "system", `${name} joined the chat.`);
    if (row.leadId && !(await this.prisma.lead.findUnique({ where: { id: row.leadId }, select: { assigneeId: true } }))?.assigneeId) {
      await this.prisma.$transaction([this.prisma.leadAssignment.create({ data: { leadId: row.leadId, staffId } }), this.prisma.lead.update({ where: { id: row.leadId }, data: { assigneeId: staffId, status: "CONTACTED" } })]);
    }
    return { conversation, message };
  }

  async staffMessage(conversationId: string, staffId: string, body: string) {
    const row = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!row) throw new NotFoundException({ message: "Conversation not found", code: "NOT_FOUND" });
    if (row.status === "CLOSED") throw new AppError("This chat is closed.", HttpStatus.CONFLICT, "CLOSED");
    if (row.assigneeId !== staffId) throw new AppError("Take over the chat before replying.", HttpStatus.CONFLICT, "NOT_ASSIGNED");
    return this.add(conversationId, "staff", body, staffId);
  }

  async visitorMessage(conversationId: string, body: string) {
    const row = await this.prisma.conversation.findUniqueOrThrow({ where: { id: conversationId } });
    if (row.status === "CLOSED") throw new AppError("This chat has ended. Start a new enquiry to chat again.", HttpStatus.CONFLICT, "CLOSED");
    const message = await this.add(conversationId, "visitor", body);
    return { message, assigneeId: row.assigneeId };
  }

  async close(conversationId: string, staffId: string) {
    const row = await this.prisma.conversation.findUnique({ where: { id: conversationId } });
    if (!row) throw new NotFoundException({ message: "Conversation not found", code: "NOT_FOUND" });
    if (row.status === "CLOSED") return null;
    await this.prisma.conversation.update({ where: { id: conversationId }, data: { status: "CLOSED" } });
    const name = (await this.names([staffId])).get(staffId) ?? "A travel expert";
    return this.add(conversationId, "system", `${name} ended the chat. Your enquiry stays open and we'll follow up.`);
  }
}
