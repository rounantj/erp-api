import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  ParseIntPipe,
  UseGuards,
  HttpCode,
  HttpStatus,
  Request,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { SubscriptionService, CreateSubscriptionDto, chargeFor } from "./subscription.service";
import { JwtAuthGuard } from "@/domain/auth/jwt-auth.guard";
import { SuperAdminGuard, isSuperAdmin } from "@/domain/auth/guard/super-admin.guard";
import { FeatureService } from "./feature.service";
import { AiQuotaService, CONVERSATION_PACK } from "./ai-quota.service";

const actorOf = (req: any) => {
  const sub = req.user?.sub || req.user || {};
  return { companyId: Number(sub.companyId), superAdmin: isSuperAdmin(sub.email) };
};

@Controller("subscriptions")
@UseGuards(JwtAuthGuard)
export class SubscriptionController {
  constructor(
    private readonly subscriptionService: SubscriptionService,
    private readonly features: FeatureService,
    private readonly aiQuota: AiQuotaService
  ) {}

  private assertCompany(req: any, companyId: number) {
    const actor = actorOf(req);
    if (!actor.superAdmin && actor.companyId !== Number(companyId)) {
      throw new ForbiddenException("Você só pode acessar a assinatura da sua empresa");
    }
  }

  private async ownSubscription(req: any, subscriptionId: number) {
    const subscription = await this.subscriptionService.getSubscriptionById(subscriptionId);
    if (!subscription) throw new NotFoundException("Assinatura não encontrada");
    this.assertCompany(req, subscription.companyId);
    return subscription;
  }

  // ========== PLANS ==========

  @Get("plans")
  async getAllPlans(@Request() req: any) {
    const plans = await this.subscriptionService.getAllPlans();
    return {
      success: true,
      data: actorOf(req).superAdmin ? plans : plans.filter((p) => !p.isInternal),
    };
  }

  @Get("plans/:id")
  async getPlanById(@Param("id", ParseIntPipe) id: number) {
    const plan = await this.subscriptionService.getPlanById(id);
    return {
      success: true,
      data: plan,
    };
  }

  @Put("plans/:id/trial-days")
  @UseGuards(SuperAdminGuard)
  async updatePlanTrialDays(
    @Param("id", ParseIntPipe) id: number,
    @Body("trialDays", ParseIntPipe) trialDays: number
  ) {
    const plan = await this.subscriptionService.updatePlanTrialDays(id, trialDays);
    return {
      success: true,
      data: plan,
      message: `Dias de trial atualizados para ${trialDays}`,
    };
  }

  // ========== SUBSCRIPTIONS ==========

  @Get("company/:companyId")
  async getSubscriptionByCompany(@Request() req: any, @Param("companyId", ParseIntPipe) companyId: number) {
    this.assertCompany(req, companyId);
    const subscription = await this.subscriptionService.getSubscriptionByCompanyId(companyId);
    return {
      success: true,
      data: subscription,
    };
  }

  @Post("trial")
  @UseGuards(SuperAdminGuard)
  @HttpCode(HttpStatus.CREATED)
  async createTrialSubscription(@Body("companyId", ParseIntPipe) companyId: number) {
    const subscription = await this.subscriptionService.createTrialSubscription(companyId);
    return {
      success: true,
      data: subscription,
      message: "Trial iniciado com sucesso",
    };
  }

  /** Ativa a assinatura antes do pagamento: uso exclusivo do admin (tela de Empresas). */
  @Post("create")
  @UseGuards(SuperAdminGuard)
  @HttpCode(HttpStatus.CREATED)
  async createPaidSubscription(@Body() data: CreateSubscriptionDto & { paymentMethod?: string }) {
    const result = await this.subscriptionService.createPaidSubscriptionWithPayment(data);
    return {
      success: true,
      data: result,
      message: "Subscription criada com sucesso",
    };
  }

  @Put(":id/change-plan-admin")
  @UseGuards(SuperAdminGuard)
  async changePlanAdmin(
    @Param("id", ParseIntPipe) id: number,
    @Body("newPlanId", ParseIntPipe) newPlanId: number
  ) {
    const subscription = await this.subscriptionService.changePlanAdmin(id, newPlanId);
    return {
      success: true,
      data: subscription,
      message: "Plano alterado com sucesso",
    };
  }

  /**
   * Gera o link de pagamento do plano escolhido. O valor é calculado aqui;
   * o plano só muda quando o Asaas confirmar o pagamento (webhook).
   */
  @Put(":id/change-plan")
  async requestPlanUpgrade(
    @Request() req: any,
    @Param("id", ParseIntPipe) subscriptionId: number,
    @Body() body: { newPlanId: number; billingPeriod?: string }
  ) {
    const subscription = await this.ownSubscription(req, subscriptionId);
    const result = await this.subscriptionService.requestPlanUpgrade(
      subscription.companyId,
      Number(body.newPlanId),
      body.billingPeriod || "monthly"
    );

    return {
      success: true,
      data: result,
      message: "Link de pagamento gerado. Após o pagamento, o plano será atualizado automaticamente.",
    };
  }

