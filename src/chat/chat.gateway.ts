import { Logger } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { ConnectedSocket, MessageBody, OnGatewayConnection, OnGatewayDisconnect, SubscribeMessage, WebSocketGateway, WebSocketServer } from "@nestjs/websockets";
import type { Server, Socket } from "socket.io";
import { AuthService } from "../auth/auth.service";
import { config } from "../config";
import { NotificationsService } from "../notifications/notifications.service";
import { ChatService } from "./chat.service";

type Identity = { kind: "visitor"; conversationId: string } | { kind: "staff"; userId: string };
type Ack<T = unknown> = { ok: true; data?: T } | { ok: false; error: string };

const room = (conversationId: string) => `conv:${conversationId}`;
const STAFF = "staff";
/** A visitor may send at most this many messages per 10 seconds. */
const BURST = 8;

/**
 * Live chat over Socket.IO (namespace /chat). Visitors connect with their
 * conversation id and secret token and only ever join that conversation.
 * Staff connect with their admin access token and need `leads.write`, checked
 * again on every action so revoked access stops immediately.
 */
@WebSocketGateway({ namespace: "/chat", cors: { origin: config.webOrigins, credentials: true } })
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer() private server!: Server;
  private readonly logger = new Logger("Chat");
  private readonly identities = new Map<string, Identity>();
  private readonly sent = new Map<string, number[]>();

  constructor(private readonly chat: ChatService, private readonly jwt: JwtService, private readonly auth: AuthService, private readonly notifications: NotificationsService) {}

  /** Staff currently connected (any tab). */
  staffOnline() {
    return [...this.identities.values()].filter((identity) => identity.kind === "staff").length;
  }

  private async staffAllowed(userId: string) {
    const user = await this.auth.authUser(userId);
    return !!user?.permissions.includes("leads.write");
  }

  async handleConnection(socket: Socket) {
    try {
      const auth = (socket.handshake.auth ?? {}) as { conversationId?: string; token?: string; accessToken?: string };
      if (auth.accessToken) {
        const payload = await this.jwt.verifyAsync<{ sub: string }>(auth.accessToken, { secret: config.jwtAccessSecret });
        if (!(await this.staffAllowed(payload.sub))) throw new Error("forbidden");
        this.identities.set(socket.id, { kind: "staff", userId: payload.sub });
        await socket.join(STAFF);
        this.server.emit("presence", { staffOnline: this.staffOnline() });
        return;
      }
      const conversation = auth.conversationId && auth.token ? await this.chat.visitor(auth.conversationId, auth.token) : null;
      if (!conversation) throw new Error("unknown conversation");
      this.identities.set(socket.id, { kind: "visitor", conversationId: conversation.id });
      await socket.join(room(conversation.id));
      socket.emit("history", { status: conversation.status, messages: await this.chat.messages(conversation.id), staffOnline: this.staffOnline() });
    } catch {
      socket.emit("unauthorized");
      socket.disconnect(true);
    }
  }

  handleDisconnect(socket: Socket) {
    const identity = this.identities.get(socket.id);
    this.identities.delete(socket.id);
    this.sent.delete(socket.id);
    if (identity?.kind === "staff") this.server.emit("presence", { staffOnline: this.staffOnline() });
  }

  private async staff(socket: Socket) {
    const identity = this.identities.get(socket.id);
    if (identity?.kind !== "staff" || !(await this.staffAllowed(identity.userId))) throw new Error("You don't have access to live chat.");
    return identity.userId;
  }

  private async run<T>(work: () => Promise<T>): Promise<Ack<T>> {
    try {
      return { ok: true, data: await work() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Something went wrong" };
    }
  }

  /** Visitor message. Goes to the conversation room and the staff queue. */
  @SubscribeMessage("visitor:message")
  visitorMessage(@ConnectedSocket() socket: Socket, @MessageBody() body: { body?: string }) {
    return this.run(async () => {
      const identity = this.identities.get(socket.id);
      if (identity?.kind !== "visitor") throw new Error("Not connected to a chat.");
      const now = Date.now();
      const recent = (this.sent.get(socket.id) ?? []).filter((at) => now - at < 10_000);
      if (recent.length >= BURST) throw new Error("You're sending messages too quickly. Please wait a moment.");
      this.sent.set(socket.id, [...recent, now]);
      const { message, assigneeId } = await this.chat.visitorMessage(identity.conversationId, String(body?.body ?? ""));
      this.server.to(room(identity.conversationId)).emit("message", { conversationId: identity.conversationId, message });
      this.server.to(STAFF).emit("queue", { conversationId: identity.conversationId });
      // The assigned expert hears about it even with the chat page closed.
      if (assigneeId && ![...this.identities.values()].some((other) => other.kind === "staff" && other.userId === assigneeId)) {
        await this.notifications.notify(assigneeId, { title: "New chat message", body: message.body.slice(0, 120), href: `/admin/chat?c=${identity.conversationId}` });
      }
      return message;
    });
  }

  /** Staff opens a conversation: joins its room and gets the transcript. */
  @SubscribeMessage("staff:open")
  open(@ConnectedSocket() socket: Socket, @MessageBody() body: { conversationId: string }) {
    return this.run(async () => {
      await this.staff(socket);
      for (const joined of socket.rooms) if (joined.startsWith("conv:")) await socket.leave(joined);
      await socket.join(room(body.conversationId));
      return this.chat.detail(body.conversationId);
    });
  }

  @SubscribeMessage("staff:takeover")
  takeOver(@ConnectedSocket() socket: Socket, @MessageBody() body: { conversationId: string }) {
    return this.run(async () => {
      const staffId = await this.staff(socket);
      const { message } = await this.chat.takeOver(body.conversationId, staffId);
      if (message) this.server.to(room(body.conversationId)).emit("message", { conversationId: body.conversationId, message, status: "ASSIGNED" });
      this.server.to(STAFF).emit("queue", { conversationId: body.conversationId });
      return this.chat.detail(body.conversationId);
    });
  }

  @SubscribeMessage("staff:message")
  staffMessage(@ConnectedSocket() socket: Socket, @MessageBody() body: { conversationId: string; body?: string }) {
    return this.run(async () => {
      const staffId = await this.staff(socket);
      const message = await this.chat.staffMessage(body.conversationId, staffId, String(body.body ?? ""));
      this.server.to(room(body.conversationId)).emit("message", { conversationId: body.conversationId, message });
      this.server.to(STAFF).emit("queue", { conversationId: body.conversationId });
      return message;
    });
  }

  @SubscribeMessage("staff:close")
  close(@ConnectedSocket() socket: Socket, @MessageBody() body: { conversationId: string }) {
    return this.run(async () => {
      const staffId = await this.staff(socket);
      const message = await this.chat.close(body.conversationId, staffId);
      if (message) this.server.to(room(body.conversationId)).emit("message", { conversationId: body.conversationId, message, status: "CLOSED" });
      this.server.to(STAFF).emit("queue", { conversationId: body.conversationId });
      this.logger.log(`Chat ${body.conversationId} closed`);
      return this.chat.detail(body.conversationId);
    });
  }

  /** New conversations announce themselves to staff. */
  announce(conversationId: string) {
    this.server.to(STAFF).emit("queue", { conversationId, isNew: true });
  }
}
