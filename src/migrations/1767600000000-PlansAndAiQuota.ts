import { MigrationInterface, QueryRunner } from "typeorm";

const BASE = { sales: true, checkout: true, create_products: true };
const ESSENCIAL = { ...BASE, employees: true, nota_fiscal: true, curriculos: false, customization: false, product_images: false, whatsapp_atendimento: false };
const PROFISSIONAL = { ...ESSENCIAL, curriculos: true, customization: true, product_images: true, whatsapp_atendimento: true };
const COMPLETO = { ...PROFISSIONAL, priority_support: true, custom_features: true };

export class PlansAndAiQuota1767600000000 implements MigrationInterface {
  name = "PlansAndAiQuota1767600000000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE plans ADD COLUMN IF NOT EXISTS ai_conversations_month INT NOT NULL DEFAULT 0`);
    await queryRunner.query(`ALTER TABLE company_subscriptions ADD COLUMN IF NOT EXISTS billing_period VARCHAR(20) NOT NULL DEFAULT 'monthly'`);
    await queryRunner.query(`ALTER TABLE company_subscriptions ADD COLUMN IF NOT EXISTS renewal_payment_id VARCHAR(60)`);
    await queryRunner.query(`ALTER TABLE company_subscriptions ADD COLUMN IF NOT EXISTS renewal_period_end TIMESTAMP`);
    await queryRunner.query(`ALTER TABLE whatsapp_conversations ADD COLUMN IF NOT EXISTS ai_window_started_at TIMESTAMPTZ`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS ai_usage (
        company_id INT NOT NULL REFERENCES companies(id),
        month DATE NOT NULL,
        conversations INT NOT NULL DEFAULT 0,
        extra_conversations INT NOT NULL DEFAULT 0,
        quota_alerted_at TIMESTAMPTZ,
        PRIMARY KEY (company_id, month)
      )
    `);

    const plan = (name: string, display: string, price: number, users: number, ai: number, sort: number, features: object, description: string) =>
      queryRunner.query(
        `UPDATE plans SET display_name = $2, price = $3, max_users = $4, ai_conversations_month = $5, sort_order = $6,
                features = $7::jsonb, description = $8, is_active = true, updated_at = NOW()
          WHERE name = $1`,
        [name, display, price, users, ai, sort, JSON.stringify(features), description]
      );

    await plan("free_trial", "Grátis", 0, 1, 0, 0, BASE, "Para começar: caixa, produtos e vendas, grátis para sempre.");
    await plan("inicial", "Essencial", 49.9, 3, 0, 1, ESSENCIAL, "Até 3 usuários, nota fiscal (NFC-e, NF-e e NFS-e) sem limite e relatórios completos.");
    await plan("profissional", "Profissional", 129.9, 10, 150, 2, PROFISSIONAL, "Até 10 usuários, WhatsApp com pedidos e 150 conversas com IA por mês.");
    await queryRunner.query(
      `INSERT INTO plans (name, display_name, price, billing_cycle, max_users, features, is_active, is_internal, never_expires, trial_days, description, sort_order, ai_conversations_month)
       SELECT 'avancado', 'Avançado', 249.9, 'monthly', -1, $1::jsonb, true, false, false, 0,
              'Usuários ilimitados, 400 conversas com IA por mês e suporte prioritário.', 3, 400
        WHERE NOT EXISTS (SELECT 1 FROM plans WHERE name = 'avancado')`,
      [JSON.stringify(COMPLETO)]
    );
    await plan("avancado", "Avançado", 249.9, -1, 400, 3, COMPLETO, "Usuários ilimitados, 400 conversas com IA por mês e suporte prioritário.");
    await queryRunner.query(
      `UPDATE plans SET features = features || '{"nota_fiscal": true}'::jsonb, ai_conversations_month = -1,
              sort_order = CASE name WHEN 'empresarial' THEN 4 ELSE 5 END, updated_at = NOW()
        WHERE name IN ('empresarial', 'vitalicio')`
    );

    // Grátis agora é permanente: testes vencidos, atrasos e "somente leitura" passam a usar o plano Grátis.
    await queryRunner.query(
      `UPDATE company_subscriptions s
          SET plan_id = (SELECT id FROM plans WHERE name = 'free_trial'), status = 'active',
              current_period_start = NULL, current_period_end = NULL, updated_at = NOW()
         FROM plans p
        WHERE p.id = s.plan_id AND s.deleted_at IS NULL AND NOT p.never_expires
          AND (
            (s.status = 'trial' AND s.trial_ends_at < NOW())
            OR (s.status IN ('readonly', 'expired', 'past_due', 'cancelled') AND (p.name = 'free_trial' OR s.current_period_end IS NULL OR s.current_period_end < NOW()))
            OR (s.status = 'active' AND p.price > 0 AND s.current_period_end < NOW() - INTERVAL '5 days')
          )`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS ai_usage`);
    await queryRunner.query(`ALTER TABLE whatsapp_conversations DROP COLUMN IF EXISTS ai_window_started_at`);
    await queryRunner.query(`ALTER TABLE company_subscriptions DROP COLUMN IF EXISTS renewal_period_end`);
    await queryRunner.query(`ALTER TABLE company_subscriptions DROP COLUMN IF EXISTS renewal_payment_id`);
    await queryRunner.query(`ALTER TABLE company_subscriptions DROP COLUMN IF EXISTS billing_period`);
    await queryRunner.query(`ALTER TABLE plans DROP COLUMN IF EXISTS ai_conversations_month`);
  }
}
