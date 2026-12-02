import { NextResponse } from "next/server";
import { getSicafAgentModule } from "@/modules/sicaf-assistant/legacy-bridge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type CobrancaTaxaService = {
  getPublicPayGate: (
    code: string,
  ) => Promise<{ ok: boolean; error?: string; regeneravel?: boolean }>;
};

export async function GET(
  _request: Request,
  context: { params: Promise<{ code: string }> },
) {
  try {
    const { code } = await context.params;
    const svc = await getSicafAgentModule<CobrancaTaxaService>("services/cobranca-taxa.service");
    const result = await svc.getPublicPayGate(code);
    const status = result.ok || result.regeneravel ? 200 : 404;
    return NextResponse.json(result, { status });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Erro ao carregar link de pagamento";
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
