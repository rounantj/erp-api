import { Injectable } from "@nestjs/common";
import { UnitOfWorkService } from "@/infra/unit-of-work";
import { IsNull } from "typeorm";
import { CompanySubscription } from "@/domain/entities/company-subscription.entity";
import { Plan } from "@/domain/entities/plan.entity";

export type FeatureName =
  | "create_products"
  | "checkout"
  | "sales"
  | "product_images"
  | "customization"
  | "curriculos"
  | "employees"
  | "priority_support"
  | "custom_features"
  | "whatsapp_atendimento"
  | "nota_fiscal";

export const FREE_PLAN = "free_trial";

/** Plano mais barato que libera cada recurso (para a mensagem de "assine o plano X"). */
const PLAN_FOR_FEATURE: Partial<Record<FeatureName, string>> = {
  nota_fiscal: "inicial",
  employees: "inicial",
  whatsapp_atendimento: "profissional",
  product_images: "profissional",
  customization: "profissional",
  curriculos: "profissional",
  priority_support: "avancado",
};

export interface FeatureCheckResult {
  allowed: boolean;
  reason?: string;
  planRequired?: string;
}

export interface SubscriptionInfo {
  planName: string;
  planDisplayName: string;
  status: string;
  maxUsers: number;
  currentUsers: number;
  features: Record<string, boolean>;
  trialEndsAt?: Date;
  canAccess: boolean;
  isReadonly: boolean;
}

export interface EffectivePlan {
  plan: Plan;
  status: string;
  /** Plano contratado não vale mais (teste vencido, cancelado): a empresa está usando o Grátis. */
  downgraded: boolean;
  trial: boolean;
}

@Injectable()
export class FeatureService {
  constructor(private readonly uow: UnitOfWorkService) {}

  private freePlan() {
    return this.uow.planRepository.findOne({ where: { name: FREE_PLAN } });
  }

  private loadSubscription(companyId: number) {
    return this.uow.companySubscriptionRepository.findOne({
      where: { companyId, deletedAt: IsNull() },
      relations: ["plan"],
    });
  }

  /**
   * Plano que vale agora. Teste vencido, cancelado ou "somente leitura" caem no Grátis
   * (que é permanente). Em atraso o plano continua valendo até a rotina diária rebaixar.
   */
  async resolve(subscription: CompanySubscription): Promise<EffectivePlan> {
    const plan = subscription.plan;
    if (plan.neverExpires) return { plan, status: "active", downgraded: false, trial: false };
    const now = new Date();
    const trialOver = subscription.status === "trial" && subscription.trialEndsAt && now > subscription.trialEndsAt;
    const paidUntil = subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null;
    const cancelledOver = subscription.status === "cancelled" && !(paidUntil && paidUntil > now);
    if (trialOver || cancelledOver || ["readonly", "expired"].includes(subscription.status)) {
      const free = await this.freePlan();
      return { plan: free || plan, status: "active", downgraded: plan.name !== FREE_PLAN, trial: false };
    }
    return { plan, status: subscription.status, downgraded: false, trial: subscription.status === "trial" };
  }

  async effectivePlan(companyId: number): Promise<EffectivePlan | null> {
    const subscription = await this.loadSubscription(companyId);
    return subscription ? this.resolve(subscription) : null;
  }

  /**
   * Verifica se uma empresa tem acesso a uma feature específica
   */
  async checkFeature(companyId: number, feature: FeatureName): Promise<FeatureCheckResult> {
    const effective = await this.effectivePlan(companyId);
    if (!effective) {
      return { allowed: false, reason: "Empresa não possui subscription" };
    }

    const features = (effective.plan.features || {}) as Record<string, boolean>;
    if (!features[feature]) {
      return {
        allowed: false,
        reason: effective.downgraded
          ? `Seu plano voltou para o ${effective.plan.displayName}, que não inclui este recurso. Assine um plano para continuar.`
          : `Esta funcionalidade não está disponível no plano ${effective.plan.displayName}`,
        planRequired: PLAN_FOR_FEATURE[feature] || "profissional",
      };
    }

    return { allowed: true };
  }

  /**
   * Verifica se a empresa pode adicionar mais usuários
   */
  async canAddUser(companyId: number): Promise<FeatureCheckResult> {
    const effective = await this.effectivePlan(companyId);
    if (!effective) {
      return { allowed: false, reason: "Empresa não possui subscription" };
    }

    const plan = effective.plan;
    if (plan.maxUsers === -1) {
      return { allowed: true };
    }

    const currentUsers = await this.uow.userRepository.count({
      where: { companyId, deletedAt: IsNull() },
    });

    if (currentUsers >= plan.maxUsers) {
      return {
        allowed: false,
        reason: `Limite de ${plan.maxUsers} ${plan.maxUsers === 1 ? "usuário" : "usuários"} atingido no plano ${plan.displayName}`,
        planRequired: plan.maxUsers < 3 ? "inicial" : plan.maxUsers < 10 ? "profissional" : "avancado",
      };
    }

    return { allowed: true };
  }

  /**
   * Retorna informações completas da subscription da empresa
   */
  async getSubscriptionInfo(companyId: number): Promise<SubscriptionInfo | null> {
    const subscription = await this.loadSubscription(companyId);
    if (!subscription) {
      return null;
    }
    const { plan, status } = await this.resolve(subscription);

    const currentUsers = await this.uow.userRepository.count({
      where: { companyId, deletedAt: IsNull() },
    });

    return {
      planName: plan.name,
      planDisplayName: plan.displayName,
      status,
      maxUsers: plan.maxUsers,
      currentUsers,
      features: (plan.features as Record<string, boolean>) || {},
      trialEndsAt: subscription.trialEndsAt,
      canAccess: true,
      isReadonly: false,
    };
  }

  /**
   * Retorna todas as features disponíveis para uma empresa
   */
  async getAvailableFeatures(companyId: number): Promise<Record<string, boolean>> {
    const effective = await this.effectivePlan(companyId);
    return ((effective?.plan.features as Record<string, boolean>) || {});
  }
}
