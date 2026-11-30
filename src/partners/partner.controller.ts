import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, NotFoundException, Param, Patch, Post, Res, StreamableFile, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import { Throttle } from "@nestjs/throttler";
import { emailField, mobileField, nameField, passwordField } from "@travel/validations";
import * as argon2 from "argon2";
import type { Response } from "express";
import { createReadStream, existsSync } from "node:fs";
import { z } from "zod";
import { AuditService, StorageService } from "../admin/support";
import { setRefreshCookie } from "../auth/auth.controller";
import { AuthService } from "../auth/auth.service";
import { AppError, CurrentUser, Public, ZodPipe, type AuthUser } from "../common/http";
import { NotificationsService } from "../notifications/notifications.service";
import { PrismaService } from "../prisma/prisma.service";
import { EDITABLE_KYC, gstinField, ifscField, KYC_DOCUMENTS, panField, type PartnerKind } from "./common";

const text = (max: number) => z.string().trim().min(2).max(max);

const registerSchema = z.object({
  kind: z.enum(["agent", "vendor"]),
  name: nameField,
  email: emailField,
  mobile: mobileField,
  password: passwordField,
  confirmPassword: z.string(),
  acceptTerms: z.literal(true, { message: "Accept the partner terms to continue" }),
  businessName: text(120),
  address: text(300),
  pan: panField,
  gstin: gstinField,
  vendorType: z.string().trim().max(40).optional(),
}).refine((value) => value.password === value.confirmPassword, { message: "Passwords don't match", path: ["confirmPassword"] })
  .refine((value) => value.kind === "agent" || !!value.vendorType, { message: "Choose what you offer", path: ["vendorType"] });

const profileSchema = z.object({
  name: nameField.optional(),
  mobile: mobileField.optional(),
  businessName: text(120).optional(),
  ownerName: text(80).optional(),
  address: text(300).optional(),
  pan: panField.optional(),
  gstin: gstinField,
  defaultMarginPc: z.number().min(0).max(100).optional(),
  bankAccountName: text(120).optional(),
  bankAccountNumber: z.string().trim().regex(/^[0-9]{9,18}$/, "Enter a 9 to 18 digit account number").optional(),
  bankIfsc: ifscField.optional(),
});

/** Fields that identify the business or where money goes: locked while KYC is under review or approved. */
const LOCKED_FIELDS = ["businessName", "ownerName", "address", "pan", "gstin", "bankAccountName", "bankAccountNumber", "bankIfsc"] as const;

const mask = (account: string | null) => (account ? `•••• ${account.slice(-4)}` : null);

@Injectable()
export class PartnerService {
  constructor(private readonly prisma: PrismaService, private readonly auth: AuthService, private readonly storage: StorageService, private readonly notifications: NotificationsService, private readonly audit: AuditService) {}

