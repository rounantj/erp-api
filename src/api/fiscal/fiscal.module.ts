import { Module } from "@nestjs/common";
import { SubscriptionModule } from "../subscription/subscription.module";
import { FiscalDb } from "./fiscal-db";
import { FiscalEmissionService } from "./fiscal-emission.service";
import { FiscalSettingsService } from "./fiscal-settings.service";
import { FiscalWorkerService } from "./fiscal-worker.service";
import { FiscalController } from "./fiscal.controller";
import { NcmAutofillService } from "./ncm-autofill.service";

@Module({
  imports: [SubscriptionModule],
  controllers: [FiscalController],
  providers: [FiscalDb, FiscalSettingsService, FiscalEmissionService, FiscalWorkerService, NcmAutofillService],
})
export class FiscalModule {}
