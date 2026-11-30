import "./env";
import "reflect-metadata";
import { Logger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { join } from "node:path";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import cookieParser from "cookie-parser";
import helmet from "helmet";
import { AppModule } from "./app.module";
import { config } from "./config";

async function bootstrap() {
  // rawBody is kept for payment webhook signature checks.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  app.setGlobalPrefix("api/v1");
  if (config.trustProxy) app.set("trust proxy", config.trustProxy);
  // One line per request: method, path (no query string, which can hold tokens), status, time. No bodies or personal data.
  const http = new Logger("HTTP");
  app.use((request: { method: string; originalUrl: string; ip?: string }, response: { statusCode: number; on: (event: string, done: () => void) => void }, next: () => void) => {
    const started = process.hrtime.bigint();
    const path = request.originalUrl.split("?")[0];
    response.on("finish", () => {
      if (path.endsWith("/health")) return;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const line = `${request.method} ${path} ${response.statusCode} ${ms.toFixed(0)}ms ${request.ip ?? ""}`;
      if (response.statusCode >= 500) http.error(line); else if (response.statusCode >= 400) http.warn(line); else http.log(line);
    });
    next();
  });
  // Uploaded images are embedded by the website and admin on other origins.
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.useStaticAssets(join(process.cwd(), "uploads", "public"), { prefix: "/uploads/", maxAge: "30d", index: false });
  app.use(cookieParser());
  app.enableCors({ origin: config.webOrigins, credentials: true });
  app.enableShutdownHooks();

  if (config.apiDocs) {
    const docs = new DocumentBuilder().setTitle("Travel Platform API").setVersion("1.0").addBearerAuth().build();
    SwaggerModule.setup("api/docs", app, SwaggerModule.createDocument(app, docs));
  }

  await app.listen(config.port);
  Logger.log(`API on http://localhost:${config.port}/api/v1 · docs at /api/docs`, "Bootstrap");
}

void bootstrap();