  async register(input: z.infer<typeof registerSchema>) {
    const email = input.email.toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email } })) throw new AppError("An account with this email already exists. Sign in instead, or use another email.", HttpStatus.CONFLICT, "EMAIL_TAKEN");
    const vendorType = input.kind === "vendor" ? await this.prisma.vendorType.findUnique({ where: { key: input.vendorType! } }) : null;
    if (input.kind === "vendor" && !vendorType) throw new AppError("Choose what you offer.", HttpStatus.BAD_REQUEST, "BAD_VENDOR_TYPE");
    const user = await this.prisma.$transaction(async (tx) => {
      const created = await tx.user.create({ data: { email, mobile: input.mobile, passwordHash: await argon2.hash(input.password), profile: { create: { name: input.name } }, wallet: { create: {} } } });
      if (input.kind === "agent") await tx.agentProfile.create({ data: { userId: created.id, agencyName: input.businessName, ownerName: input.name, address: input.address, pan: input.pan, gstin: input.gstin } });
      else await tx.vendorProfile.create({ data: { userId: created.id, businessName: input.businessName, vendorTypeId: vendorType!.id, address: input.address, pan: input.pan, gstin: input.gstin } });
      return created;
    });
    await this.notifications.notify(user.id, { title: "Welcome to the partner programme", body: "Upload your KYC documents to get verified.", href: `/${input.kind}/kyc` });
    return this.auth.issueFor(user.id);
  }

  vendorTypes() {
    return this.prisma.vendorType.findMany({ orderBy: { name: "asc" }, select: { key: true, name: true } });
  }

  private async kindOf(userId: string): Promise<PartnerKind> {
    if (await this.prisma.agentProfile.count({ where: { userId } })) return "agent";
    if (await this.prisma.vendorProfile.count({ where: { userId } })) return "vendor";
    throw new AppError("This account isn't registered as an agent or vendor.", HttpStatus.FORBIDDEN, "NOT_PARTNER");
  }

  /** The submission being prepared (DRAFT), or the latest one. */
  private latestSubmission(userId: string) {
    return this.prisma.kycSubmission.findFirst({ where: { userId }, orderBy: { submittedAt: "desc" }, include: { documents: { select: { id: true, docType: true, mimeType: true, sizeBytes: true, uploadedAt: true } } } });
  }

  async me(userId: string) {
    const kind = await this.kindOf(userId);
    const [user, agent, vendor, wallet, submission, lastReviewed] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, email: true, mobile: true, profile: { select: { name: true } } } }),
      this.prisma.agentProfile.findUnique({ where: { userId } }),
      this.prisma.vendorProfile.findUnique({ where: { userId }, include: { vendorType: true } }),
      this.prisma.wallet.findUnique({ where: { userId }, select: { balance: true } }),
      this.latestSubmission(userId),
      this.prisma.kycSubmission.findFirst({ where: { userId, reviewNote: { not: null } }, orderBy: { reviewedAt: "desc" }, select: { status: true, reviewNote: true, reviewedAt: true } }),
    ]);
    const profile = agent
      ? { businessName: agent.agencyName, ownerName: agent.ownerName, address: agent.address, pan: agent.pan, gstin: agent.gstin, defaultMarginPc: Number(agent.defaultMarginPc), logoUrl: agent.logoUrl, kycStatus: agent.kycStatus, suspended: agent.suspended }
      : { businessName: vendor!.businessName, address: vendor!.address, pan: vendor!.pan, gstin: vendor!.gstin, vendorType: vendor!.vendorType.name, bankAccountName: vendor!.bankAccountName, bankAccountNumber: mask(vendor!.bankAccountNumber), bankIfsc: vendor!.bankIfsc, kycStatus: vendor!.kycStatus, suspended: vendor!.suspended };
    return {
      kind,
      user: { id: user.id, name: user.profile?.name ?? user.email, email: user.email, mobile: user.mobile },
      profile,
      wallet: kind === "agent" ? { balance: wallet?.balance ?? 0 } : null,
      kyc: {
        status: profile.kycStatus,
        editable: EDITABLE_KYC.includes(profile.kycStatus),
        documents: KYC_DOCUMENTS[kind],
        submission: submission ? { id: submission.id, status: submission.status, submittedAt: submission.status === "DRAFT" ? null : submission.submittedAt, documents: submission.documents } : null,
        review: lastReviewed,
      },
    };
  }

  async updateProfile(userId: string, input: z.infer<typeof profileSchema>, actor: AuthUser) {
    const kind = await this.kindOf(userId);
    const status = kind === "agent" ? (await this.prisma.agentProfile.findUniqueOrThrow({ where: { userId } })).kycStatus : (await this.prisma.vendorProfile.findUniqueOrThrow({ where: { userId } })).kycStatus;
    const locked = LOCKED_FIELDS.filter((field) => input[field] !== undefined);
    if (locked.length && !EDITABLE_KYC.includes(status)) throw new AppError("Business and bank details are locked while your KYC is under review or approved. Contact support to change them.", HttpStatus.CONFLICT, "KYC_LOCKED");
    await this.prisma.$transaction(async (tx) => {
      if (input.name || input.mobile) await tx.user.update({ where: { id: userId }, data: { mobile: input.mobile, profile: input.name ? { upsert: { create: { name: input.name }, update: { name: input.name } } } : undefined } });
      if (kind === "agent") {
        await tx.agentProfile.update({ where: { userId }, data: { agencyName: input.businessName, ownerName: input.ownerName, address: input.address, pan: input.pan, gstin: input.gstin, defaultMarginPc: input.defaultMarginPc } });
      } else {
        await tx.vendorProfile.update({ where: { userId }, data: { businessName: input.businessName, address: input.address, pan: input.pan, gstin: input.gstin, bankAccountName: input.bankAccountName, bankAccountNumber: input.bankAccountNumber, bankIfsc: input.bankIfsc } });
      }
    });
    await this.audit.log(actor.id, `${kind}.profile.update`, kind, userId, undefined, { ...input, bankAccountNumber: input.bankAccountNumber ? mask(input.bankAccountNumber) : undefined });
    return this.me(userId);
  }

  async uploadLogo(userId: string, file: Express.Multer.File | undefined) {
    if ((await this.kindOf(userId)) !== "agent") throw new AppError("Only agencies have a quotation logo.", HttpStatus.BAD_REQUEST, "NOT_AGENT");
    const saved = await this.storage.saveImage(file?.buffer as Buffer);
    await this.prisma.agentProfile.update({ where: { userId }, data: { logoUrl: saved.url } });
    return this.me(userId);
  }

  /** The DRAFT submission documents go into; created (carrying over earlier documents) when needed. */
  private async draft(userId: string, kind: PartnerKind) {
    const latest = await this.latestSubmission(userId);
    if (latest?.status === "DRAFT") return latest;
    const status = kind === "agent" ? (await this.prisma.agentProfile.findUniqueOrThrow({ where: { userId } })).kycStatus : (await this.prisma.vendorProfile.findUniqueOrThrow({ where: { userId } })).kycStatus;
    if (!EDITABLE_KYC.includes(status)) throw new AppError("Your documents are under review or already approved, so they can't be changed now.", HttpStatus.CONFLICT, "KYC_LOCKED");
    const previous = latest ? await this.prisma.kycDocument.findMany({ where: { submissionId: latest.id } }) : [];
    return this.prisma.kycSubmission.create({
      data: { userId, kind, status: "DRAFT", documents: { create: previous.map((document) => ({ docType: document.docType, storageKey: document.storageKey, mimeType: document.mimeType, sizeBytes: document.sizeBytes })) } },
      include: { documents: { select: { id: true, docType: true, mimeType: true, sizeBytes: true, uploadedAt: true } } },
    });
  }

  async uploadDocument(userId: string, docType: string, file: Express.Multer.File | undefined) {
    const kind = await this.kindOf(userId);
    if (!KYC_DOCUMENTS[kind].some((document) => document.type === docType)) throw new AppError("Unknown document type.", HttpStatus.BAD_REQUEST, "BAD_DOC_TYPE");
    const draft = await this.draft(userId, kind);
    const saved = await this.storage.saveDocument(file?.buffer as Buffer, `kyc-${userId}`);
    // One file per document type: a new upload replaces the earlier one.
    await this.prisma.$transaction([
      this.prisma.kycDocument.deleteMany({ where: { submissionId: draft.id, docType } }),
      this.prisma.kycDocument.create({ data: { submissionId: draft.id, docType, storageKey: saved.key, mimeType: saved.mime, sizeBytes: saved.size } }),
    ]);
    return this.me(userId);
  }

  async removeDocument(userId: string, documentId: string) {
    const kind = await this.kindOf(userId);
    const draft = await this.draft(userId, kind);
    const removed = await this.prisma.kycDocument.deleteMany({ where: { id: documentId, submissionId: draft.id } });
    if (!removed.count) throw new NotFoundException({ message: "Document not found", code: "NOT_FOUND" });
    return this.me(userId);
  }

  async document(userId: string, documentId: string) {
    const document = await this.prisma.kycDocument.findFirst({ where: { id: documentId, submission: { userId } } });
    const path = document ? this.storage.privatePath(document.storageKey) : null;
    if (!document || !path || !existsSync(path)) throw new NotFoundException({ message: "Document not found", code: "NOT_FOUND" });
    return { document, path };
  }

  async submit(userId: string, actor: AuthUser) {
    const kind = await this.kindOf(userId);
    const draft = await this.draft(userId, kind);
    const missing = KYC_DOCUMENTS[kind].filter((document) => document.required && !draft.documents.some((uploaded) => uploaded.docType === document.type));
    if (missing.length) throw new AppError(`Upload these first: ${missing.map((document) => document.label).join(", ")}.`, HttpStatus.BAD_REQUEST, "DOCUMENTS_MISSING");
    if (kind === "vendor") {
      const vendor = await this.prisma.vendorProfile.findUniqueOrThrow({ where: { userId } });
      if (!vendor.bankAccountName || !vendor.bankAccountNumber || !vendor.bankIfsc) throw new AppError("Add your bank account details so payouts can be made.", HttpStatus.BAD_REQUEST, "BANK_MISSING");
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.kycSubmission.update({ where: { id: draft.id }, data: { status: "SUBMITTED", submittedAt: new Date() } });
      if (kind === "agent") await tx.agentProfile.update({ where: { userId }, data: { kycStatus: "SUBMITTED" } });
      else await tx.vendorProfile.update({ where: { userId }, data: { kycStatus: "SUBMITTED" } });
    });
    await this.audit.log(actor.id, `${kind}.kyc.submit`, kind, userId);
    await this.notifications.notifyStaff(kind === "agent" ? "agents.write" : "vendors.write", { title: `New ${kind} KYC to review`, body: actor.email, href: `/admin/${kind}s/${userId}` });
    return this.me(userId);
  }
}

