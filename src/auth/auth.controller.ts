import { Body, Controller, HttpCode, Patch, Post, Query, Req, Res } from "@nestjs/common";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { forgotPasswordSchema, loginSchema, otpSchema, profileSchema, registerRequestSchema, passwordField } from "@travel/validations";
import type { Response } from "express";
import { z } from "zod";
import { CurrentUser, Public, ZodPipe, type AuthUser, type AuthedRequest } from "../common/http";
import { config } from "../config";
import { AuthService, type IssuedSession } from "./auth.service";

/** Customer and staff sessions use separate refresh cookies, so both can be signed in at once. */
/** Each panel keeps its own session cookie, so a customer, partner and staff login can coexist in one browser. */
const cookieFor = (scope?: string) => (scope === "admin" ? "mt_art" : scope === "partner" ? "mt_prt" : "mt_rt");
const channelSchema = z.object({ channel: z.enum(["email", "mobile"]) });
const verifySchema = channelSchema.extend(otpSchema.shape);
const resetSchema = z.object({ token: z.string().min(10).max(200), password: passwordField });

export function setRefreshCookie(response: Response, issued: IssuedSession, scope?: string) {
  response.cookie(cookieFor(scope), issued.refreshToken, { httpOnly: true, secure: config.secureCookies, sameSite: "lax", path: "/api/v1/auth", expires: issued.refreshExpires });
}

@ApiTags("Auth")
@Controller("auth")
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post("register")
  async register(@Body(new ZodPipe(registerRequestSchema)) body: z.infer<typeof registerRequestSchema>, @Res({ passthrough: true }) response: Response) {
    const issued = await this.auth.register(body);
    setRefreshCookie(response, issued);
    return issued.session;
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post("login")
  async login(@Body(new ZodPipe(loginSchema)) body: z.infer<typeof loginSchema>, @Res({ passthrough: true }) response: Response, @Query("scope") scope?: string) {
    const issued = await this.auth.login(body.email, body.password, scope);
    setRefreshCookie(response, issued, scope);
    return issued.session;
  }

  @Public()
  @HttpCode(200)
  @Post("refresh")
  async refresh(@Req() request: AuthedRequest, @Res({ passthrough: true }) response: Response, @Query("scope") scope?: string) {
    const issued = await this.auth.refresh(request.cookies?.[cookieFor(scope)]);
    setRefreshCookie(response, issued, scope);
    return issued.session;
  }

  @Public()
  @HttpCode(204)
  @Post("logout")
  async logout(@Req() request: AuthedRequest, @Res({ passthrough: true }) response: Response, @Query("scope") scope?: string) {
    await this.auth.logout(request.cookies?.[cookieFor(scope)]);
    response.clearCookie(cookieFor(scope), { path: "/api/v1/auth" });
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post("otp")
  requestOtp(@CurrentUser() user: AuthUser, @Body(new ZodPipe(channelSchema)) body: z.infer<typeof channelSchema>) {
    return this.auth.requestOtp(user.id, body.channel);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post("otp/verify")
  verifyOtp(@CurrentUser() user: AuthUser, @Body(new ZodPipe(verifySchema)) body: z.infer<typeof verifySchema>) {
    return this.auth.verifyOtp(user.id, body.channel, body.code);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post("password/forgot")
  forgot(@Body(new ZodPipe(forgotPasswordSchema)) body: z.infer<typeof forgotPasswordSchema>) {
    return this.auth.forgotPassword(body.email);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(204)
  @Post("password/reset")
  async reset(@Body(new ZodPipe(resetSchema)) body: z.infer<typeof resetSchema>) {
    await this.auth.resetPassword(body.token, body.password);
  }
}

const changeSchema = z.object({ currentPassword: z.string().min(1), password: passwordField });

@ApiTags("Account")
@ApiBearerAuth()
@Controller("me")
export class MeController {
  constructor(private readonly auth: AuthService) {}

  @Patch()
  update(@CurrentUser() user: AuthUser, @Body(new ZodPipe(profileSchema)) body: z.infer<typeof profileSchema>) {
    return this.auth.updateProfile(user.id, body);
  }

  @HttpCode(204)
  @Post("password")
  async password(@CurrentUser() user: AuthUser, @Body(new ZodPipe(changeSchema)) body: z.infer<typeof changeSchema>) {
    await this.auth.changePassword(user.id, body.currentPassword, body.password);
  }
}
