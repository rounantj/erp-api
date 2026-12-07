import { MigrationInterface, QueryRunner } from "typeorm";

export class AddProducaoPropria1767500000000 implements MigrationInterface {
  name = "AddProducaoPropria1767500000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE produto ADD COLUMN IF NOT EXISTS producao_propria BOOLEAN NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TABLE produto ADD COLUMN IF NOT EXISTS linha_propria VARCHAR(60)`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS idx_produto_producao_propria ON produto ("companyId") WHERE producao_propria AND deleted_at IS NULL`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS idx_produto_producao_propria`);
    await queryRunner.query(`ALTER TABLE produto DROP COLUMN IF EXISTS linha_propria`);
    await queryRunner.query(`ALTER TABLE produto DROP COLUMN IF EXISTS producao_propria`);
  }
}
