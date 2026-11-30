import { CanActivate, ExecutionContext, HttpStatus, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import { AppError, IS_PUBLIC, PERMISSIONS, type AuthedRequest } from "../common/http";
import { config } from "../config";
import { AuthService } from "./auth.service";

/** Every route needs a valid access token unless it's marked @Public(). */
@Injectable()
export class JwtGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly jwt: JwtService, private readonly auth: AuthService) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthedRequest>();
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()]);
    const header = request.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice(7) : undefined;
    if (token) {
      try {
        const payload = await this.jwt.verifyAsync<{ sub: string }>(token, { secret: config.jwtAccessSecret });
        request.user = (await this.auth.authUser(payload.sub)) ?? undefined;
      } catch {
        if (!isPublic) throw new AppError("Your session has expired. Please log in again.", HttpStatus.UNAUTHORIZED, "TOKEN_INVALID");
      }
    }
    if (isPublic) return true;
    if (!request.user) throw new AppError("Please log in to continue.", HttpStatus.UNAUTHORIZED, "UNAUTHENTICATED");
    return true;
  }
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const required = this.reflector.getAllAndOverride<string[]>(PERMISSIONS, [context.getHandler(), context.getClass()]);
    if (!required?.length) return true;
    const user = context.switchToHttp().getRequest<AuthedRequest>().user;
    if (!user || !required.every((permission) => user.permissions.includes(permission))) throw new AppError("You don't have permission to do that.", HttpStatus.FORBIDDEN, "FORBIDDEN");
    return true;
  }
}
