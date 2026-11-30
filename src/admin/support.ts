import { BadRequestException, Injectable, Logger, PayloadTooLargeException, UnsupportedMediaTypeException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { config } from "../config";
import { PrismaService } from "../prisma/prisma.service";

/** Who did what, with before/after snapshots. Written for every admin change. */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async log(actorId: string | undefined, action: string, entity: string, entityId?: string | null, before?: unknown, after?: unknown) {
    await this.prisma.auditLog.create({
      data: { actorId, action, entity, entityId: entityId ?? undefined, before: (before ?? undefined) as Prisma.InputJsonValue | undefined, after: (after ?? undefined) as Prisma.InputJsonValue | undefined },
    });
  }
}

/**
 * Tells the website to refresh its cached pages after content changes.
 * Calls are debounced so a burst of edits triggers one refresh.
 */
@Injectable()
export class RevalidateService {
  private readonly logger = new Logger("Revalidate");
  private timer?: ReturnType<typeof setTimeout>;

  trigger() {
    if (!config.webRevalidateUrl) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      fetch(config.webRevalidateUrl, { method: "POST", headers: { "x-revalidate-secret": config.revalidateSecret } })
        .then((response) => { if (!response.ok) this.logger.warn(`Website refresh failed: ${response.status}`); })
        .catch((error) => this.logger.warn(`Website refresh failed: ${error instanceof Error ? error.message : error}`));
    }, 300);
  }
}

const SIGNATURES: { mime: string; ext: string; test: (bytes: Buffer) => boolean }[] = [
  { mime: "image/jpeg", ext: "jpg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: "image/png", ext: "png", test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/webp", ext: "webp", test: (b) => b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP" },
];

/**
 * File storage. Public files are served from /uploads; private files (KYC
 * documents) are never served directly. The type is decided by the file's
 * bytes, not its name or the browser's claim.
 */
@Injectable()
export class StorageService {
  readonly root = resolve(process.cwd(), "uploads");
  static readonly MAX_IMAGE_BYTES = 8 * 1024 * 1024;

  sniffImage(buffer: Buffer) {
    return SIGNATURES.find((signature) => signature.test(buffer)) ?? null;
  }

  async saveImage(buffer: Buffer) {
    if (!buffer?.length) throw new BadRequestException({ message: "Choose a file to upload.", code: "NO_FILE" });
    if (buffer.length > StorageService.MAX_IMAGE_BYTES) throw new PayloadTooLargeException({ message: "Images must be 8 MB or smaller.", code: "TOO_LARGE" });
    const type = this.sniffImage(buffer);
    if (!type) throw new UnsupportedMediaTypeException({ message: "Upload a JPG, PNG or WebP image.", code: "BAD_TYPE" });
    const now = new Date();
    const key = `public/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}.${type.ext}`;
    const path = join(this.root, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, buffer);
    return { key, mime: type.mime, url: `${config.publicApiUrl}/uploads/${key.replace(/^public\//, "")}` };
  }

  /**
   * Saves a private document (KYC): PDF, JPG or PNG up to 8 MB. Stored under
   * private/, which is never served statically; staff and the owner read it
   * through an authorised endpoint.
   */
  async saveDocument(buffer: Buffer, folder: string) {
    if (!buffer?.length) throw new BadRequestException({ message: "Choose a file to upload.", code: "NO_FILE" });
    if (buffer.length > StorageService.MAX_IMAGE_BYTES) throw new PayloadTooLargeException({ message: "Documents must be 8 MB or smaller.", code: "TOO_LARGE" });
    const pdf = buffer.subarray(0, 5).toString("ascii") === "%PDF-" ? { mime: "application/pdf", ext: "pdf" } : null;
    const image = this.sniffImage(buffer);
    const type = pdf ?? (image && image.ext !== "webp" ? image : null);
    if (!type) throw new UnsupportedMediaTypeException({ message: "Upload a PDF, JPG or PNG file.", code: "BAD_TYPE" });
    const key = `private/${folder.replace(/[^a-z0-9-]/gi, "")}/${randomUUID()}.${type.ext}`;
    const path = join(this.root, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, buffer);
    return { key, mime: type.mime, size: buffer.length };
  }

  /** Absolute path of a private file, or null if the key isn't a private one. */
  privatePath(key: string) {
    return key.startsWith("private/") && !key.includes("..") ? join(this.root, key) : null;
  }
}
