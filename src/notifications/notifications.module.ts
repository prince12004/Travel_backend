import { Module } from "@nestjs/common";
import { DocumentsModule } from "../documents/documents.controller";
import { NotificationsController, NotificationsService } from "./notifications.service";
import { WebhooksController } from "./webhooks.controller";

@Module({ imports: [DocumentsModule], controllers: [NotificationsController, WebhooksController], providers: [NotificationsService], exports: [NotificationsService] })
export class NotificationsModule {}
