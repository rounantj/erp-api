import {
  Controller,
  Post,
  Get,
  Body,
  Headers,
  HttpCode,
  HttpStatus,
  UnauthorizedException,
} from "@nestjs/common";
import { timingSafeEqual } from "crypto";
import { SubscriptionService, assertPurchasable, chargeFor } from "./subscription.service";
import { AsaasService } from "./asaas.service";
import { SubscriptionStatus } from "@/domain/entities/company-subscription.entity";

const WEBHOOK_TOKEN = process.env.ASAAS_WEBHOOK_TOKEN || "";

const sameToken = (received: string | undefined) => {
  if (!received) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(WEBHOOK_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
};

interface AsaasPayment {
  object?: string;
  id: string;
  dateCreated?: string;
  customer: string;
  checkoutSession?: string | null;
  paymentLink?: string | null;
  subscription?: string;
  value: number;
  netValue?: number;
  originalValue?: number | null;
  interestValue?: number | null;
  description?: string;
  billingType: string;
  confirmedDate?: string | null;
  creditCard?: {
    creditCardNumber?: string;
    creditCardBrand?: string;
    creditCardToken?: string;
  } | null;
  pixTransaction?: {
    qrCode?: string;
    payload?: string;
  } | null;
  status: string;
  dueDate: string;
  originalDueDate?: string;
  paymentDate?: string | null;
  clientPaymentDate?: string | null;
  installmentNumber?: number | null;
  invoiceUrl?: string;
  invoiceNumber?: string;
  externalReference?: string; // company_1, company_2, etc.
  deleted?: boolean;
  anticipated?: boolean;
  anticipable?: boolean;
  creditDate?: string;
  estimatedCreditDate?: string;
  transactionReceiptUrl?: string;
  nossoNumero?: string;
  bankSlipUrl?: string | null;
  lastInvoiceViewedDate?: string | null;
  lastBankSlipViewedDate?: string | null;
  discount?: {
    value: number;
    limitDate?: string | null;
    dueDateLimitDays?: number;
    type?: string;
  };
  fine?: {
    value: number;
    type?: string;
  };
  interest?: {
    value: number;
    type?: string;
  };
  postalService?: boolean;
  escrow?: any;
  refunds?: any;
}

interface AsaasWebhookPayload {
  id?: string;
  event: string;
  dateCreated?: string;
  payment?: AsaasPayment;
  subscription?: {
    id: string;
    customer: string;
    status: string;
    value: number;
    nextDueDate: string;
    externalReference?: string;
  };
}

@Controller("asaas-webhooks")
export class WebhookController {
  constructor(
    private readonly subscriptionService: SubscriptionService,
    private readonly asaasService: AsaasService
  ) {}

  // GET para health check (útil para verificar se a rota está acessível)
  @Get()
  healthCheck() {
    return { status: "ok", message: "Webhook endpoint is active" };
  }

  @Post()
  @HttpCode(HttpStatus.OK)
  async handleWebhook(@Body() payload: AsaasWebhookPayload, @Headers("asaas-access-token") token?: string) {
    if (WEBHOOK_TOKEN && !sameToken(token)) {
      console.warn(`[Webhook] Token inválido; evento ${payload?.event} ignorado`);
      throw new UnauthorizedException();
    }
    if (!WEBHOOK_TOKEN) console.warn("[Webhook] ASAAS_WEBHOOK_TOKEN não configurado: confiando só na consulta ao Asaas");
    console.log(`[Webhook] Evento ${payload.event} payment=${payload.payment?.id || "-"} subscription=${payload.subscription?.id || "-"}`);

    try {
      // O pagamento é sempre relido na API do Asaas: o corpo do webhook não é usado para liberar plano.
      if (payload.payment?.id) {
        const fresh = await this.asaasService.getPayment(payload.payment.id).catch((): null => null);
        if (!fresh) {
          console.warn(`[Webhook] Pagamento ${payload.payment.id} não encontrado no Asaas; evento ignorado`);
          return { received: true, event: payload.event, ignored: true };
        }
        payload.payment = fresh as unknown as AsaasPayment;
      }

      switch (payload.event) {
        // ========== PAYMENT EVENTS ==========
        case "PAYMENT_CONFIRMED":
        case "PAYMENT_RECEIVED":
          await this.handlePaymentConfirmed(payload);
          break;

        case "PAYMENT_OVERDUE":
          await this.handlePaymentOverdue(payload);
          break;

        case "PAYMENT_DELETED":
        case "PAYMENT_REFUNDED":
          await this.handlePaymentCancelled(payload);
          break;

        case "PAYMENT_CREATED":
        case "PAYMENT_UPDATED":
        case "PAYMENT_CHECKOUT_VIEWED":
          await this.handlePaymentUpdated(payload);
          break;

        // ========== SUBSCRIPTION EVENTS ==========
        case "SUBSCRIPTION_CREATED":
        case "SUBSCRIPTION_UPDATED":
          await this.handleSubscriptionUpdated(payload);
          break;

        case "SUBSCRIPTION_DELETED":
        case "SUBSCRIPTION_INACTIVATED":
          await this.handleSubscriptionCancelled(payload);
          break;

        default:
          console.log(`[Webhook] Evento não tratado: ${payload.event}`);
      }

      return { received: true, event: payload.event };
    } catch (error) {
      console.error(`[Webhook] Erro ao processar evento ${payload.event}:`, error);
      // Retornar 200 mesmo em erro para evitar reenvios do Asaas
      return { received: true, event: payload.event, error: true };
    }
  }

  // ========== HELPER: Encontrar subscription ==========

  private async findSubscription(payment: AsaasPayment) {
    let subscription = null;

    // 1. Tentar pelo subscription ID (se for pagamento de assinatura)
    if (payment.subscription) {
      subscription = await this.subscriptionService.getSubscriptionByAsaasId(payment.subscription);
      if (subscription) {
        console.log(`[Webhook] Subscription encontrada por asaasSubscriptionId: ${payment.subscription}`);
        return subscription;
      }
    }

    // 2. Tentar pelo customer ID
    if (payment.customer) {
      subscription = await this.subscriptionService.getSubscriptionByAsaasCustomerId(payment.customer);
      if (subscription) {
        console.log(`[Webhook] Subscription encontrada por asaasCustomerId: ${payment.customer}`);
        return subscription;
      }
    }

    // 3. Tentar pelo externalReference (company_X)
    if (payment.externalReference) {
      const match = payment.externalReference.match(/company_(\d+)/);
      if (match) {
        const companyId = parseInt(match[1], 10);
        subscription = await this.subscriptionService.getSubscriptionByCompanyId(companyId);
        if (subscription) {
          console.log(`[Webhook] Subscription encontrada por externalReference: ${payment.externalReference} -> companyId: ${companyId}`);
          
          // Atualizar o asaasCustomerId se não estiver preenchido
          if (!subscription.asaasCustomerId && payment.customer) {
            await this.subscriptionService.updateAsaasCustomerId(subscription.id, payment.customer);
            console.log(`[Webhook] AsaasCustomerId atualizado: ${payment.customer}`);
          }
          
          return subscription;
        }
      }
    }

    console.warn(`[Webhook] Subscription não encontrada para payment ${payment.id}`);
    console.warn(`[Webhook] customer: ${payment.customer}, subscription: ${payment.subscription}, externalReference: ${payment.externalReference}`);
    return null;
  }

  // ========== PAYMENT HANDLERS ==========

  private async handlePaymentConfirmed(payload: AsaasWebhookPayload) {
    if (!payload.payment) {
      console.warn("[Webhook] Payment não encontrado no payload");
      return;
    }

    const { payment } = payload;
    if (!["CONFIRMED", "RECEIVED", "RECEIVED_IN_CASH"].includes(payment.status)) {
      console.warn(`[Webhook] Pagamento ${payment.id} está ${payment.status} no Asaas; nada liberado`);
      return;
    }
    const subscription = await this.findSubscription(payment);

    if (!subscription) {
      return;
    }

    // CONFIRMED e RECEIVED chegam para o mesmo pagamento de cartão: aplica uma vez só.
    if (await this.subscriptionService.isPaymentApplied(payment.id)) {
      console.log(`[Webhook] Pagamento ${payment.id} já aplicado; ignorando repetição`);
      return;
    }

    const refCompany = payment.externalReference?.match(/company_(\d+)/)?.[1];
    if (refCompany && Number(refCompany) !== subscription.companyId) {
      console.warn(`[Webhook] Pagamento ${payment.id} de outra empresa (${refCompany} ≠ ${subscription.companyId}); ignorado`);
      return;
    }

    // Pacote extra de conversas: formato pack_company_X_conversas_N
    const pack = payment.externalReference?.match(/^pack_company_(\d+)_conversas_(\d+)$/);
    if (pack) {
      await this.subscriptionService.creditConversationPack(subscription.companyId, Number(pack[2]), payment.id, Number(payment.value));
      await this.savePaymentConfirmed(payment, subscription.id);
      return;
    }

    let planChanged = false;
    let periodFromRef: string | null = null;
    // Upgrade de plano: formato upgrade_company_X_plan_Y_period_Z
    const upgradeMatch = payment.externalReference?.match(/^upgrade_company_(\d+)_plan_(\d+)_period_(\w+)$/);
    if (upgradeMatch) {
      const newPlanId = parseInt(upgradeMatch[2], 10);
      periodFromRef = upgradeMatch[3];
      try {
        const plan = await this.subscriptionService.getPlanById(newPlanId);
        assertPurchasable(plan);
        const expected = chargeFor(plan, periodFromRef).amount;
        if (Number(payment.value) + 0.01 < expected) {
          console.warn(`[Webhook] Pagamento ${payment.id} de R$ ${payment.value} não cobre o plano ${plan.name} (R$ ${expected}); plano mantido`);
          await this.savePaymentConfirmed(payment, subscription.id);
          return;
        }
        planChanged = subscription.planId !== newPlanId;
        await this.subscriptionService.changePlanAdmin(subscription.id, newPlanId);
        console.log(`[Webhook] Plano da empresa ${subscription.companyId} alterado para ${plan.name} (${periodFromRef})`);
      } catch (err: any) {
        console.warn(`[Webhook] Upgrade recusado no pagamento ${payment.id}: ${err?.message}`);
        await this.savePaymentConfirmed(payment, subscription.id);
        return;
      }
    }

    // Atualizar status da subscription para ativo
    await this.subscriptionService.updateSubscriptionStatus(subscription.id, "active");

    // Pagou adiantado: o novo período começa no fim do atual, sem perder dias.
    const currentEnd = subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null;
    const periodStart = !planChanged && currentEnd && currentEnd > new Date() ? currentEnd : new Date();
    const periodEnd = new Date(periodStart);
    let periodMonths = 1;

    if (periodFromRef === "yearly") {
      periodMonths = 12;
    } else if (periodFromRef === "quarterly") {
      periodMonths = 3;
    } else if (!periodFromRef) {
      // 2. Se não tiver, calcular baseado no valor pago vs preço do plano
      const plan = await this.subscriptionService.getPlanById(subscription.planId);
      if (plan && plan.price > 0 && payment.value > 0) {
        const planPrice = Number(plan.price);
        const paidValue = payment.value;
        
        // Calcular quantos meses foram pagos (com margem de desconto)
        // Anual: 12 meses com 20% desconto = 9.6x o valor mensal
        // Trimestral: 3 meses com 10% desconto = 2.7x o valor mensal
        if (paidValue >= planPrice * 9) {
          periodMonths = 12; // Pagou por 1 ano
        } else if (paidValue >= planPrice * 2.5) {
          periodMonths = 3; // Pagou por 3 meses
        } else {
          periodMonths = 1; // Pagou por 1 mês
        }
        
        console.log(`[Webhook] Cálculo de período: planPrice=${planPrice}, paidValue=${paidValue}, periodMonths=${periodMonths}`);
      }
    }

    if (periodMonths >= 12) {
      periodEnd.setFullYear(periodEnd.getFullYear() + 1);
    } else if (periodMonths >= 3) {
      periodEnd.setMonth(periodEnd.getMonth() + 3);
    } else {
      periodEnd.setMonth(periodEnd.getMonth() + 1);
    }

    console.log(`[Webhook] Período atualizado: ${periodMonths} meses, vencimento: ${periodEnd.toISOString()}`);
    await this.subscriptionService.updateSubscriptionPeriod(subscription.id, periodStart, periodEnd, periodFromRef || undefined);
    await this.savePaymentConfirmed(payment, subscription.id);
    console.log(`[Webhook] ✅ Pagamento confirmado: ${payment.id} - Company: ${subscription.companyId} - Status atualizado para ACTIVE`);
  }

  private async savePaymentConfirmed(payment: AsaasPayment, subscriptionId: number) {
    await this.subscriptionService.savePaymentFromWebhook(
      payment.id,
      subscriptionId,
      {
        amount: payment.value,
        status: "confirmed",
        paymentMethod: this.mapBillingType(payment.billingType),
        billingType: payment.billingType,
        invoiceUrl: payment.invoiceUrl || payment.bankSlipUrl || undefined,
        paidAt: payment.clientPaymentDate 
          ? new Date(payment.clientPaymentDate) 
          : payment.confirmedDate 
            ? new Date(payment.confirmedDate) 
            : new Date(),
        dueDate: payment.dueDate ? new Date(payment.dueDate) : undefined,
        description: payment.description,
      }
    );
  }

  private async handlePaymentOverdue(payload: AsaasWebhookPayload) {
    if (!payload.payment) return;

    const { payment } = payload;
    const subscription = await this.findSubscription(payment);

    if (!subscription) {
      return;
    }

    // Upgrade ou pacote não pagos só expiram; atraso é só da mensalidade do plano atual,
    // e quem ainda está dentro do período pago não perde acesso.
    const optional = /^(upgrade|pack)_/.test(payment.externalReference || "");
    const paidUntil = subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null;
    if (!optional && !(paidUntil && paidUntil > new Date()) && !subscription.plan?.neverExpires) {
      await this.subscriptionService.updateSubscriptionStatus(subscription.id, "past_due");
    }

    // Atualizar status do pagamento
    await this.subscriptionService.savePaymentFromWebhook(
      payment.id,
      subscription.id,
      {
        amount: payment.value,
        status: "overdue",
        billingType: payment.billingType,
        dueDate: payment.dueDate ? new Date(payment.dueDate) : undefined,
        description: payment.description,
      }
    );

    console.log(`[Webhook] ⚠️ Pagamento em atraso: ${payment.id} - Company: ${subscription.companyId}`);
  }

  private async handlePaymentCancelled(payload: AsaasWebhookPayload) {
    if (!payload.payment) return;

    const { payment } = payload;
    const subscription = await this.findSubscription(payment);

    if (!subscription) return;

    await this.subscriptionService.savePaymentFromWebhook(
      payment.id,
      subscription.id,
      {
        status: payload.event === "PAYMENT_REFUNDED" ? "refunded" : "cancelled",
        description: payment.description,
      }
    );

    console.log(`[Webhook] ❌ Pagamento cancelado/estornado: ${payment.id}`);
  }

  private async handlePaymentUpdated(payload: AsaasWebhookPayload) {
    if (!payload.payment) return;

    const { payment } = payload;
    const subscription = await this.findSubscription(payment);

    if (!subscription) return;

    // Confirmado/recebido só é gravado por handlePaymentConfirmed, que é quem libera o plano.
    const status = this.mapPaymentStatus(payment.status);
    const applied = await this.subscriptionService.isPaymentApplied(payment.id);
    await this.subscriptionService.savePaymentFromWebhook(
      payment.id,
      subscription.id,
      {
        amount: payment.value,
        ...(applied || ["confirmed", "received"].includes(status) ? {} : { status }),
        billingType: payment.billingType,
        paymentMethod: this.mapBillingType(payment.billingType),
        invoiceUrl: payment.invoiceUrl || payment.bankSlipUrl || undefined,
        pixQrCode: payment.pixTransaction?.qrCode,
        pixCopyPaste: payment.pixTransaction?.payload,
        dueDate: payment.dueDate ? new Date(payment.dueDate) : undefined,
        description: payment.description,
      }
    );

    console.log(`[Webhook] 📝 Pagamento atualizado: ${payment.id} - Status: ${payment.status}`);
  }

  // ========== SUBSCRIPTION HANDLERS ==========

  private async handleSubscriptionUpdated(payload: AsaasWebhookPayload) {
    if (!payload.subscription) return;

    const { subscription: asaasSubscription } = payload;

    let subscription = await this.subscriptionService.getSubscriptionByAsaasId(asaasSubscription.id);

    // Tentar pelo externalReference se não encontrar
    if (!subscription && asaasSubscription.externalReference) {
      const match = asaasSubscription.externalReference.match(/company_(\d+)/);
      if (match) {
        const companyId = parseInt(match[1], 10);
        subscription = await this.subscriptionService.getSubscriptionByCompanyId(companyId);
      }
    }

    if (!subscription) {
      console.warn(`[Webhook] Subscription não encontrada: ${asaasSubscription.id}`);
      return;
    }

    // Só o pagamento confirmado ativa; aqui tratamos apenas o encerramento da assinatura no Asaas.
    const fresh = await this.asaasService.getSubscription(asaasSubscription.id).catch((): null => null);
    if (!fresh) return;
    if (fresh.status === "INACTIVE" || fresh.status === "EXPIRED") {
      const status: SubscriptionStatus = "cancelled";
      await this.subscriptionService.updateSubscriptionStatus(subscription.id, status);
    }

    console.log(`[Webhook] 📋 Subscription ${asaasSubscription.id} no Asaas: ${fresh.status}`);
  }

  private async handleSubscriptionCancelled(payload: AsaasWebhookPayload) {
    if (!payload.subscription) return;

    const { subscription: asaasSubscription } = payload;

    // Só encerra se for a assinatura vigente da empresa (uma assinatura antiga apagada no Asaas não derruba o plano atual).
    const subscription = await this.subscriptionService.getSubscriptionByAsaasId(asaasSubscription.id);
    if (!subscription || subscription.plan?.neverExpires) return;

    const paidUntil = subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null;
    if (paidUntil && paidUntil > new Date()) {
      console.log(`[Webhook] Assinatura ${asaasSubscription.id} encerrada no Asaas; acesso segue até ${paidUntil.toISOString()}`);
      return;
    }
    await this.subscriptionService.updateSubscriptionStatus(subscription.id, "cancelled");

    console.log(`[Webhook] 🚫 Subscription cancelada: ${asaasSubscription.id}`);
  }

  // ========== HELPERS ==========

  private mapBillingType(billingType: string): "pix" | "boleto" | "credit_card" | "undefined" {
    switch (billingType) {
      case "PIX":
        return "pix";
      case "BOLETO":
        return "boleto";
      case "CREDIT_CARD":
        return "credit_card";
      default:
        return "undefined";
    }
  }

  private mapPaymentStatus(status: string): "pending" | "confirmed" | "received" | "overdue" | "refunded" | "cancelled" {
    switch (status) {
      case "PENDING":
        return "pending";
      case "CONFIRMED":
        return "confirmed";
      case "RECEIVED":
      case "RECEIVED_IN_CASH":
        return "received";
      case "OVERDUE":
        return "overdue";
      case "REFUNDED":
      case "REFUND_REQUESTED":
        return "refunded";
      default:
        return "pending";
    }
  }
}
