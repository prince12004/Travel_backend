import { Body, Controller, Get, Module, Param, Post, Query } from "@nestjs/common";
import { JwtModule } from "@nestjs/jwt";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { z } from "zod";
import { AuthService } from "../auth/auth.service";
import { CurrentUser, Public, RequirePermissions, ZodPipe, type AuthUser } from "../common/http";
import { NotificationsModule } from "../notifications/notifications.module";
import { ChatGateway } from "./chat.gateway";
import { ChatService, MAX_MESSAGE } from "./chat.service";

const startSchema = z.object({
  leadReference: z.string().trim().min(4).max(40),
  transcript: z.array(z.object({ from: z.enum(["bot", "you"]), text: z.string().max(MAX_MESSAGE) })).max(60),
});

@ApiTags("Chat")
@Controller()
export class ChatController {
  constructor(private readonly chat: ChatService, private readonly gateway: ChatGateway) {}

  /** Whether a travel expert is online right now. */
  @Public() @Get("chat/status") status() { return { staffOnline: this.gateway.staffOnline() > 0 }; }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post("chat/conversations")
  async start(@Body(new ZodPipe(startSchema)) body: z.infer<typeof startSchema>) {
    const started = await this.chat.start(body);
    this.gateway.announce(started.id);
    return started;
  }

  @ApiBearerAuth() @RequirePermissions("leads.read") @Get("admin/chat") list(@Query() query: { status?: string; mine?: string }, @CurrentUser() user: AuthUser) { return this.chat.list(query, user.id); }
  @ApiBearerAuth() @RequirePermissions("leads.read") @Get("admin/chat/:id") detail(@Param("id") id: string) { return this.chat.detail(id); }
}

@Module({ imports: [JwtModule.register({}), NotificationsModule], controllers: [ChatController], providers: [ChatService, ChatGateway, AuthService] })
export class ChatModule {}
