import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { DataSource } from "typeorm";
import type { Pool } from "pg";

export interface NovoRepasse {
  linha: string;
  valor: number;
  data: string;
  observacao?: string;
}

const num = (field: string) =>
  `CASE WHEN (item->>'${field}') ~ '^[0-9]+([.][0-9]+)?$' THEN (item->>'${field}')::numeric END`;

/**
 * Custo de produção acumulado por linha, considerando todas as vendas da empresa.
 * Mesmas regras do faturamento: a linha vem do cadastro atual do produto e o custo é o gravado
 * na venda (ou o do cadastro, nas vendas anteriores ao custo existir).
 */
const CUSTO_POR_LINHA = `
  SELECT linha, SUM(custo) AS custo, SUM(custo) FILTER (WHERE antes) AS custo_antes
    FROM (
  SELECT COALESCE(NULLIF(p.linha_propria, ''), 'Produção própria') AS linha,
         COALESCE(${num("qtd")}, ${num("quantidade")}, 1)
           * COALESCE(${num("custoProducao")}, p.custo_producao, 0) AS custo,
         ($2::date IS NOT NULL AND (v.created_at AT TIME ZONE 'UTC' AT TIME ZONE 'America/Sao_Paulo')::date < $2::date) AS antes
    FROM venda v
   CROSS JOIN LATERAL jsonb_array_elements(
     CASE WHEN jsonb_typeof(v.produtos::jsonb) = 'array' THEN v.produtos::jsonb ELSE '[]'::jsonb END
   ) AS item
    JOIN produto p ON p.id = (item->>'id')::int AND p."companyId" = v."companyId" AND p.producao_propria
   WHERE v."companyId" = $1 AND v.deleted_at IS NULL AND (item->>'id') ~ '^[0-9]+$'
    ) itens
   GROUP BY linha`;

/** Repasses à produção: o lojista registra o que pagou a quem produz e vê quanto ainda falta. */
@Injectable()
export class RepasseService {
  constructor(private readonly dataSource: DataSource) {}

  private get pool(): Pool {
    return (this.dataSource.driver as any).master as Pool;
  }

  async resumo(companyId: number, from?: string, to?: string) {
    const [custos, repassados, lista] = await Promise.all([
      this.pool.query(CUSTO_POR_LINHA, [companyId, from || null]),
      this.pool.query(
        `SELECT linha, SUM(valor) AS valor FROM producao_repasse
          WHERE company_id = $1 AND cancelado_em IS NULL GROUP BY linha`,
        [companyId]
      ),
      this.pool.query(
        `SELECT r.id, r.linha, r.valor::float AS valor, to_char(r.data_repasse, 'YYYY-MM-DD') AS data,
                r.observacao, r.created_at, COALESCE(NULLIF(cu.name, ''), cu.username, cu.email) AS criado_por,
                r.cancelado_em, COALESCE(NULLIF(xu.name, ''), xu.username, xu.email) AS cancelado_por, r.motivo_cancelamento
           FROM producao_repasse r
           LEFT JOIN users cu ON cu.id = r.created_by
           LEFT JOIN users xu ON xu.id = r.cancelado_por
          WHERE r.company_id = $1
            AND ($2::date IS NULL OR r.data_repasse >= $2::date)
            AND ($3::date IS NULL OR r.data_repasse <= $3::date)
          ORDER BY r.data_repasse DESC, r.id DESC
          LIMIT 200`,
        [companyId, from || null, to || null]
      ),
    ]);

    const linhas = new Map<string, { linha: string; custoTotal: number; custoAntes: number; repassado: number }>();
    const get = (linha: string) => {
      if (!linhas.has(linha)) linhas.set(linha, { linha, custoTotal: 0, custoAntes: 0, repassado: 0 });
      return linhas.get(linha)!;
    };
    custos.rows.forEach((r) => {
      get(r.linha).custoTotal = Number(r.custo) || 0;
      get(r.linha).custoAntes = Number(r.custo_antes) || 0;
    });
    repassados.rows.forEach((r) => (get(r.linha).repassado = Number(r.valor) || 0));

    const saldos = [...linhas.values()]
      .map((l) => ({
        linha: l.linha,
        custoTotal: round2(l.custoTotal),
        repassado: round2(l.repassado),
        falta: round2(l.custoTotal - l.repassado),
        // Os repasses quitam primeiro as vendas mais antigas.
        abertoAntes: round2(Math.max(0, l.custoAntes - l.repassado)),
      }))
      .sort((a, b) => b.falta - a.falta || a.linha.localeCompare(b.linha));

    return { saldos, repasses: lista.rows };
  }

