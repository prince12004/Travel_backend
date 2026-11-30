import { ArgumentsHost, BadRequestException, Catch, createParamDecorator, ExceptionFilter, ExecutionContext, HttpException, HttpStatus, Logger, PipeTransform, SetMetadata } from "@nestjs/common";
import { BookingRejected } from "@travel/pricing";
import type { Request, Response } from "express";
import { ZodError, type ZodType } from "zod";

/** Validates a body or query against a shared Zod schema. */
export class ZodPipe<T> implements PipeTransform {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const parsed = this.schema.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new BadRequestException({ message: issue ? `${issue.path.join(".") || "body"}: ${issue.message}` : "Invalid request", code: "VALIDATION_FAILED" });
    }
    return parsed.data;
  }
}

/** Errors meant for the customer. The message is shown as-is in the UI. */
export class AppError extends HttpException {
  constructor(message: string, status: HttpStatus, code?: string) {
    super({ message, code }, status);
  }
}

export interface AuthUser {
  id: string;
  email: string;
  roles: string[];
  permissions: string[];
}

export type AuthedRequest = Request & { user?: AuthUser; rawBody?: Buffer };

export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext) => context.switchToHttp().getRequest<AuthedRequest>().user);

export const IS_PUBLIC = "isPublic";
/** No login needed; if a valid token is sent, the user is still attached. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const PERMISSIONS = "permissions";
export const RequirePermissions = (...permissions: string[]) => SetMetadata(PERMISSIONS, permissions);

/** One error shape for the whole API: { message, code }. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly logger = new Logger("API");

  catch(error: unknown, host: ArgumentsHost) {
    const response = host.switchToHttp().getResponse<Response>();
    const request = host.switchToHttp().getRequest<Request>();
    if (error instanceof HttpException) {
      const body = error.getResponse();
      const payload = typeof body === "string" ? { message: body } : (body as { message?: string | string[]; code?: string });
      const message = Array.isArray(payload.message) ? payload.message.join("; ") : payload.message;
      response.status(error.getStatus()).json({ message: message ?? error.message, code: payload.code });
      return;
    }
    if (error instanceof BookingRejected) {
      response.status(HttpStatus.CONFLICT).json({ message: error.message, code: "BOOKING_REJECTED" });
      return;
    }
    if (error instanceof ZodError) {
      response.status(HttpStatus.BAD_REQUEST).json({ message: error.issues[0]?.message ?? "Invalid request", code: "VALIDATION_FAILED" });
      return;
    }
    this.logger.error(`${request.method} ${request.url}`, error instanceof Error ? error.stack : String(error));
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json({ message: "Something went wrong on our side. Please try again.", code: "INTERNAL" });
  }
}
