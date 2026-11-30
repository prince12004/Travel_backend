import { Body, Controller, ForbiddenException, Get, HttpCode, Logger, Post, Query, Req } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Public, type AuthedRequest } from "../common/http";
import { config } from "../config";
import { NotificationsService } from "./notifications.service";

const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

interface WhatsAppPayload { entry?: { changes?: { value?: { statuses?: { id: string; status: string; errors?: { title?: string; message?: string }[] }[] } }[] }[] }
type Msg91Report = { requestId?: string; report?: { status?: string; desc?: string }[] };

/**
 * Delivery receipts from the messaging providers. They only ever move a
 * message to DELIVERED or FAILED; anything unrecognised is ignored.
 */
@ApiExcludeController()
@Public()
@Controller("webhooks")
export class WebhooksController {
  private readonly logger = new Logger("Webhooks");

  constructor(private readonly notifications: NotificationsService) {}

  /** Meta's one-time subscription check. */
  @Get("whatsapp")
  verify(@Query("hub.mode") mode: string, @Query("hub.verify_token") token: string, @Query("hub.challenge") challenge: string) {
    if (mode !== "subscribe" || !config.whatsappVerifyToken || !equal(token ?? "", config.whatsappVerifyToken)) throw new ForbiddenException({ message: "Verification failed", code: "FORBIDDEN" });
    return challenge;
  }

  /** Message status updates, signed with the app secret (X-Hub-Signature-256). */
  @Post("whatsapp")
  @HttpCode(200)
  async whatsapp(@Req() request: AuthedRequest) {
    const signature = String(request.headers["x-hub-signature-256"] ?? "");
    if (!config.whatsappAppSecret || !request.rawBody) throw new ForbiddenException({ message: "Webhook not configured", code: "FORBIDDEN" });
    const expected = `sha256=${createHmac("sha256", config.whatsappAppSecret).update(request.rawBody).digest("hex")}`;
    if (!equal(signature, expected)) throw new ForbiddenException({ message: "Bad signature", code: "FORBIDDEN" });
    const payload = request.body as WhatsAppPayload;
    for (const change of payload.entry?.flatMap((entry) => entry.changes ?? []) ?? []) {
      for (const status of change.value?.statuses ?? []) {
        if (status.status === "delivered" || status.status === "read") await this.notifications.receipt(status.id, "DELIVERED");
        else if (status.status === "failed") await this.notifications.receipt(status.id, "FAILED", status.errors?.map((error) => error.message ?? error.title).join("; ") || "WhatsApp reported a failure");
      }
    }
    return { ok: true };
  }

  /** MSG91 delivery reports, authenticated by the token in the callback URL. */
  @Post("msg91")
  @HttpCode(200)
  async msg91(@Query("token") token: string, @Body() body: Msg91Report | Msg91Report[] | { data?: string }) {
    if (!config.msg91WebhookToken || !equal(token ?? "", config.msg91WebhookToken)) throw new ForbiddenException({ message: "Bad token", code: "FORBIDDEN" });
    // MSG91 sends either a JSON array or a form field `data` holding the JSON.
    const raw = !Array.isArray(body) && "data" in body && typeof body.data === "string" ? JSON.parse(body.data) : body;
    const reports: Msg91Report[] = Array.isArray(raw) ? raw : [raw as Msg91Report];
    for (const report of reports) {
      if (!report.requestId) continue;
      const states = (report.report ?? []).map((item) => `${item.desc ?? ""} ${item.status ?? ""}`.toUpperCase());
      if (states.some((state) => /DELIVERED|\b1\b/.test(state))) await this.notifications.receipt(report.requestId, "DELIVERED");
      else if (states.some((state) => /FAIL|REJECT|\b2\b|\b16\b/.test(state))) await this.notifications.receipt(report.requestId, "FAILED", states.join(", "));
    }
    this.logger.log(`MSG91 receipts: ${reports.length}`);
    return { ok: true };
  }
}