  @Delete(":id")
  async cancelSubscription(@Request() req: any, @Param("id", ParseIntPipe) id: number) {
    await this.ownSubscription(req, id);
    const subscription = await this.subscriptionService.cancelSubscription(id);
    return {
      success: true,
      data: subscription,
      message: "Subscription cancelada com sucesso",
    };
  }

  // ========== PAYMENTS ==========

  /** Admin cobra qualquer valor; a empresa só gera a cobrança da própria mensalidade. */
  @Post("payments/single")
  @HttpCode(HttpStatus.CREATED)
  async createSinglePayment(
    @Request() req: any,
    @Body("companyId", ParseIntPipe) companyId: number,
    @Body("amount") amount: number,
    @Body("description") description: string,
    @Body("paymentMethod") paymentMethod?: string
  ) {
    this.assertCompany(req, companyId);
    let value = Number(amount);
    let text = description;
    if (!actorOf(req).superAdmin) {
      const subscription = await this.subscriptionService.getSubscriptionByCompanyId(companyId);
      if (!subscription?.plan) throw new NotFoundException("Assinatura não encontrada");
      value = chargeFor(subscription.plan, subscription.billingPeriod).amount;
      text = `Mensalidade - Plano ${subscription.plan.displayName}`;
      if (!(value > 0)) throw new BadRequestException("Seu plano não tem mensalidade");
    }
    const result = await this.subscriptionService.createSinglePaymentWithDetails(companyId, value, text, paymentMethod);
    return {
      success: true,
      data: result,
      message: "Cobrança avulsa criada com sucesso",
    };
  }

  @Get("payments/:companyId")
  async getPaymentHistory(@Request() req: any, @Param("companyId", ParseIntPipe) companyId: number) {
    this.assertCompany(req, companyId);
    const payments = await this.subscriptionService.getPaymentHistory(companyId);
    return {
      success: true,
      data: payments,
    };
  }

  // ========== ADMIN: AJUSTAR PERÍODO ==========

  @Put(":id/adjust-period")
  @UseGuards(SuperAdminGuard)
  async adjustSubscriptionPeriod(
    @Param("id", ParseIntPipe) subscriptionId: number,
    @Body() body: { months: number }
  ) {
    const periodEnd = new Date();
    periodEnd.setMonth(periodEnd.getMonth() + body.months);

    await this.subscriptionService.updateSubscriptionPeriod(
      subscriptionId,
      new Date(),
      periodEnd
    );

    return {
      success: true,
      message: `Período ajustado para ${body.months} meses. Novo vencimento: ${periodEnd.toLocaleDateString("pt-BR")}`,
    };
  }

  // ========== FEATURES ==========

  @Get("features/:companyId")
  async getCompanyFeatures(@Request() req: any, @Param("companyId", ParseIntPipe) companyId: number) {
    this.assertCompany(req, companyId);
    const subscription = await this.subscriptionService.getSubscriptionByCompanyId(companyId);

    if (!subscription) {
      return {
        success: true,
        data: {
          plan: null as null,
          features: {} as Record<string, boolean>,
          status: "no_subscription",
          canAccess: false,
        },
      };
    }

    // O Grátis é permanente: a conta nunca fica travada, só perde os recursos pagos.
    const { plan, status, downgraded } = await this.features.resolve(subscription);
    const aiUsage = plan.features?.whatsapp_atendimento ? await this.aiQuota.usage(companyId) : null;

    return {
      success: true,
      data: {
        subscriptionId: subscription.id,
        plan: {
          id: plan.id,
          name: plan.name,
          displayName: plan.displayName,
          maxUsers: plan.maxUsers,
          price: plan.price,
          features: plan.features,
          aiConversationsMonth: plan.aiConversationsMonth,
          neverExpires: plan.neverExpires,
        },
        features: plan.features || {},
        status,
        downgraded,
        billingPeriod: subscription.billingPeriod,
        trialEndsAt: subscription.trialEndsAt,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        aiUsage,
        canAccess: true,
      },
    };
  }

  // ========== CONVERSAS COM IA ==========

  @Get("ai-usage/:companyId")
  async getAiUsage(@Request() req: any, @Param("companyId", ParseIntPipe) companyId: number) {
    this.assertCompany(req, companyId);
    return { success: true, data: { ...(await this.aiQuota.usage(companyId)), pack: CONVERSATION_PACK } };
  }

  @Post("conversation-pack")
  @HttpCode(HttpStatus.CREATED)
  async buyConversationPack(@Request() req: any) {
    const { companyId } = actorOf(req);
    const result = await this.subscriptionService.requestConversationPack(companyId);
    return {
      success: true,
      data: result,
      message: "Link de pagamento gerado. As conversas extras entram assim que o pagamento for confirmado.",
    };
  }
}