  async registrar(companyId: number, userId: number, body: NovoRepasse) {
    const linha = String(body?.linha || "").trim().slice(0, 60);
    const valor = round2(Number(body?.valor));
    const data = String(body?.data || "");
    if (!linha) throw new BadRequestException("Informe a linha de produção");
    if (!(valor > 0)) throw new BadRequestException("Informe um valor maior que zero");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new BadRequestException("Data do repasse inválida");

    const { rows } = await this.pool.query(
      `INSERT INTO producao_repasse (company_id, linha, valor, data_repasse, observacao, created_by)
       VALUES ($1, $2, $3, $4::date, $5, $6) RETURNING id`,
      [companyId, linha, valor, data, String(body?.observacao || "").trim().slice(0, 255) || null, userId]
    );
    return { id: rows[0].id };
  }

  /** Quita de uma vez o saldo em aberto das linhas escolhidas (todas, se nenhuma for informada). */
  async repassarTudo(companyId: number, userId: number, body: { linhas?: string[]; data: string; observacao?: string }) {
    const data = String(body?.data || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new BadRequestException("Data do repasse inválida");
    const filtro = Array.isArray(body?.linhas) && body.linhas.length ? new Set(body.linhas.map(String)) : null;
    const observacao = String(body?.observacao || "").trim().slice(0, 255) || null;

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext('producao_repasse'), $1)", [companyId]);
      const [custos, repassados] = await Promise.all([
        client.query(CUSTO_POR_LINHA, [companyId, null]),
        client.query(
          `SELECT linha, SUM(valor) AS valor FROM producao_repasse
            WHERE company_id = $1 AND cancelado_em IS NULL GROUP BY linha`,
          [companyId]
        ),
      ]);
      const pago = new Map(repassados.rows.map((r) => [r.linha, Number(r.valor) || 0]));
      const lancar = custos.rows
        .map((r) => ({ linha: r.linha as string, valor: round2(Number(r.custo) - (pago.get(r.linha) || 0)) }))
        .filter((l) => l.valor > 0 && (!filtro || filtro.has(l.linha)));
      if (!lancar.length) throw new BadRequestException("Não há valor em aberto para repassar");

      for (const l of lancar) {
        await client.query(
          `INSERT INTO producao_repasse (company_id, linha, valor, data_repasse, observacao, created_by)
           VALUES ($1, $2, $3, $4::date, $5, $6)`,
          [companyId, l.linha.slice(0, 60), l.valor, data, observacao, userId]
        );
      }
      await client.query("COMMIT");
      return { repasses: lancar, total: round2(lancar.reduce((s, l) => s + l.valor, 0)) };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async cancelar(companyId: number, userId: number, id: number, motivo?: string) {
    const { rowCount } = await this.pool.query(
      `UPDATE producao_repasse
          SET cancelado_em = NOW(), cancelado_por = $3, motivo_cancelamento = $4
        WHERE id = $1 AND company_id = $2 AND cancelado_em IS NULL`,
      [id, companyId, userId, String(motivo || "").trim().slice(0, 255) || null]
    );
    if (!rowCount) throw new NotFoundException("Repasse não encontrado ou já cancelado");
    return { ok: true };
  }
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
