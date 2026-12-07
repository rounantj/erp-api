import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import axios from "axios";
import { openai } from "../whatsapp/openai.client";
import { whatsappConfig } from "../whatsapp/whatsapp.config";
import { FiscalDb } from "./fiscal-db";
import { FiscalSettingsRow, FiscalSettingsService } from "./fiscal-settings.service";

const ENABLED = process.env.FISCAL_JOBS_ENABLED !== "false";
const RUN_HOUR_SAO_PAULO = 6;
// Brasil sem horário de verão desde 2019: São Paulo é UTC-3 o ano todo.
const SAO_PAULO_UTC_OFFSET_H = 3;
const AI_BATCH_SIZE = 60;
const MAX_PRODUCTS_PER_COMPANY = 1500;
const PENDING_NCM_FILTER = `deleted_at IS NULL
  AND COALESCE(categoria, '') !~* 'servi'
  AND length(regexp_replace(COALESCE(ncm, ''), '\\D', '', 'g')) <> 8`;

interface PendingProduct {
  id: number;
  descricao: string;
  categoria: string | null;
  ean: string | null;
}

export interface NcmAutofillResult {
  companyId: number;
  pendentes: number;
  atualizados: number;
}

@Injectable()
export class NcmAutofillService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("NcmAutofill");
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly db: FiscalDb, private readonly settings: FiscalSettingsService) {}

  onApplicationBootstrap() {
    if (!ENABLED) return;
    this.scheduleNext();
  }

  onModuleDestroy() {
    if (this.timer) clearTimeout(this.timer);
  }

  private scheduleNext() {
    const now = Date.now();
    const next = new Date(now);
    next.setUTCHours(RUN_HOUR_SAO_PAULO + SAO_PAULO_UTC_OFFSET_H, 0, 0, 0);
    if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
    this.timer = setTimeout(async () => {
      await this.runAll().catch((err) => this.logger.error(`Falha na rotina de NCM: ${err?.message || err}`));
      this.scheduleNext();
    }, next.getTime() - now);
    this.logger.log(`Próxima busca de NCM: ${next.toISOString()}`);
  }

  async runAll(): Promise<NcmAutofillResult[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const companies = await this.eligibleCompanies();
      if (!companies.length) {
        this.logger.log("Nenhuma empresa apta a emitir nota; nada a verificar");
        return [];
      }
      const { rows: pendingByCompany } = await this.db.query<{ companyId: number; total: string }>(
        `SELECT "companyId", count(*) AS total FROM produto
          WHERE "companyId" = ANY($1::int[]) AND ${PENDING_NCM_FILTER}
          GROUP BY "companyId" ORDER BY "companyId"`,
        [companies]
      );
      if (!pendingByCompany.length) {
        this.logger.log(`Nenhum produto sem NCM nas ${companies.length} empresa(s) apta(s); IA não acionada`);
        return [];
      }
      this.logger.log(`Produtos sem NCM: ${pendingByCompany.map((r) => `empresa ${r.companyId}: ${r.total}`).join(", ")}`);
      const officialCodes = await this.officialNcmCodes();
      const results: NcmAutofillResult[] = [];
      for (const { companyId } of pendingByCompany) {
        try {
          const result = await this.fillCompany(companyId, officialCodes);
          this.logger.log(`Empresa ${companyId}: ${result.atualizados} de ${result.pendentes} produto(s) sem NCM atualizados`);
          results.push(result);
        } catch (err: any) {
          this.logger.error(`Empresa ${companyId}: falha ao buscar NCM: ${err?.message || err}`);
        }
      }
      return results;
    } finally {
      this.running = false;
    }
  }

  private async eligibleCompanies(): Promise<number[]> {
    const { rows } = await this.db.query<FiscalSettingsRow>(
      `SELECT * FROM fiscal_settings WHERE certificate_pfx IS NOT NULL AND (nfce_enabled OR nfe_enabled) ORDER BY company_id`
    );
    return rows
      .filter((row) => {
        const ready = this.settings.readiness(row);
        return ready.nfce || ready.nfe;
      })
      .map((row) => row.company_id);
  }

  async fillCompany(companyId: number, officialCodes: Set<string> | null): Promise<NcmAutofillResult> {
    const { rows: pending } = await this.db.query<PendingProduct>(
      `SELECT id, descricao, categoria, ean FROM produto
        WHERE "companyId" = $1 AND ${PENDING_NCM_FILTER}
        ORDER BY id
        LIMIT ${MAX_PRODUCTS_PER_COMPANY}`,
      [companyId]
    );
    if (!pending.length) return { companyId, pendentes: 0, atualizados: 0 };

    const found = new Map<number, string>();
    for (let i = 0; i < pending.length; i += AI_BATCH_SIZE) {
      const batch = pending.slice(i, i + AI_BATCH_SIZE);
      const suggestions = await this.suggestNcm(batch);
      for (const product of batch) {
        const ncm = suggestions.get(product.id);
        if (ncm && (!officialCodes || officialCodes.has(ncm))) found.set(product.id, ncm);
      }
    }
    if (!found.size) return { companyId, pendentes: pending.length, atualizados: 0 };

    // Não sobrescreve um NCM que alguém tenha corrigido à mão enquanto a IA respondia.
    const { rowCount } = await this.db.query(
      `UPDATE produto p SET ncm = v.ncm, updated_at = now()
         FROM unnest($2::int[], $3::text[]) AS v(id, ncm)
        WHERE p.id = v.id AND p."companyId" = $1 AND p.deleted_at IS NULL
          AND length(regexp_replace(COALESCE(p.ncm, ''), '\\D', '', 'g')) <> 8`,
      [companyId, [...found.keys()], [...found.values()]]
    );
    return { companyId, pendentes: pending.length, atualizados: rowCount ?? 0 };
  }

  private async suggestNcm(products: PendingProduct[]): Promise<Map<number, string>> {
    const completion = await openai().chat.completions.create({
      model: whatsappConfig.openaiModel,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "system",
          content: `Você é um especialista em classificação fiscal brasileira (NCM / Nomenclatura Comum do Mercosul, tabela TEC vigente).
Para cada produto de uma loja de varejo (papelaria, presentes, utilidades), informe o código NCM de 8 dígitos mais adequado.
Use a descrição, a categoria e o código de barras (quando houver) como pistas. Escolha sempre um código folha (8 dígitos) existente na tabela vigente.
Se não for possível classificar com segurança razoável, devolva ncm null.
Responda somente JSON no formato {"itens":[{"id":123,"ncm":"48201000"}]}, com os 8 dígitos sem pontos.`,
        },
        {
          role: "user",
          content: JSON.stringify(products.map((p) => ({ id: p.id, descricao: p.descricao, categoria: p.categoria || undefined, ean: p.ean || undefined }))),
        },
      ],
    });
    const result = new Map<number, string>();
    try {
      const parsed = JSON.parse(completion.choices[0]?.message?.content || "{}");
      for (const item of Array.isArray(parsed.itens) ? parsed.itens : []) {
        const ncm = String(item?.ncm ?? "").replace(/\D/g, "");
        if (Number.isInteger(Number(item?.id)) && ncm.length === 8) result.set(Number(item.id), ncm);
      }
    } catch {
      this.logger.warn("Resposta da IA fora do formato esperado; lote ignorado");
    }
    return result;
  }

  private async officialNcmCodes(): Promise<Set<string> | null> {
    try {
      const { data } = await axios.get<{ codigo: string; data_fim?: string }[]>("https://brasilapi.com.br/api/ncm/v1", { timeout: 60_000 });
      const today = new Date().toISOString().slice(0, 10);
      const codes = new Set(
        data
          .filter((n) => !n.data_fim || n.data_fim >= today)
          .map((n) => String(n.codigo).replace(/\D/g, ""))
          .filter((c) => c.length === 8)
      );
      return codes.size > 1000 ? codes : null;
    } catch (err: any) {
      this.logger.warn(`Tabela oficial de NCM indisponível, validando só o formato: ${err?.message || err}`);
      return null;
    }
  }
}
