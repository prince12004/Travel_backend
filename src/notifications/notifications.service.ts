import { Controller, Get, HttpCode, Injectable, Logger, type OnModuleDestroy, type OnModuleInit, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Prisma } from "@prisma/client";
import type { AppNotification } from "@travel/types";
import { Queue, Worker } from "bullmq";
import IORedis from "ioredis";
import nodemailer, { type Transporter } from "nodemailer";
import { DocumentsService } from "../documents/documents.service";
import { CurrentUser, type AuthUser } from "../common/http";
import { config } from "../config";
import { PrismaService } from "../prisma/prisma.service";

type Channel = "email" | "sms" | "whatsapp";
const MAX_ATTEMPTS = 5;
/** Which document each event's email carries. */
const ATTACHMENTS: Record<string, "invoice" | "voucher"> = { "payment.captured": "invoice", "booking.confirmed": "voucher" };
const env = process.env;

const render = (text: string, data: Record<string, unknown>) => text.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match, key: string) => String(data[key] ?? ""));

@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger("Notifications");
  private mailer?: Transporter;
  private retryTimer?: ReturnType<typeof setInterval>;
  private queue?: Queue<{ logId: string }>;
  private worker?: Worker<{ logId: string }>;
  private connections: IORedis[] = [];

  constructor(private readonly prisma: PrismaService, private readonly documents: DocumentsService) {}

  onModuleInit() {
    if (config.smtp.host && config.smtp.from) {
      this.mailer = nodemailer.createTransport({ host: config.smtp.host, port: config.smtp.port, secure: config.smtp.port === 465, auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined });
    }
    if (config.redisUrl) {
      // The queue connection fails fast when Redis is down, so dispatch can fall back to sending directly.
      const producer = new IORedis(config.redisUrl, { enableOfflineQueue: false, maxRetriesPerRequest: 1 });
      const consumer = new IORedis(config.redisUrl, { maxRetriesPerRequest: null });
      for (const connection of [producer, consumer]) connection.on("error", (error) => this.logger.warn(`Redis: ${error.message}`));
      this.connections = [producer, consumer];
      this.queue = new Queue("notifications", { connection: producer, defaultJobOptions: { attempts: MAX_ATTEMPTS, backoff: { type: "exponential", delay: 30_000 }, removeOnComplete: 1000, removeOnFail: 5000 } });
      this.worker = new Worker("notifications", (job) => this.send(job.data.logId, job.opts.attempts ?? MAX_ATTEMPTS), { connection: consumer, concurrency: 5 });
      this.worker.on("error", (error) => this.logger.warn(`Queue worker: ${error.message}`));
      this.logger.log("Messages go through the Redis queue");
    }
    this.retryTimer = setInterval(() => void this.retryFailed().catch((error) => this.logger.error("Retry sweep failed", error)), 120_000);
  }

  async onModuleDestroy() {
    clearInterval(this.retryTimer);
    await this.worker?.close();
    await this.queue?.close();
    for (const connection of this.connections) connection.disconnect();
  }

  /** Which outgoing channels have credentials configured. */
  providers(): Record<Channel, boolean> {
    return { email: !!this.mailer, sms: !!(env.MSG91_AUTH_KEY && env.MSG91_SENDER_ID), whatsapp: !!(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID) };
  }

  /** In-account notification. */
  async notify(userId: string, message: { title: string; body: string; href?: string }) {
    await this.prisma.notification.create({ data: { userId, ...message } });
  }

  /** Notifies whichever account owns this email, if any (guests have no inbox). */
  async notifyEmailOwner(email: string, message: { title: string; body: string; href?: string }) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() }, select: { id: true } });
    if (user) await this.notify(user.id, message);
  }

  /** Admin activity alert for every active staff member holding `permission`. */
  async notifyStaff(permission: string, message: { title: string; body: string; href?: string }) {
    const staff = await this.prisma.user.findMany({
      where: { status: "ACTIVE", roles: { some: { role: { isStaff: true, permissions: { some: { permission: { key: permission } } } } } } },
      select: { id: true },
    });
    if (staff.length) await this.prisma.notification.createMany({ data: staff.map((user) => ({ userId: user.id, ...message })) });
  }

  /**
   * Outgoing email/SMS/WhatsApp from the event's template. Every message gets a
   * log row first. Without a configured provider it's recorded as SKIPPED,
   * never reported as sent. With Redis it goes through the BullMQ queue
   * (retries with exponential backoff); otherwise it's sent straight away and
   * failures are retried from the database.
   */
  async dispatch(event: string, channel: Channel, recipient: string, data: Record<string, unknown>) {
    if (!recipient) return;
    const template = await this.prisma.notificationTemplate.findUnique({ where: { event_channel: { event, channel } } });
    if (template && !template.active) return;
    if (!this.providers()[channel]) {
      await this.prisma.notificationLog.create({ data: { event, channel, recipient, status: "SKIPPED", error: `No ${channel} provider configured` } });
      return;
    }
    const log = await this.prisma.notificationLog.create({ data: { event, channel, recipient, status: "QUEUED", payload: data as Prisma.InputJsonValue } });
    await this.enqueue(log.id);
  }

  /** Queues a log row for sending (or sends it now when there's no queue). */
  async enqueue(logId: string) {
    if (this.queue) {
      try {
        // BullMQ job ids can't contain ":".
        await this.queue.add("send", { logId }, { jobId: `${logId}-${Date.now()}` });
        return;
      } catch (error) {
        this.logger.warn(`Queue unavailable, sending directly: ${error instanceof Error ? error.message : error}`);
      }
    }
    await this.send(logId, MAX_ATTEMPTS).catch(() => undefined);
  }

  /** Files attached to an event's email: the tax invoice when paid, the voucher when confirmed. */
  private async attachments(event: string, data: Record<string, unknown>) {
    const kind = ATTACHMENTS[event];
    const reference = typeof data.reference === "string" ? data.reference : null;
    if (!kind || !reference) return [];
    try {
      const file = kind === "invoice" ? await this.documents.invoice({ reference }) : await this.documents.voucher({ reference });
      return [{ filename: file.filename, content: file.buffer, contentType: "application/pdf" }];
    } catch (error) {
      // The message still goes out; the document can be downloaded from the account.
      this.logger.warn(`No ${kind} attached to ${event} for ${reference}: ${error instanceof Error ? error.message : error}`);
      return [];
    }
  }

  /**
   * One send attempt. Records the outcome on the log row and throws on failure,
   * so the queue can retry. `maxAttempts` decides whether a failure is final.
   */
  async send(logId: string, maxAttempts: number) {
    const log = await this.prisma.notificationLog.findUnique({ where: { id: logId } });
    if (!log || ["SENT", "DELIVERED", "SKIPPED"].includes(log.status)) return;
    const channel = log.channel as Channel;
    const data = (log.payload as Record<string, unknown> | null) ?? {};
    const template = await this.prisma.notificationTemplate.findUnique({ where: { event_channel: { event: log.event, channel } } });
    const body = render(template?.body ?? log.event, data);
    try {
      let providerRef: string | undefined;
      if (channel === "email") {
        if (!this.mailer) throw new Error("No email provider configured");
        const info = await this.mailer.sendMail({ from: config.smtp.from, to: log.recipient, subject: render(template?.subject ?? log.event, data), text: body, attachments: await this.attachments(log.event, data) });
        providerRef = info.messageId;
      } else if (channel === "whatsapp") {
        if (!template?.providerTemplate) throw new Error("WhatsApp needs an approved template name on this notification template");
        const response = await fetch(`https://graph.facebook.com/v20.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
          signal: AbortSignal.timeout(20_000), // a slow provider mustn't hang the request
          method: "POST",
          headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify({ messaging_product: "whatsapp", to: log.recipient.replace(/\D/g, ""), type: "template", template: { name: template.providerTemplate, language: { code: env.WHATSAPP_LANG ?? "en" }, components: [{ type: "body", parameters: Object.values(data).map((value) => ({ type: "text", text: String(value) })) }] } }),
        });
        if (!response.ok) throw new Error(`WhatsApp ${response.status}: ${await response.text()}`);
        providerRef = ((await response.json()) as { messages?: { id: string }[] }).messages?.[0]?.id;
      } else {
        // MSG91 Flow API; India requires a DLT-approved template, stored as providerTemplate.
        if (!template?.providerTemplate) throw new Error("SMS needs a DLT-approved template id on this notification template");
        const response = await fetch("https://control.msg91.com/api/v5/flow/", {
          signal: AbortSignal.timeout(20_000), // a slow provider mustn't hang the request
          method: "POST",
          headers: { authkey: env.MSG91_AUTH_KEY!, "Content-Type": "application/json" },
          body: JSON.stringify({ template_id: template.providerTemplate, sender: env.MSG91_SENDER_ID, short_url: "0", recipients: [{ mobiles: `91${log.recipient.replace(/\D/g, "").slice(-10)}`, ...data }] }),
        });
        if (!response.ok) throw new Error(`MSG91 ${response.status}: ${await response.text()}`);
        // The request id ties MSG91's delivery report back to this message.
        providerRef = ((await response.json().catch(() => ({}))) as { message?: string }).message;
      }
      await this.prisma.notificationLog.update({ where: { id: logId }, data: { status: "SENT", attempts: { increment: 1 }, sentAt: new Date(), providerRef, error: null, nextAttemptAt: null } });
    } catch (error) {
      // Some network errors (e.g. connection refused) carry only a code, not a message.
      const coded = error as { message?: string; code?: string };
      const message = (coded?.message || coded?.code || String(error)).slice(0, 500);
      const attempts = log.attempts + 1;
      const final = attempts >= maxAttempts;
      await this.prisma.notificationLog.update({ where: { id: logId }, data: { attempts, error: message, status: final ? "FAILED" : "QUEUED", nextAttemptAt: final || this.queue ? null : new Date(Date.now() + attempts * 5 * 60_000) } });
      this.logger.warn(`${log.event} via ${channel} failed (attempt ${attempts}${final ? ", giving up" : ""}): ${message}`);
      throw error;
    }
  }

  /** Without a queue: resends messages whose retry time has come. */
  async retryFailed() {
    if (this.queue) return;
    const due = await this.prisma.notificationLog.findMany({ where: { status: "QUEUED", attempts: { gt: 0, lt: MAX_ATTEMPTS }, nextAttemptAt: { lte: new Date() } }, take: 20 });
    for (const log of due) await this.send(log.id, MAX_ATTEMPTS).catch(() => undefined);
  }

  /** Staff retry of a failed message: starts its attempts again. */
  async retry(logId: string) {
    await this.prisma.notificationLog.update({ where: { id: logId }, data: { status: "QUEUED", attempts: 0, nextAttemptAt: null, error: null } });
    await this.enqueue(logId);
  }

  /** Delivery receipts from WhatsApp and MSG91. Unknown references are ignored. */
  async receipt(providerRef: string, status: "DELIVERED" | "FAILED", error?: string) {
    await this.prisma.notificationLog.updateMany({ where: { providerRef, status: { in: ["SENT", "DELIVERED", "QUEUED"] } }, data: { status, ...(error ? { error: error.slice(0, 500) } : {}) } });
  }

  async list(userId: string): Promise<AppNotification[]> {
    const rows = await this.prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 50 });
    return rows.map((row) => ({ id: row.id, title: row.title, body: row.body, href: row.href ?? undefined, createdAt: row.createdAt.toISOString(), read: !!row.readAt }));
  }

  async markAllRead(userId: string) {
    await this.prisma.notification.updateMany({ where: { userId, readAt: null }, data: { readAt: new Date() } });
  }
}

@ApiTags("Account")
@ApiBearerAuth()
@Controller("me/notifications")
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.notifications.list(user.id);
  }

  @HttpCode(204)
  @Post("read-all")
  async readAll(@CurrentUser() user: AuthUser) {
    await this.notifications.markAllRead(user.id);
  }
}
