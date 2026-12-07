import { Injectable, HttpException, HttpStatus, NotFoundException, BadRequestException } from "@nestjs/common";
import { UnitOfWorkService } from "@/infra/unit-of-work";
import { AsaasService } from "./asaas.service";
import { CompanySubscription, SubscriptionStatus } from "@/domain/entities/company-subscription.entity";
import { Plan } from "@/domain/entities/plan.entity";
import { PaymentHistory } from "@/domain/entities/payment-history.entity";
import { IsNull } from "typeorm";
import { FeatureService, FREE_PLAN } from "./feature.service";
import { AiQuotaService, CONVERSATION_PACK } from "./ai-quota.service";

/** Conta nova testa o Profissional; ao fim do teste vai para o Grátis. */
export const TRIAL_PLAN = "profissional";

export interface CreateSubscriptionDto {
  companyId: number;
  planId: number;
  customerEmail: string;
  customerName: string;
  customerCpfCnpj: string;
  customerPhone?: string;
}

export interface ChangeSubscriptionPlanDto {
  newPlanId: number;
}

export const BILLING_PERIODS: Record<string, { months: number; discount: number; label: string }> = {
  monthly: { months: 1, discount: 0, label: "Mensal" },
  quarterly: { months: 3, discount: 0.1, label: "Trimestral" },
  yearly: { months: 12, discount: 0.2, label: "Anual" },
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Valor cobrado por um plano num período, sempre calculado no servidor. */
export function chargeFor(plan: Plan, billingPeriod: string): { amount: number; months: number; period: string } {
  const period = BILLING_PERIODS[billingPeriod] ? billingPeriod : "monthly";
  const { months, discount } = BILLING_PERIODS[period];
  return { amount: round2(Number(plan.price) * months * (1 - discount)), months, period };
}

/** Só planos à venda: ativos, pagos, públicos e com preço fixo. */
export function assertPurchasable(plan: Plan) {
  const price = Number(plan.price);
  if (!plan.isActive || plan.deletedAt) throw new BadRequestException("Este plano não está disponível");
  if (plan.isInternal || plan.neverExpires) throw new BadRequestException("Este plano não pode ser contratado por aqui");
  if (plan.billingCycle === "custom") throw new BadRequestException("Plano sob negociação. Entre em contato: " + (plan.contactPhone || ""));
  if (!Number.isFinite(price) || price <= 0) throw new BadRequestException("Plano gratuito não precisa de pagamento");
}

@Injectable()
export class SubscriptionService {
  constructor(
    private readonly uow: UnitOfWorkService,
    private readonly asaasService: AsaasService,
    private readonly features: FeatureService,
    private readonly aiQuota: AiQuotaService
  ) {}

  // ========== PLANS ==========

  async getAllPlans(): Promise<Plan[]> {
    return this.uow.planRepository.find({
      where: { isActive: true, deletedAt: IsNull() },
      order: { sortOrder: "ASC" },
    });
  }

  async getPlanById(id: number): Promise<Plan> {
    const plan = await this.uow.planRepository.findOne({
      where: { id, deletedAt: IsNull() },
    });

    if (!plan) {
      throw new NotFoundException("Plano não encontrado");
    }

    return plan;
  }

  async getPlanByName(name: string): Promise<Plan> {
    const plan = await this.uow.planRepository.findOne({
      where: { name, deletedAt: IsNull() },
    });

    if (!plan) {
      throw new NotFoundException("Plano não encontrado");
    }

    return plan;
  }

  async updatePlanTrialDays(planId: number, trialDays: number): Promise<Plan> {
    const plan = await this.getPlanById(planId);
    plan.trialDays = trialDays;
    plan.updatedAt = new Date();
    return this.uow.planRepository.save(plan);
  }

  // ========== SUBSCRIPTIONS ==========

  async getSubscriptionByCompanyId(companyId: number): Promise<CompanySubscription | null> {
    return this.uow.companySubscriptionRepository.findOne({
      where: { companyId, deletedAt: IsNull() },
      relations: ["plan", "company"],
    });
  }

  async getSubscriptionById(id: number): Promise<CompanySubscription | null> {
    return this.uow.companySubscriptionRepository.findOne({
      where: { id, deletedAt: IsNull() },
      relations: ["plan", "company"],
    });
  }

  /**
   * Verifica se um customer ID existe no Asaas atual
   * Útil para detectar mudança de ambiente (sandbox -> produção)
   */
  async verifyAsaasCustomer(customerId: string): Promise<boolean> {
    if (!customerId) return false;
    try {
      await this.asaasService.getCustomer(customerId);
      console.log(`[SubscriptionService] Customer ${customerId} verificado com sucesso`);
      return true;
    } catch (e) {
      console.log(`[SubscriptionService] Customer ${customerId} não existe no Asaas atual`);
      return false;
    }
  }

  /**
   * Busca ou cria cliente no Asaas usando dados do CompanySetup
   * Centraliza a lógica para garantir consistência em todos os pagamentos
   * IMPORTANTE: Sempre verifica se o customer salvo ainda existe (pode ter mudado de ambiente)
   */
  async getOrCreateAsaasCustomer(companyId: number, existingCustomerId?: string): Promise<string> {
    // Se já tem um customer ID, verificar se ainda existe no Asaas atual
    if (existingCustomerId) {
      const exists = await this.verifyAsaasCustomer(existingCustomerId);
      if (exists) {
        return existingCustomerId;
      }
      console.log(`[SubscriptionService] Customer ${existingCustomerId} não existe, criando novo...`);
    }

    // Buscar CompanySetup
    const companySetup = await this.uow.companySetupRepository.findOne({
      where: { companyId },
    });

    console.log("[SubscriptionService] CompanySetup encontrado:", {
      companyId,
      companyName: companySetup?.companyName,
      companyEmail: companySetup?.companyEmail,
      companyCNPJ: companySetup?.companyCNPJ,
      companyPhone: companySetup?.companyPhone,
    });

    if (!companySetup?.companyCNPJ) {
      throw new BadRequestException(
        "Empresa não possui CPF/CNPJ cadastrado. Por favor, atualize o cadastro nas Configurações."
      );
    }

    // Buscar Company e email do usuário admin como fallbacks
    const company = await this.uow.companyRepository.findOne({
      where: { id: companyId },
      relations: ["users"],
    });
    
    // Ordem de prioridade: companySetup.companyEmail > company.email > adminUser.email
    let customerEmail = companySetup.companyEmail;
    
    if (!customerEmail && company?.email) {
      customerEmail = company.email;
      console.log(`[SubscriptionService] Usando email da Company: ${customerEmail}`);
    }
    
    if (!customerEmail) {
      const adminUser = company?.users?.find((u: any) => u.role === "admin") || company?.users?.[0];
      if (adminUser?.email) {
        customerEmail = adminUser.email;
        console.log(`[SubscriptionService] Usando email do admin como fallback: ${customerEmail}`);
      }
    }
    
    if (!customerEmail) {
      customerEmail = `empresa${companyId}@sistema.local`;
      console.log(`[SubscriptionService] ATENÇÃO: Nenhum email encontrado, usando placeholder`);
    }

    const cleanCpfCnpj = this.asaasService.cleanCpfCnpj(companySetup.companyCNPJ);

    // Verificar se já existe cliente no Asaas por CPF/CNPJ
    let existingCustomer = null;
    try {
      existingCustomer = await this.asaasService.findCustomerByCpfCnpj(cleanCpfCnpj);
    } catch (e) {
      // Ignora erro de busca
    }

    if (existingCustomer) {
      console.log(`[SubscriptionService] Cliente encontrado no Asaas por CPF/CNPJ: ${existingCustomer.id}`);
      return existingCustomer.id;
    }

    // Criar cliente no Asaas com dados do CompanySetup
    const customerData = {
      name: companySetup.companyName || company?.name || `Empresa ${companyId}`,
      email: customerEmail,
      cpfCnpj: cleanCpfCnpj,
      phone: companySetup.companyPhone || company?.phone || undefined,
      externalReference: `company_${companyId}`,
    };

    console.log("[SubscriptionService] Criando cliente no Asaas com dados:", {
      name: customerData.name,
      email: customerData.email,
      cpfCnpj: customerData.cpfCnpj,
    });

    const customer = await this.asaasService.createCustomer(customerData);
    console.log(`[SubscriptionService] Cliente criado no Asaas: ${customer.id}`);
    
    return customer.id;
  }

  async createTrialSubscription(companyId: number): Promise<CompanySubscription> {
    // Verificar se já existe subscription
    const existingSubscription = await this.getSubscriptionByCompanyId(companyId);
    if (existingSubscription) {
      throw new BadRequestException("Empresa já possui uma subscription");
    }

    const subscription = new CompanySubscription();
    subscription.companyId = companyId;
    subscription.createdAt = new Date();
    await this.applyTrial(subscription);
    return this.uow.companySubscriptionRepository.save(subscription);
  }

  /** Teste do plano Profissional; a duração vem do trial_days do plano Grátis (configurável na tela de Empresas). */
  async applyTrial(subscription: CompanySubscription) {
    const [free, trialPlan] = await Promise.all([this.getPlanByName(FREE_PLAN), this.getPlanByName(TRIAL_PLAN)]);
    const trialEndsAt = new Date();
    trialEndsAt.setDate(trialEndsAt.getDate() + (free.trialDays || 15));
    subscription.planId = trialPlan.id;
    subscription.status = "trial";
    subscription.trialEndsAt = trialEndsAt;
    subscription.currentPeriodStart = null;
    subscription.currentPeriodEnd = null;
    subscription.updatedAt = new Date();
    return subscription;
  }

  async createPaidSubscription(data: CreateSubscriptionDto): Promise<CompanySubscription> {
    const plan = await this.getPlanById(data.planId);

    if (plan.name === "free_trial") {
      throw new BadRequestException("Use createTrialSubscription para plano gratuito");
    }

    if (plan.name === "empresarial") {
      throw new BadRequestException("Plano empresarial requer negociação. Entre em contato: " + plan.contactPhone);
    }

    // Buscar ou criar subscription existente
    let subscription = await this.getSubscriptionByCompanyId(data.companyId);

    // Buscar ou criar cliente no Asaas usando dados do CompanySetup
    let asaasCustomerId = subscription?.asaasCustomerId;
    if (!asaasCustomerId) {
      asaasCustomerId = await this.getOrCreateAsaasCustomer(data.companyId);
    }

    // Criar subscription no Asaas
    const asaasSubscription = await this.asaasService.createSubscription({
      customer: asaasCustomerId,
      billingType: "UNDEFINED", // Cliente escolhe
      value: Number(plan.price),
      nextDueDate: this.asaasService.getNextDueDate(),
      cycle: "MONTHLY",
      description: `Plano ${plan.displayName} - ERP Reboot`,
      externalReference: `company_${data.companyId}`,
    });

    // Atualizar ou criar subscription local
    if (!subscription) {
      subscription = new CompanySubscription();
      subscription.companyId = data.companyId;
      subscription.createdAt = new Date();
    }

    subscription.planId = plan.id;
    subscription.asaasCustomerId = asaasCustomerId;
    subscription.asaasSubscriptionId = asaasSubscription.id;
    subscription.status = "active";
    subscription.currentPeriodStart = new Date();
    
    const periodEnd = new Date();
    periodEnd.setMonth(periodEnd.getMonth() + 1);
    subscription.currentPeriodEnd = periodEnd;
    subscription.updatedAt = new Date();

    return this.uow.companySubscriptionRepository.save(subscription);
  }

  /**
   * Cria subscription paga com detalhes do primeiro pagamento
   */
  async createPaidSubscriptionWithPayment(
    data: CreateSubscriptionDto & { paymentMethod?: string }
  ): Promise<{
    subscription: CompanySubscription;
    paymentUrl?: string;
    pixCode?: string;
    pixQrCodeImage?: string;
    boletoUrl?: string;
  }> {
    const plan = await this.getPlanById(data.planId);

    if (plan.name === "free_trial") {
      throw new BadRequestException("Use createTrialSubscription para plano gratuito");
    }

    if (plan.name === "empresarial") {
      throw new BadRequestException("Plano empresarial requer negociação. Entre em contato: " + plan.contactPhone);
    }

    // Buscar ou criar subscription existente
    let subscription = await this.getSubscriptionByCompanyId(data.companyId);

    // Buscar ou criar cliente no Asaas usando dados do CompanySetup
    let asaasCustomerId = subscription?.asaasCustomerId;
    if (!asaasCustomerId) {
      asaasCustomerId = await this.getOrCreateAsaasCustomer(data.companyId);
    }

    // Mapear método de pagamento
    const billingType = this.mapPaymentMethod(data.paymentMethod);

    // Criar subscription no Asaas
    const asaasSubscription = await this.asaasService.createSubscription({
      customer: asaasCustomerId,
      billingType,
      value: Number(plan.price),
      nextDueDate: this.asaasService.getNextDueDate(),
      cycle: "MONTHLY",
      description: `Plano ${plan.displayName} - ERP Reboot`,
      externalReference: `company_${data.companyId}`,
    });

    // Atualizar ou criar subscription local
    if (!subscription) {
      subscription = new CompanySubscription();
      subscription.companyId = data.companyId;
      subscription.createdAt = new Date();
    }

    subscription.planId = plan.id;
    subscription.asaasCustomerId = asaasCustomerId;
    subscription.asaasSubscriptionId = asaasSubscription.id;
    subscription.status = "active";
    subscription.currentPeriodStart = new Date();
    
    const periodEnd = new Date();
    periodEnd.setMonth(periodEnd.getMonth() + 1);
    subscription.currentPeriodEnd = periodEnd;
    subscription.updatedAt = new Date();

    const savedSubscription = await this.uow.companySubscriptionRepository.save(subscription);

    // Buscar pagamentos da subscription para obter URL do checkout
    const result: any = { subscription: savedSubscription };

    try {
      // Aguardar um pouco para o Asaas processar
      await new Promise(resolve => setTimeout(resolve, 500));
      
      const payments = await this.asaasService.getSubscriptionPayments(asaasSubscription.id);
      const firstPayment = payments[0];

      console.log("[SubscriptionService] Primeiro pagamento da subscription:", {
        id: firstPayment?.id,
        invoiceUrl: firstPayment?.invoiceUrl,
        status: firstPayment?.status,
      });

      if (firstPayment?.invoiceUrl) {
        result.paymentUrl = firstPayment.invoiceUrl;
        result.invoiceUrl = firstPayment.invoiceUrl;
      }
    } catch (error) {
      console.error("[SubscriptionService] Erro ao buscar pagamentos da subscription:", error);
    }

    return result;
  }

  /**
   * Altera plano diretamente (apenas para ADMIN na tela de Empresas)
   */
  async changePlanAdmin(subscriptionId: number, newPlanId: number): Promise<CompanySubscription> {
    const subscription = await this.uow.companySubscriptionRepository.findOne({
      where: { id: subscriptionId, deletedAt: IsNull() },
    });

    if (!subscription) {
      throw new NotFoundException("Subscription não encontrada");
    }

    const newPlan = await this.getPlanById(newPlanId);

    if (newPlan.name === "empresarial") {
      throw new BadRequestException("Plano empresarial requer negociação. Entre em contato: " + newPlan.contactPhone);
    }

    // Se tem subscription no Asaas, atualizar lá
    if (subscription.asaasSubscriptionId && newPlan.price > 0) {
      try {
        await this.asaasService.updateSubscription(subscription.asaasSubscriptionId, {
          value: Number(newPlan.price),
          description: `Plano ${newPlan.displayName} - ERP Reboot`,
        });
      } catch (error) {
        console.error("[SubscriptionService] Erro ao atualizar subscription no Asaas:", error);
      }
    }

    subscription.planId = newPlan.id;
    subscription.updatedAt = new Date();

    // Se o plano nunca expira (vitalício), sempre ativo
    if (newPlan.neverExpires) {
      subscription.status = "active";
    }
    // Se estava em trial e trocou para plano pago, atualizar status
    else if (subscription.status === "trial" && newPlan.price > 0) {
      subscription.status = "active";
    }

    return this.uow.companySubscriptionRepository.save(subscription);
  }

  /**
   * Gera link de pagamento para upgrade de plano (usuário comum)
   * NÃO altera o plano - isso será feito via webhook quando o pagamento for confirmado
   */
  async requestPlanUpgrade(
    companyId: number,
    newPlanId: number,
    billingPeriod: string = "monthly"
  ): Promise<{
    paymentUrl: string;
    invoiceUrl: string;
    pendingPlanId: number;
  }> {
    let subscription = await this.getSubscriptionByCompanyId(companyId);

    if (!subscription) {
      throw new NotFoundException("Subscription não encontrada para esta empresa");
    }

    const newPlan = await this.getPlanById(newPlanId);
    assertPurchasable(newPlan);

    // Buscar ou criar cliente no Asaas (verifica se existe no ambiente atual)
    const asaasCustomerId = await this.getOrCreateAsaasCustomer(companyId, subscription.asaasCustomerId);
    if (asaasCustomerId !== subscription.asaasCustomerId) {
      subscription.asaasCustomerId = asaasCustomerId;
      subscription = await this.uow.companySubscriptionRepository.save(subscription);
    }

    const charge = chargeFor(newPlan, billingPeriod);
    billingPeriod = charge.period;
    const amount = charge.amount;
    const description = `Plano ${newPlan.displayName} (${BILLING_PERIODS[billingPeriod].label})`;

    // Criar cobrança no Asaas - NÃO alterar o plano ainda
    // A mudança será feita via webhook quando o pagamento for confirmado
    const asaasPayment = await this.asaasService.createPayment({
      customer: subscription.asaasCustomerId,
      billingType: "UNDEFINED",
      value: amount,
      dueDate: this.dueInDays(3),
      description,
      // externalReference contém o planId pendente para processar no webhook
      externalReference: `upgrade_company_${companyId}_plan_${newPlanId}_period_${billingPeriod}`,
    });

    console.log("[SubscriptionService] Cobrança de upgrade criada:", {
      paymentId: asaasPayment.id,
      invoiceUrl: asaasPayment.invoiceUrl,
      pendingPlanId: newPlanId,
    });

    // Registrar no histórico como pendente
    const history = new PaymentHistory();
    history.companySubscriptionId = subscription.id;
    history.asaasPaymentId = asaasPayment.id;
    history.amount = amount;
    history.status = "pending";
    history.billingType = "UNDEFINED";
    history.invoiceUrl = asaasPayment.invoiceUrl;
    history.dueDate = new Date(asaasPayment.dueDate);
    history.description = description;
    history.createdAt = new Date();
    await this.uow.paymentHistoryRepository.save(history);

    return {
      paymentUrl: asaasPayment.invoiceUrl,
      invoiceUrl: asaasPayment.invoiceUrl,
      pendingPlanId: newPlanId,
    };
  }

  async cancelSubscription(subscriptionId: number): Promise<CompanySubscription> {
    const subscription = await this.uow.companySubscriptionRepository.findOne({
      where: { id: subscriptionId, deletedAt: IsNull() },
    });

    if (!subscription) {
      throw new NotFoundException("Subscription não encontrada");
    }

    // Cancelar no Asaas se existir
    if (subscription.asaasSubscriptionId) {
      try {
        await this.asaasService.cancelSubscription(subscription.asaasSubscriptionId);
      } catch (error) {
        console.error("[SubscriptionService] Erro ao cancelar no Asaas:", error);
      }
    }

    if (subscription.renewalPaymentId) {
      await this.asaasService.cancelPayment(subscription.renewalPaymentId).catch((): null => null);
      subscription.renewalPaymentId = null;
      subscription.renewalPeriodEnd = null;
    }

    // Cancelar só para a renovação: o período já pago continua valendo e depois a empresa vai para o Grátis.
    subscription.status = "cancelled";
    subscription.updatedAt = new Date();

    return this.uow.companySubscriptionRepository.save(subscription);
  }

  // ========== PACOTE DE CONVERSAS COM IA ==========

  async requestConversationPack(companyId: number): Promise<{ paymentUrl?: string; invoiceUrl?: string }> {
    const effective = await this.features.effectivePlan(companyId);
    if (!effective?.plan.features?.whatsapp_atendimento) {
      throw new BadRequestException("O pacote de conversas é para planos com WhatsApp");
    }
    if (Number(effective.plan.aiConversationsMonth) < 0) {
      throw new BadRequestException("Seu plano já tem conversas ilimitadas");
    }
    let subscription = await this.getSubscriptionByCompanyId(companyId);
    const asaasCustomerId = await this.getOrCreateAsaasCustomer(companyId, subscription.asaasCustomerId);
    if (asaasCustomerId !== subscription.asaasCustomerId) {
      subscription.asaasCustomerId = asaasCustomerId;
      subscription = await this.uow.companySubscriptionRepository.save(subscription);
    }
    const description = `Pacote de ${CONVERSATION_PACK.size} conversas com IA`;
    const payment = await this.asaasService.createPayment({
      customer: asaasCustomerId,
      billingType: "UNDEFINED",
      value: CONVERSATION_PACK.price,
      dueDate: this.dueInDays(3),
      description,
      externalReference: `pack_company_${companyId}_conversas_${CONVERSATION_PACK.size}`,
    });
    const history = new PaymentHistory();
    history.companySubscriptionId = subscription.id;
    history.asaasPaymentId = payment.id;
    history.amount = CONVERSATION_PACK.price;
    history.status = "pending";
    history.billingType = "UNDEFINED";
    history.invoiceUrl = payment.invoiceUrl;
    history.dueDate = new Date(payment.dueDate);
    history.description = description;
    history.createdAt = new Date();
    await this.uow.paymentHistoryRepository.save(history);
    return { paymentUrl: payment.invoiceUrl, invoiceUrl: payment.invoiceUrl };
  }

  async creditConversationPack(companyId: number, conversations: number, paymentId: string, paid: number) {
    const expected = Math.round((CONVERSATION_PACK.price * conversations) / CONVERSATION_PACK.size * 100) / 100;
    if (paid + 0.01 < expected) {
      console.warn(`[SubscriptionService] Pacote ${paymentId}: pago R$ ${paid}, esperado R$ ${expected}; não creditado`);
      return;
    }
    await this.aiQuota.credit(companyId, conversations);
    console.log(`[SubscriptionService] +${conversations} conversas de IA para a empresa ${companyId} (pagamento ${paymentId})`);
  }

  dueInDays(days: number): string {
    const due = new Date(Date.now() + days * 86_400_000);
    return due.toISOString().slice(0, 10);
  }

  async updateSubscriptionStatus(subscriptionId: number, status: SubscriptionStatus): Promise<CompanySubscription> {
    const subscription = await this.uow.companySubscriptionRepository.findOne({
      where: { id: subscriptionId, deletedAt: IsNull() },
    });

    if (!subscription) {
      throw new NotFoundException("Subscription não encontrada");
    }

    subscription.status = status;
    subscription.updatedAt = new Date();

    return this.uow.companySubscriptionRepository.save(subscription);
  }

  // ========== PAYMENTS ==========

  async createSinglePayment(
    companyId: number,
    amount: number,
    description: string
  ): Promise<PaymentHistory> {
    let subscription = await this.getSubscriptionByCompanyId(companyId);

    if (!subscription) {
      throw new NotFoundException("Subscription não encontrada para esta empresa");
    }

    // Buscar ou criar cliente no Asaas (verifica se existe no ambiente atual)
    const asaasCustomerId = await this.getOrCreateAsaasCustomer(companyId, subscription.asaasCustomerId);
    if (asaasCustomerId !== subscription.asaasCustomerId) {
      subscription.asaasCustomerId = asaasCustomerId;
      subscription = await this.uow.companySubscriptionRepository.save(subscription);
    }

    // Criar cobrança avulsa no Asaas
    const payment = await this.asaasService.createPayment({
      customer: asaasCustomerId,
      billingType: "UNDEFINED",
      value: amount,
      dueDate: this.asaasService.getNextDueDate(),
      description,
      externalReference: `company_${companyId}`,
    });

    // Registrar no histórico
    const history = new PaymentHistory();
    history.companySubscriptionId = subscription.id;
    history.asaasPaymentId = payment.id;
    history.amount = amount;
    history.status = "pending";
    history.billingType = payment.billingType;
    history.invoiceUrl = payment.invoiceUrl || payment.bankSlipUrl;
    history.dueDate = new Date(payment.dueDate);
    history.description = description;
    history.createdAt = new Date();

    return this.uow.paymentHistoryRepository.save(history);
  }

  /**
   * Cria cobrança e retorna URL do checkout Asaas
   */
  async createSinglePaymentWithDetails(
    companyId: number,
    amount: number,
    description: string,
    paymentMethod?: string
  ): Promise<{
    payment: PaymentHistory;
    paymentUrl?: string;
    invoiceUrl?: string;
  }> {
    let subscription = await this.getSubscriptionByCompanyId(companyId);

    if (!subscription) {
      throw new NotFoundException("Subscription não encontrada para esta empresa");
    }

    // Buscar ou criar cliente no Asaas (verifica se existe no ambiente atual)
    const asaasCustomerId = await this.getOrCreateAsaasCustomer(companyId, subscription.asaasCustomerId);
    if (asaasCustomerId !== subscription.asaasCustomerId) {
      subscription.asaasCustomerId = asaasCustomerId;
      subscription = await this.uow.companySubscriptionRepository.save(subscription);
    }

    // Criar cobrança no Asaas com checkout completo
    const asaasPayment = await this.asaasService.createPayment({
      customer: asaasCustomerId,
      billingType: "UNDEFINED",
      value: amount,
      dueDate: this.asaasService.getNextDueDate(),
      description,
      externalReference: `company_${companyId}`,
    });

    console.log("[SubscriptionService] Cobrança criada no Asaas:", {
      id: asaasPayment.id,
      invoiceUrl: asaasPayment.invoiceUrl,
      status: asaasPayment.status,
    });

    // Registrar no histórico
    const history = new PaymentHistory();
    history.companySubscriptionId = subscription.id;
    history.asaasPaymentId = asaasPayment.id;
    history.amount = amount;
    history.status = "pending";
    history.billingType = asaasPayment.billingType || "UNDEFINED";
    history.invoiceUrl = asaasPayment.invoiceUrl;
    history.dueDate = new Date(asaasPayment.dueDate);
    history.description = description;
    history.createdAt = new Date();

    const savedPayment = await this.uow.paymentHistoryRepository.save(history);

    // Retornar URL do checkout Asaas
    return {
      payment: savedPayment,
      paymentUrl: asaasPayment.invoiceUrl,
      invoiceUrl: asaasPayment.invoiceUrl,
    };
  }

  private mapPaymentMethod(method?: string): "PIX" | "BOLETO" | "CREDIT_CARD" | "UNDEFINED" {
    switch (method?.toLowerCase()) {
      case "pix":
        return "PIX";
      case "boleto":
        return "BOLETO";
      case "credit_card":
      case "cartao":
        return "CREDIT_CARD";
      default:
        return "UNDEFINED";
    }
  }

  async getPaymentHistory(companyId: number): Promise<PaymentHistory[]> {
    const subscription = await this.getSubscriptionByCompanyId(companyId);

    if (!subscription) {
      return [];
    }

    return this.uow.paymentHistoryRepository.find({
      where: { companySubscriptionId: subscription.id },
      order: { createdAt: "DESC" },
    });
  }

  async savePaymentFromWebhook(
    asaasPaymentId: string,
    subscriptionId: number,
    data: Partial<PaymentHistory>
  ): Promise<PaymentHistory> {
    // Verificar se já existe
    let payment = await this.uow.paymentHistoryRepository.findOne({
      where: { asaasPaymentId },
    });

    if (!payment) {
      payment = new PaymentHistory();
      payment.asaasPaymentId = asaasPaymentId;
      payment.companySubscriptionId = subscriptionId;
      payment.createdAt = new Date();
    }

    Object.assign(payment, data);

    return this.uow.paymentHistoryRepository.save(payment);
  }

  async isPaymentApplied(asaasPaymentId: string): Promise<boolean> {
    const payment = await this.uow.paymentHistoryRepository.findOne({ where: { asaasPaymentId } });
    return !!payment && ["confirmed", "received"].includes(payment.status);
  }

  // ========== TRIAL CHECK ==========

  /** Volta a empresa para o Grátis (fim do teste, cancelamento ou mensalidade não paga). */
  async downgradeToFree(subscriptionId: number, reason: string): Promise<void> {
    const free = await this.getPlanByName(FREE_PLAN);
    const subscription = await this.uow.companySubscriptionRepository.findOne({ where: { id: subscriptionId } });
    if (!subscription) return;
    if (subscription.renewalPaymentId) {
      await this.asaasService.cancelPayment(subscription.renewalPaymentId).catch((): null => null);
    }
    await this.uow.companySubscriptionRepository.update(
      { id: subscriptionId },
      {
        planId: free.id,
        status: "active",
        billingPeriod: "monthly",
        currentPeriodStart: null,
        currentPeriodEnd: null,
        renewalPaymentId: null,
        renewalPeriodEnd: null,
        updatedAt: new Date(),
      }
    );
    console.log(`[SubscriptionService] Empresa ${subscription.companyId} voltou para o Grátis: ${reason}`);
  }

  // ========== SUBSCRIPTION BY ASAAS ID ==========

  async getSubscriptionByAsaasId(asaasSubscriptionId: string): Promise<CompanySubscription | null> {
    return this.uow.companySubscriptionRepository.findOne({
      where: { asaasSubscriptionId, deletedAt: IsNull() },
      relations: ["plan", "company"],
    });
  }

  async getSubscriptionByAsaasCustomerId(asaasCustomerId: string): Promise<CompanySubscription | null> {
    return this.uow.companySubscriptionRepository.findOne({
      where: { asaasCustomerId, deletedAt: IsNull() },
      relations: ["plan", "company"],
    });
  }

  // ========== UPDATE HELPERS ==========

  async updateAsaasCustomerId(subscriptionId: number, asaasCustomerId: string): Promise<void> {
    await this.uow.companySubscriptionRepository.update(
      { id: subscriptionId },
      { asaasCustomerId, updatedAt: new Date() }
    );
  }

  async updateSubscriptionPeriod(subscriptionId: number, periodStart: Date, periodEnd: Date, billingPeriod?: string): Promise<void> {
    await this.uow.companySubscriptionRepository.update(
      { id: subscriptionId },
      {
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        renewalPaymentId: null,
        renewalPeriodEnd: null,
        ...(billingPeriod ? { billingPeriod } : {}),
        updatedAt: new Date(),
      }
    );
  }
}

