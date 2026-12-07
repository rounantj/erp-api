import { MigrationInterface, QueryRunner } from "typeorm";

export class CreateProducaoRepasse1767700000000 implements MigrationInterface {
  name = "CreateProducaoRepasse1767700000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS producao_repasse (
        id SERIAL PRIMARY KEY,
        company_id INT NOT NULL REFERENCES companies(id),
        linha VARCHAR(60) NOT NULL,
        valor NUMERIC(12,2) NOT NULL CHECK (valor > 0),
        data_repasse DATE NOT NULL,
        observacao VARCHAR(255),
        created_by INT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        cancelado_em TIMESTAMPTZ,
        cancelado_por INT,
        motivo_cancelamento VARCHAR(255)
      )
    `);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS idx_producao_repasse_company ON producao_repasse (company_id, data_repasse DESC)`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS producao_repasse`);
  }
}