const upload = (field = "file") => UseInterceptors(FileInterceptor(field, { limits: { fileSize: StorageService.MAX_IMAGE_BYTES, files: 1 } }));

@ApiTags("Partners")
@Controller()
export class PartnerController {
  constructor(private readonly partners: PartnerService) {}

  /** Agent or vendor sign-up. Starts a partner session; KYC comes next. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post("partners/register")
  async register(@Body(new ZodPipe(registerSchema)) body: z.infer<typeof registerSchema>, @Res({ passthrough: true }) response: Response) {
    const issued = await this.partners.register(body);
    setRefreshCookie(response, issued, "partner");
    return issued.session;
  }

  /** For the vendor sign-up form. */
  @Public() @Get("partners/vendor-types") vendorTypes() { return this.partners.vendorTypes(); }

  @ApiBearerAuth() @Get("partner/me") me(@CurrentUser() user: AuthUser) { return this.partners.me(user.id); }
  @ApiBearerAuth() @Patch("partner/profile") profile(@Body(new ZodPipe(profileSchema)) body: z.infer<typeof profileSchema>, @CurrentUser() user: AuthUser) { return this.partners.updateProfile(user.id, body, user); }
  @ApiBearerAuth() @Post("partner/logo") @upload() logo(@UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() user: AuthUser) { return this.partners.uploadLogo(user.id, file); }
  @ApiBearerAuth() @Post("partner/kyc/documents/:docType") @upload() uploadDocument(@Param("docType") docType: string, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() user: AuthUser) { return this.partners.uploadDocument(user.id, docType, file); }
  @ApiBearerAuth() @Delete("partner/kyc/documents/:id") removeDocument(@Param("id") id: string, @CurrentUser() user: AuthUser) { return this.partners.removeDocument(user.id, id); }
  @ApiBearerAuth() @HttpCode(200) @Post("partner/kyc/submit") submit(@CurrentUser() user: AuthUser) { return this.partners.submit(user.id, user); }

  @ApiBearerAuth()
  @Get("partner/kyc/documents/:id")
  async document(@Param("id") id: string, @CurrentUser() user: AuthUser, @Res({ passthrough: true }) response: Response) {
    const { document, path } = await this.partners.document(user.id, id);
    response.setHeader("Content-Type", document.mimeType);
    response.setHeader("Content-Disposition", `inline; filename="${document.docType}"`);
    response.setHeader("Cache-Control", "private, no-store");
    return new StreamableFile(createReadStream(path));
  }
}
