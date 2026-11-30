import { HttpStatus, Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import type { User as DbUser, UserProfile, Role } from "@prisma/client";
import type { AuthSession, User } from "@travel/types";
import argon2 from "argon2";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { AppError, type AuthUser } from "../common/http";
import { config } from "../config";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";

type FullUser = DbUser & { profile: UserProfile | null; roles: { role: Role }[] };

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const OTP_TTL_MS = 5 * 60_000;
const RESET_TTL_MS = 30 * 60_000;
const MAX_OTP_ATTEMPTS = 5;

export interface IssuedSession {
  session: AuthSession;
  refreshToken: string;
  refreshExpires: Date;
}

@Injectable()
export class AuthService {
  constructor(private readonly prisma: PrismaService, private readonly jwt: JwtService, private readonly notifications: NotificationsService) {}

  private readonly include = { profile: true, roles: { include: { role: true } } } as const;

  toUser(user: FullUser): User {
    const keys = user.roles.map((entry) => entry.role.key);
    const role = keys.includes("admin") || user.roles.some((entry) => entry.role.isStaff) ? "admin" : keys.includes("agent") ? "agent" : keys.includes("vendor") ? "vendor" : "customer";
    return { id: user.id, name: user.profile?.name ?? user.email, email: user.email, mobile: user.mobile ?? "", role, emailVerified: user.emailVerified, mobileVerified: user.mobileVerified, createdAt: user.createdAt.toISOString(), ...(user.profile?.avatarUrl ? { avatarUrl: user.profile.avatarUrl } : {}) };
  }

  /** Roles and permissions are looked up on every request, so revoking access takes effect immediately. */
  async authUser(userId: string): Promise<AuthUser | null> {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, include: { roles: { include: { role: { include: { permissions: { include: { permission: true } } } } } } } });
    if (!user || user.status === "BLOCKED") return null;
    return {
      id: user.id,
      email: user.email,
      roles: user.roles.map((entry) => entry.role.key),
      permissions: [...new Set(user.roles.flatMap((entry) => entry.role.permissions.map((link) => link.permission.key)))],
    };
  }

  /** Starts a session for a user created elsewhere (partner registration). */
  async issueFor(userId: string) {
    return this.issue(await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, include: this.include }));
  }

  private async issue(user: FullUser, family: string = randomUUID()): Promise<IssuedSession> {
    const accessToken = await this.jwt.signAsync({ sub: user.id }, { secret: config.jwtAccessSecret, expiresIn: config.accessTokenTtl as never });
    const refreshToken = randomBytes(48).toString("base64url");
    const refreshExpires = new Date(Date.now() + config.refreshTokenDays * 86_400_000);
    await this.prisma.refreshToken.create({ data: { userId: user.id, tokenHash: sha256(refreshToken), family, expiresAt: refreshExpires } });
    return { session: { user: this.toUser(user), accessToken, expiresAt: refreshExpires.toISOString() }, refreshToken, refreshExpires };
  }

  async register(input: { name: string; email: string; mobile: string; password: string }) {
    const email = input.email.toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email } })) throw new AppError("An account with this email already exists.", HttpStatus.CONFLICT, "EMAIL_TAKEN");
    const customer = await this.prisma.role.findUniqueOrThrow({ where: { key: "customer" } });
    const user = await this.prisma.user.create({
      data: { email, mobile: input.mobile, passwordHash: await argon2.hash(input.password), profile: { create: { name: input.name } }, roles: { create: [{ roleId: customer.id }] }, wallet: { create: {} } },
      include: this.include,
    });
    await this.notifications.notify(user.id, { title: "Welcome aboard", body: "Your account is ready. Verify your mobile number to secure it.", href: "/my-account/profile" });
    return this.issue(user);
  }

  /** `scope` picks which panel the login is for: staff need a staff role, partners an agent or vendor profile. */
  async login(email: string, password: string, scope?: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() }, include: this.include });
    // Hash even when the user is missing, so response time doesn't reveal which emails exist.
    const valid = user ? await argon2.verify(user.passwordHash, password) : (await argon2.hash(password), false);
    if (!user || !valid) throw new AppError("Email or password is incorrect.", HttpStatus.UNAUTHORIZED, "INVALID_CREDENTIALS");
    if (user.status === "BLOCKED") throw new AppError("This account has been suspended. Please contact support.", HttpStatus.FORBIDDEN, "BLOCKED");
    if (scope === "admin" && !user.roles.some((entry) => entry.role.isStaff)) throw new AppError("This account doesn't have admin access.", HttpStatus.FORBIDDEN, "NOT_STAFF");
    if (scope === "partner") {
      const [agent, vendor] = await Promise.all([this.prisma.agentProfile.count({ where: { userId: user.id } }), this.prisma.vendorProfile.count({ where: { userId: user.id } })]);
      if (!agent && !vendor) throw new AppError("This account isn't registered as an agent or vendor. Use the customer login, or register as a partner.", HttpStatus.FORBIDDEN, "NOT_PARTNER");
    }
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    return this.issue(user);
  }

  /** Rotates the refresh token. Reusing an old token revokes every token in its family. */
  async refresh(token: string | undefined) {
    if (!token) throw new AppError("Please log in again.", HttpStatus.UNAUTHORIZED, "NO_REFRESH");
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256(token) } });
    if (!stored) throw new AppError("Please log in again.", HttpStatus.UNAUTHORIZED, "REFRESH_INVALID");
    if (stored.revokedAt) {
      await this.prisma.refreshToken.updateMany({ where: { family: stored.family, revokedAt: null }, data: { revokedAt: new Date() } });
      throw new AppError("Please log in again.", HttpStatus.UNAUTHORIZED, "REFRESH_REUSED");
    }
    if (stored.expiresAt < new Date()) throw new AppError("Please log in again.", HttpStatus.UNAUTHORIZED, "REFRESH_EXPIRED");
    const user = await this.prisma.user.findUnique({ where: { id: stored.userId }, include: this.include });
    if (!user || user.status === "BLOCKED") throw new AppError("Please log in again.", HttpStatus.UNAUTHORIZED, "REFRESH_INVALID");
    await this.prisma.refreshToken.update({ where: { id: stored.id }, data: { revokedAt: new Date() } });
    return this.issue(user, stored.family);
  }

  async logout(token: string | undefined) {
    if (token) await this.prisma.refreshToken.updateMany({ where: { tokenHash: sha256(token), revokedAt: null }, data: { revokedAt: new Date() } });
  }

  async requestOtp(userId: string, channel: "email" | "mobile") {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const code = String(randomInt(100000, 1000000));
    const purpose = channel === "email" ? "VERIFY_EMAIL" : "VERIFY_MOBILE";
    await this.prisma.otpVerification.updateMany({ where: { userId, purpose, consumedAt: null }, data: { consumedAt: new Date() } });
    await this.prisma.otpVerification.create({ data: { userId, purpose, codeHash: sha256(`${userId}:${code}`), expiresAt: new Date(Date.now() + OTP_TTL_MS) } });
    const sentTo = channel === "email" ? user.email : (user.mobile ?? "");
    await this.notifications.dispatch("otp", channel === "email" ? "email" : "sms", sentTo, { code });
    return { sentTo, demoCode: config.exposeCodes ? code : undefined };
  }

  async verifyOtp(userId: string, channel: "email" | "mobile", code: string) {
    const purpose = channel === "email" ? "VERIFY_EMAIL" : "VERIFY_MOBILE";
    const otp = await this.prisma.otpVerification.findFirst({ where: { userId, purpose, consumedAt: null }, orderBy: { createdAt: "desc" } });
    if (!otp) throw new AppError("Request a new code first.", HttpStatus.BAD_REQUEST, "OTP_MISSING");
    if (otp.expiresAt < new Date()) throw new AppError("That code has expired. Request a new one.", HttpStatus.BAD_REQUEST, "OTP_EXPIRED");
    if (otp.attempts >= MAX_OTP_ATTEMPTS) throw new AppError("Too many attempts. Request a new code.", HttpStatus.TOO_MANY_REQUESTS, "OTP_LOCKED");
    const ok = timingSafeEqual(Buffer.from(otp.codeHash), Buffer.from(sha256(`${userId}:${code}`)));
    if (!ok) {
      await this.prisma.otpVerification.update({ where: { id: otp.id }, data: { attempts: { increment: 1 } } });
      throw new AppError("That code isn't right. Check and try again.", HttpStatus.BAD_REQUEST, "OTP_INVALID");
    }
    await this.prisma.otpVerification.update({ where: { id: otp.id }, data: { consumedAt: new Date() } });
    const user = await this.prisma.user.update({ where: { id: userId }, data: channel === "email" ? { emailVerified: true } : { mobileVerified: true }, include: this.include });
    return this.toUser(user);
  }

  async forgotPassword(email: string) {
    const user = await this.prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    // Same response whether or not the account exists, so emails can't be probed.
    if (!user) return {};
    const token = randomBytes(32).toString("base64url");
    await this.prisma.otpVerification.create({ data: { userId: user.id, purpose: "RESET_PASSWORD", codeHash: sha256(token), expiresAt: new Date(Date.now() + RESET_TTL_MS) } });
    await this.notifications.dispatch("password.reset", "email", user.email, { link: `${config.adminUrl.replace(/\/admin$/, "")}/reset-password?token=${token}` });
    return { demoResetPath: config.exposeCodes ? `/reset-password?token=${token}` : undefined };
  }

  async resetPassword(token: string, password: string) {
    const otp = await this.prisma.otpVerification.findFirst({ where: { purpose: "RESET_PASSWORD", codeHash: sha256(token), consumedAt: null } });
    if (!otp || otp.expiresAt < new Date()) throw new AppError("This reset link is invalid or has expired.", HttpStatus.BAD_REQUEST, "RESET_INVALID");
    await this.prisma.$transaction([
      this.prisma.otpVerification.update({ where: { id: otp.id }, data: { consumedAt: new Date() } }),
      this.prisma.user.update({ where: { id: otp.userId }, data: { passwordHash: await argon2.hash(password) } }),
      // Signing out everywhere after a reset.
      this.prisma.refreshToken.updateMany({ where: { userId: otp.userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
  }

  async updateProfile(userId: string, input: { name: string; email: string; mobile: string }) {
    const current = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const email = input.email.toLowerCase();
    if (email !== current.email && (await this.prisma.user.findUnique({ where: { email } }))) throw new AppError("Another account already uses this email.", HttpStatus.CONFLICT, "EMAIL_TAKEN");
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        email,
        mobile: input.mobile,
        emailVerified: email === current.email && current.emailVerified,
        mobileVerified: input.mobile === current.mobile && current.mobileVerified,
        profile: { upsert: { create: { name: input.name }, update: { name: input.name } } },
      },
      include: this.include,
    });
    return this.toUser(user);
  }

  async changePassword(userId: string, currentPassword: string, password: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!(await argon2.verify(user.passwordHash, currentPassword))) throw new AppError("Your current password is incorrect.", HttpStatus.BAD_REQUEST, "WRONG_PASSWORD");
    await this.prisma.user.update({ where: { id: userId }, data: { passwordHash: await argon2.hash(password) } });
  }
}
