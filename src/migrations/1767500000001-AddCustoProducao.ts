import { MigrationInterface, QueryRunner } from "typeorm";

export class AddCustoProducao1767500000001 implements MigrationInterface {
  name = "AddCustoProducao1767500000001";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE produto ADD COLUMN IF NOT EXISTS custo_producao NUMERIC(12,2)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE produto DROP COLUMN IF EXISTS custo_producao`);
  }
}
