import { Body, Controller, ForbiddenException, Get, Param, ParseIntPipe, Post, Query, Req, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "@/domain/auth/jwt-auth.guard";
import { NovoRepasse, RepasseService } from "./repasse.service";

/** A empresa vem sempre do token (para o super admin, da empresa selecionada no cabeçalho). */
function lojista(req: any) {
  const user = req.user?.sub;
  const companyId = Number(user?.companyId);
  if (!user?.id || !companyId) throw new ForbiddenException("Usuário sem empresa");
  if (user.role === "visitante") throw new ForbiddenException("Acesso não permitido");
  return { userId: Number(user.id), companyId };
}

@Controller("producao-propria/repasses")
@UseGuards(JwtAuthGuard)
export class RepasseController {
  constructor(private readonly repasses: RepasseService) {}

  @Get()
  resumo(@Req() req: any, @Query("from") from?: string, @Query("to") to?: string) {
    const valid = (d?: string) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined);
    return this.repasses.resumo(lojista(req).companyId, valid(from), valid(to));
  }

  @Post()
  registrar(@Req() req: any, @Body() body: NovoRepasse) {
    const { companyId, userId } = lojista(req);
    return this.repasses.registrar(companyId, userId, body);
  }

  @Post("quitar")
  repassarTudo(@Req() req: any, @Body() body: { linhas?: string[]; data: string; observacao?: string }) {
    const { companyId, userId } = lojista(req);
    return this.repasses.repassarTudo(companyId, userId, body);
  }

  @Post(":id/cancelar")
  cancelar(@Req() req: any, @Param("id", ParseIntPipe) id: number, @Body("motivo") motivo?: string) {
    const { companyId, userId } = lojista(req);
    return this.repasses.cancelar(companyId, userId, id, motivo);
  }
}
