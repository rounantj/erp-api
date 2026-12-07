import { Injectable } from "@nestjs/common";
import { DataSource } from "typeorm";
import type { Pool } from "pg";
import { FeatureService } from "./feature.service";

export const TRIAL_AI_CONVERSATIONS = 30;
export const CONVERSATION_PACK = { size: 100, price: 49.9 };

const MONTH = `date_trunc('month', NOW() AT TIME ZONE 'America/Sao_Paulo')::date`;

export interface AiUsage {
  month: string;
  used: number;
  included: number;
  extra: number;
  /** -1 = ilimitado */
  limit: number;
  remaining: number;
  exhausted: boolean;
}

/**
 * Cota mensal de conversas com IA no WhatsApp. Uma conversa é cada contato de um cliente
 * dentro de 24 horas (o mesmo critério da Meta); o mês segue o fuso de São Paulo.
 */
@Injectable()
export class AiQuotaService {
  constructor(private readonly dataSource: DataSource, private readonly features: FeatureService) {}

  private get pool(): Pool {
    return (this.dataSource.driver as any).master as Pool;
  }

  /** Conversas incluídas no plano que vale agora (-1 = ilimitado). */
  async includedFor(companyId: number): Promise<number> {
    const effective = await this.features.effectivePlan(companyId);
    if (!effective?.plan.features?.whatsapp_atendimento) return 0;
    const included = Number(effective.plan.aiConversationsMonth || 0);
    if (effective.trial && included >= 0) return Math.min(included, TRIAL_AI_CONVERSATIONS);
    return included;
  }

  async usage(companyId: number): Promise<AiUsage> {
    const included = await this.includedFor(companyId);
    const { rows } = await this.pool.query(
      `SELECT to_char(${MONTH}, 'YYYY-MM') AS month,
              COALESCE(u.conversations, 0) AS used, COALESCE(u.extra_conversations, 0) AS extra
         FROM (SELECT 1) one
         LEFT JOIN ai_usage u ON u.company_id = $1 AND u.month = ${MONTH}`,
      [companyId]
    );
    const used = Number(rows[0].used);
    const extra = Number(rows[0].extra);
    const limit = included < 0 ? -1 : included + extra;
    const remaining = limit < 0 ? -1 : Math.max(0, limit - used);
    return { month: rows[0].month, used, included, extra, limit, remaining, exhausted: limit >= 0 && remaining === 0 };
  }

  /**
   * Abre uma nova conversa cobrada se ainda houver cota. `firstBlock` indica a primeira
   * recusa do mês, para avisar a loja uma vez só.
   */
  async tryStartConversation(companyId: number): Promise<{ allowed: boolean; firstBlock: boolean }> {
    const included = await this.includedFor(companyId);
    await this.pool.query(`INSERT INTO ai_usage (company_id, month) VALUES ($1, ${MONTH}) ON CONFLICT DO NOTHING`, [companyId]);
    const { rowCount } = await this.pool.query(
      `UPDATE ai_usage SET conversations = conversations + 1
        WHERE company_id = $1 AND month = ${MONTH} AND ($2::int < 0 OR conversations < $2::int + extra_conversations)`,
      [companyId, included]
    );
    if (rowCount) return { allowed: true, firstBlock: false };
    const alerted = await this.pool.query(
      `UPDATE ai_usage SET quota_alerted_at = NOW()
        WHERE company_id = $1 AND month = ${MONTH} AND quota_alerted_at IS NULL`,
      [companyId]
    );
    return { allowed: false, firstBlock: !!alerted.rowCount };
  }

  async credit(companyId: number, conversations: number): Promise<void> {
    await this.pool.query(
      `INSERT INTO ai_usage (company_id, month, extra_conversations) VALUES ($1, ${MONTH}, $2)
       ON CONFLICT (company_id, month)
       DO UPDATE SET extra_conversations = ai_usage.extra_conversations + EXCLUDED.extra_conversations, quota_alerted_at = NULL`,
      [companyId, conversations]
    );
  }
}
