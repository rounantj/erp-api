import { Module } from "@nestjs/common";
import { RepasseController } from "./repasse.controller";
import { RepasseService } from "./repasse.service";

@Module({
  controllers: [RepasseController],
  providers: [RepasseService],
})
export class ProducaoPropriaModule {}
