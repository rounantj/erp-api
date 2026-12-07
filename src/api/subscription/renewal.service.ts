import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from "@nestjs/common";
import { In, IsNull, LessThan, Not } from "typeorm";
import { UnitOfWorkService } from "@/infra/unit-of-work";
import { PaymentHistory } from "@/domain/entities/payment-history.entity";
import { CompanySubscription } from "@/domain/entities/company-subscription.entity";
import { AsaasService } from "./asaas.service";
import { BILLING_PERIODS, SubscriptionService, chargeFor } from "./subscription.service";

// Só um processo cobra: em produção (ou com BILLING_JOBS_ENABLED=true), nunca no ambiente local apontando para o mesmo banco.
const ENABLED = process.env.BILLING_JOBS_ENABLED ? process.env.BILLING_JOBS_ENABLED === "true" : process.env.NODE_ENV === "production";
const RUN_HOUR_SAO_PAULO = 7;
const SAO_PAULO_UTC_OFFSET_H = 3;
const DAY_MS = 86_400_000;
/** A cobrança da renovação é gerada esses dias antes do vencimento. */
const CHARGE_DAYS_BEFORE = 5;
/** Depois do vencimento, a empresa fica esses dias como "em atraso" antes de voltar para o Grátis. */
const GRACE_DAYS = 5;

/**
 * Rotina diária das assinaturas: gera a cobrança de renovação, marca atraso e devolve ao Grátis
 * quem terminou o teste, cancelou ou não pagou.
 */
@Injectable()
export class RenewalService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger("Renewal");
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly uow: UnitOfWorkService,
    private readonly asaas: AsaasService,
    private readonly subscriptions: SubscriptionService
  ) {}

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
      await this.runAll().catch((err) => this.logger.error(`Falha na rotina de assinaturas: ${err?.message || err}`));
      this.scheduleNext();
    }, next.getTime() - now);
    this.logger.log(`Próxima rotina de assinaturas: ${next.toISOString()}`);
  }

  async runAll() {
    const now = new Date();
    const summary = { trialsEnded: 0, cancelledEnded: 0, charged: 0, pastDue: 0, downgraded: 0 };

    const endedTrials = await this.uow.companySubscriptionRepository.find({
      where: { status: "trial", trialEndsAt: LessThan(now), deletedAt: IsNull() },
    });
    for (const s of endedTrials) {
      await this.subscriptions.downgradeToFree(s.id, "fim do teste grátis");
      summary.trialsEnded++;
    }

    const cancelled = await this.uow.companySubscriptionRepository.find({
      where: { status: "cancelled", deletedAt: IsNull() },
      relations: ["plan"],
    });
    for (const s of cancelled) {
      if (s.plan.neverExpires || (s.currentPeriodEnd && new Date(s.currentPeriodEnd) > now)) continue;
      await this.subscriptions.downgradeToFree(s.id, "assinatura cancelada");
      summary.cancelledEnded++;
    }

    const paid = await this.uow.companySubscriptionRepository.find({
      where: { status: In(["active", "past_due"]), deletedAt: IsNull(), plan: { neverExpires: false, billingCycle: Not("custom") } },
      relations: ["plan"],
    });
    for (const s of paid) {
      if (!(Number(s.plan.price) > 0)) continue;
      try {
        await this.renew(s, now, summary);
      } catch (err: any) {
        this.logger.error(`Empresa ${s.companyId}: ${err?.message || err}`);
      }
    }

    this.logger.log(
      `Assinaturas: ${summary.trialsEnded} teste(s) encerrado(s), ${summary.cancelledEnded} cancelada(s) encerrada(s), ` +
        `${summary.charged} cobrança(s) de renovação, ${summary.pastDue} em atraso, ${summary.downgraded} de volta ao Grátis`
    );
    return summary;
  }

  private async renew(s: CompanySubscription, now: Date, summary: Record<string, number>) {
    if (!s.currentPeriodEnd) {
      // Plano pago ativado sem período (ajuste manual antigo): começa a contar agora.
      const end = new Date(now);
      end.setMonth(end.getMonth() + (BILLING_PERIODS[s.billingPeriod]?.months || 1));
      await this.subscriptions.updateSubscriptionPeriod(s.id, now, end);
      return;
    }
    const end = new Date(s.currentPeriodEnd);
    const daysLeft = (end.getTime() - now.getTime()) / DAY_MS;

    if (daysLeft < -GRACE_DAYS) {
      await this.subscriptions.downgradeToFree(s.id, `mensalidade vencida em ${end.toISOString().slice(0, 10)} e não paga`);
      summary.downgraded++;
      return;
    }
    if (daysLeft < 0 && s.status === "active") {
      await this.subscriptions.updateSubscriptionStatus(s.id, "past_due");
      summary.pastDue++;
    }

    // Assinatura recorrente criada no Asaas (pelo admin) já gera as próprias cobranças.
    if (s.asaasSubscriptionId || daysLeft > CHARGE_DAYS_BEFORE) return;
    if (s.renewalPeriodEnd && new Date(s.renewalPeriodEnd).getTime() === end.getTime()) return;

    const { amount, period } = chargeFor(s.plan, s.billingPeriod);
    const customer = await this.subscriptions.getOrCreateAsaasCustomer(s.companyId, s.asaasCustomerId);
    const description = `Renovação do plano ${s.plan.displayName} (${BILLING_PERIODS[period].label})`;
    const due = end > now ? end.toISOString().slice(0, 10) : this.subscriptions.dueInDays(1);
    const payment = await this.asaas.createPayment({
      customer,
      billingType: "UNDEFINED",
      value: amount,
      dueDate: due,
      description,
      externalReference: `upgrade_company_${s.companyId}_plan_${s.planId}_period_${period}`,
    });

    const history = new PaymentHistory();
    history.companySubscriptionId = s.id;
    history.asaasPaymentId = payment.id;
    history.amount = amount;
    history.status = "pending";
    history.billingType = "UNDEFINED";
    history.invoiceUrl = payment.invoiceUrl;
    history.dueDate = new Date(payment.dueDate);
    history.description = description;
    history.createdAt = new Date();
    await this.uow.paymentHistoryRepository.save(history);
    await this.uow.companySubscriptionRepository.update(
      { id: s.id },
      { asaasCustomerId: customer, renewalPaymentId: payment.id, renewalPeriodEnd: end, updatedAt: new Date() }
    );
    summary.charged++;
    this.logger.log(`Empresa ${s.companyId}: renovação R$ ${amount} vence ${due} (${payment.invoiceUrl})`);
  }
}
