import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, Module, Param, Post, Put, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiTags } from "@nestjs/swagger";
import type { Prisma } from "@prisma/client";
import { customDraftSchema } from "@travel/validations";
import { z } from "zod";
import { AdminModule } from "../admin/admin.module";
import { StorageService } from "../admin/support";
import { AppError, CurrentUser, ZodPipe, type AuthUser } from "../common/http";
import { PrismaService } from "../prisma/prisma.service";

const favouriteSchema = z.object({
  kind: z.enum(["package", "property", "destination"]),
  slug: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  image: z.string().trim().max(500),
  // Only links within the site.
  href: z.string().trim().max(300).regex(/^\/[^/]/, "Use a link within the site"),
});
const mergeSchema = z.object({ items: z.array(favouriteSchema).max(200) });
const savedPackageSchema = z.object({ draft: customDraftSchema });
const MAX_SAVED = 20;

/**
 * Things a customer keeps on their account rather than in one browser:
 * favourites, saved custom packages and a profile photo.
 */
@Injectable()
export class AccountService {
  constructor(private readonly prisma: PrismaService, private readonly storage: StorageService) {}

  async favourites(userId: string) {
    const rows = await this.prisma.favourite.findMany({ where: { userId }, orderBy: { createdAt: "desc" } });
    return rows.map((row) => ({ kind: row.kind, slug: row.slug, title: row.title ?? row.slug, image: row.image ?? "", href: row.href ?? "/" }));
  }

  async saveFavourite(userId: string, input: z.infer<typeof favouriteSchema>) {
    await this.prisma.favourite.upsert({ where: { userId_kind_slug: { userId, kind: input.kind, slug: input.slug } }, update: { title: input.title, image: input.image, href: input.href }, create: { userId, ...input } });
    return this.favourites(userId);
  }

  async removeFavourite(userId: string, kind: string, slug: string) {
    await this.prisma.favourite.deleteMany({ where: { userId, kind, slug } });
    return this.favourites(userId);
  }

  /** On sign-in: adds favourites saved in this browser to the account. */
  async mergeFavourites(userId: string, items: z.infer<typeof favouriteSchema>[]) {
    for (const item of items) await this.prisma.favourite.upsert({ where: { userId_kind_slug: { userId, kind: item.kind, slug: item.slug } }, update: {}, create: { userId, ...item } });
    return this.favourites(userId);
  }

  async savedPackages(userId: string) {
    const rows = await this.prisma.customPackage.findMany({ where: { userId, draft: { not: null } }, orderBy: { updatedAt: "desc" }, take: MAX_SAVED });
    return rows.map((row) => ({ ...(row.draft as Record<string, unknown>), id: row.id, updatedAt: row.updatedAt.toISOString() }));
  }

  /** Saves (or updates) one builder draft under its own id. */
  async savePackage(userId: string, id: string, draft: z.infer<typeof customDraftSchema>) {
    if (!/^[0-9a-f-]{8,64}$/i.test(id)) throw new AppError("Invalid package id.", HttpStatus.BAD_REQUEST, "BAD_ID");
    const existing = await this.prisma.customPackage.findUnique({ where: { id }, select: { userId: true } });
    if (existing && existing.userId !== userId) throw new AppError("This package belongs to another account.", HttpStatus.CONFLICT, "NOT_YOURS");
    if (!existing && (await this.prisma.customPackage.count({ where: { userId, draft: { not: null } } })) >= MAX_SAVED) throw new AppError(`You can keep up to ${MAX_SAVED} saved packages. Delete one first.`, HttpStatus.CONFLICT, "TOO_MANY");
    const data = {
      draft: { ...draft, id } as unknown as Prisma.InputJsonValue,
      destinations: draft.destinations, adults: draft.adults, children: draft.children, pickup: draft.pickup ?? "", drop: draft.drop ?? "",
      startDate: draft.startDate ? new Date(`${draft.startDate}T00:00:00Z`) : null, endDate: draft.endDate ? new Date(`${draft.endDate}T00:00:00Z`) : null,
    };
    await this.prisma.customPackage.upsert({ where: { id }, update: data, create: { id, userId, ...data } });
    return this.savedPackages(userId);
  }

  async removePackage(userId: string, id: string) {
    await this.prisma.customPackage.deleteMany({ where: { id, userId } });
    return this.savedPackages(userId);
  }

  async setAvatar(userId: string, file: Express.Multer.File | undefined) {
    const saved = await this.storage.saveImage(file?.buffer as Buffer);
    await this.prisma.userProfile.update({ where: { userId }, data: { avatarUrl: saved.url } });
    return { avatarUrl: saved.url };
  }

  async removeAvatar(userId: string) {
    await this.prisma.userProfile.update({ where: { userId }, data: { avatarUrl: null } });
  }
}

@ApiTags("Account")
@ApiBearerAuth()
@Controller("me")
export class AccountController {
  constructor(private readonly account: AccountService) {}

  @Get("favourites") favourites(@CurrentUser() user: AuthUser) { return this.account.favourites(user.id); }
  @Put("favourites") saveFavourite(@CurrentUser() user: AuthUser, @Body(new ZodPipe(favouriteSchema)) body: z.infer<typeof favouriteSchema>) { return this.account.saveFavourite(user.id, body); }
  @Delete("favourites/:kind/:slug") removeFavourite(@CurrentUser() user: AuthUser, @Param("kind") kind: string, @Param("slug") slug: string) { return this.account.removeFavourite(user.id, kind, slug); }
  @HttpCode(200) @Post("favourites/merge") merge(@CurrentUser() user: AuthUser, @Body(new ZodPipe(mergeSchema)) body: z.infer<typeof mergeSchema>) { return this.account.mergeFavourites(user.id, body.items); }

  @Get("custom-packages") packages(@CurrentUser() user: AuthUser) { return this.account.savedPackages(user.id); }
  @Put("custom-packages/:id") savePackage(@CurrentUser() user: AuthUser, @Param("id") id: string, @Body(new ZodPipe(savedPackageSchema)) body: z.infer<typeof savedPackageSchema>) { return this.account.savePackage(user.id, id, body.draft); }
  @Delete("custom-packages/:id") removePackage(@CurrentUser() user: AuthUser, @Param("id") id: string) { return this.account.removePackage(user.id, id); }

  @Post("avatar") @UseInterceptors(FileInterceptor("file", { limits: { fileSize: StorageService.MAX_IMAGE_BYTES, files: 1 } })) avatar(@CurrentUser() user: AuthUser, @UploadedFile() file: Express.Multer.File | undefined) { return this.account.setAvatar(user.id, file); }
  @HttpCode(204) @Delete("avatar") async removeAvatar(@CurrentUser() user: AuthUser) { await this.account.removeAvatar(user.id); }
}

@Module({ imports: [AdminModule], controllers: [AccountController], providers: [AccountService] })
export class AccountModule {}
