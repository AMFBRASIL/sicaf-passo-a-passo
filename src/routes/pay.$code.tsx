import { createFileRoute } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ShieldCheck,
  Receipt,
  Download,
  Copy,
  CheckCircle2,
  AlertTriangle,
  Building2,
  CalendarClock,
  Lock,
  QrCode,
  FileText,
  Mail,
  Phone,
  HelpCircle,
  Clock,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import {
  fetchPublicPayGate,
  gerarBoletoPublicPay,
  gerarPixPublicPay,
  regenerarCobrancaPublicPay,
  verifyPublicPayAccess,
  type PublicPayGate,
  type PublicPayGuia,
  type PublicPayPage,
} from "@/lib/public-pay-api";
import { formatCnpjInput } from "@/lib/concorrencia-api";
import { buildWhatsAppSuporteUrl } from "@/lib/whatsapp-suporte";
import { WhatsappFloatingButton } from "@/components/whatsapp-floating-button";

function todayIsoLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDaysIsoLocal(days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatIsoDateBr(iso: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const [y, m, d] = iso.split("-");
  return `${d}/${m}/${y}`;
}

const PAY_DOC_STORAGE_PREFIX = "pay-doc-verified:";

function payDocStorageKey(code: string) {
  return `${PAY_DOC_STORAGE_PREFIX}${code}`;
}

/** Compatibilidade com sessão antiga que usava pay-cnpj-verified: */
function payLegacyCnpjStorageKey(code: string) {
  return `pay-cnpj-verified:${code}`;
}

function formatCpfInput(value: string): string {
  const digits = value.replace(/\D/g, "").slice(0, 11);
  if (digits.length <= 3) return digits;
  if (digits.length <= 6) return `${digits.slice(0, 3)}.${digits.slice(3)}`;
  if (digits.length <= 9) return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6)}`;
  return `${digits.slice(0, 3)}.${digits.slice(3, 6)}.${digits.slice(6, 9)}-${digits.slice(9)}`;
}

function formatDocumentoInput(value: string, tipo: "CPF" | "CNPJ"): string {
  return tipo === "CPF" ? formatCpfInput(value) : formatCnpjInput(value);
}

export const Route = createFileRoute("/pay/$code")({
  head: ({ params }) => ({
    meta: [
      { title: `Pagamento ${params.code?.toUpperCase()} — CADBRASIL` },
      {
        name: "description",
        content: "Acesso seguro às suas guias de pagamento CADBRASIL. Boleto, PIX e mais.",
      },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  component: PayPageRoute,
});

const fmtBRL = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

function statusBadge(s: PublicPayGuia["status"]) {
  if (s === "pago")
    return (
      <Badge className="gap-1 bg-emerald-100 text-emerald-700 hover:bg-emerald-100 border border-emerald-200">
        <CheckCircle2 className="h-3 w-3" /> Pago
      </Badge>
    );
  if (s === "vencido")
    return (
      <Badge className="gap-1 bg-red-100 text-red-700 hover:bg-red-100 border border-red-200">
        <AlertTriangle className="h-3 w-3" /> Vencido
      </Badge>
    );
  return (
    <Badge className="gap-1 bg-amber-100 text-amber-700 hover:bg-amber-100 border border-amber-200">
      <Clock className="h-3 w-3" /> Pendente
    </Badge>
  );
}

function PayPageRoute() {
  const { code } = Route.useParams();
  const [loadingGate, setLoadingGate] = useState(true);
  const [verifying, setVerifying] = useState(false);
  const [erro, setErro] = useState<string | null>(null);
  const [gate, setGate] = useState<PublicPayGate | null>(null);
  const [cobranca, setCobranca] = useState<PublicPayPage | null>(null);
  const [docInput, setDocInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [regenMeta, setRegenMeta] = useState<{
    regeneravel: boolean;
    tipoDocumento: "CPF" | "CNPJ";
    empresa?: PublicPayGate["empresa"];
    valor?: number;
    descricao?: string;
    message?: string;
  } | null>(null);

  const tipoDocumento: "CPF" | "CNPJ" = gate?.tipoDocumento || gate?.empresa?.tipoDocumento || "CNPJ";
  const expectedDigits = tipoDocumento === "CPF" ? 11 : 14;
  const docDigits = useMemo(() => docInput.replace(/\D/g, ""), [docInput]);

  const carregarPagamento = useCallback(
    async (documento: string, opts?: { silent?: boolean }) => {
      setVerifying(true);
      if (!opts?.silent) setAuthError(null);
      const res = await verifyPublicPayAccess(code, documento);
      setVerifying(false);
      if (!res.ok || !res.guias) {
        const msg = res.error || "Não foi possível validar o acesso";
        if (opts?.silent) {
          sessionStorage.removeItem(payDocStorageKey(code));
          sessionStorage.removeItem(payLegacyCnpjStorageKey(code));
        } else {
          setAuthError(msg);
        }
        return false;
      }
      const digits = documento.replace(/\D/g, "");
      sessionStorage.setItem(payDocStorageKey(code), digits);
      sessionStorage.setItem(payLegacyCnpjStorageKey(code), digits);
      setCobranca(res as PublicPayPage);
      setAuthError(null);
      setErro(null);
      setRegenMeta(null);
      return true;
    },
    [code],
  );

  useEffect(() => {
    let cancelled = false;
    setLoadingGate(true);
    setErro(null);
    setGate(null);
    setCobranca(null);
    setAuthError(null);
    setRegenMeta(null);

    void fetchPublicPayGate(code).then(async (res) => {
      if (cancelled) return;
      setLoadingGate(false);
      if (!res.ok || !res.codigo) {
        const tipo = (res.tipoDocumento || res.empresa?.tipoDocumento || "CNPJ") as "CPF" | "CNPJ";
        setErro(res.error || "Link inválido ou expirado");
        if (res.regeneravel) {
          setRegenMeta({
            regeneravel: true,
            tipoDocumento: tipo,
            empresa: res.empresa
              ? {
                  razao: res.empresa.razao || (tipo === "CPF" ? "Fornecedor" : "Empresa"),
                  cnpjMascarado: res.empresa.cnpjMascarado || "***",
                  documentoMascarado:
                    res.empresa.documentoMascarado || res.empresa.cnpjMascarado || "***",
                  tipoDocumento: tipo,
                }
              : undefined,
            valor: res.valor,
            descricao: res.descricao,
            message: res.message,
          });
        }
        return;
      }

      const tipo = (res.tipoDocumento || res.empresa?.tipoDocumento || "CNPJ") as "CPF" | "CNPJ";
      const expected = tipo === "CPF" ? 11 : 14;

      setGate({
        codigo: res.codigo,
        requiresCnpj: res.requiresCnpj !== false && tipo !== "CPF",
        requiresDocumento: res.requiresDocumento !== false,
        tipoDocumento: tipo,
        empresa: {
          razao: res.empresa?.razao || (tipo === "CPF" ? "Fornecedor" : "Empresa"),
          cnpjMascarado: res.empresa?.cnpjMascarado || "***",
          documentoMascarado: res.empresa?.documentoMascarado || res.empresa?.cnpjMascarado || "***",
          tipoDocumento: tipo,
        },
        message: res.message,
      });

      const savedDoc =
        sessionStorage.getItem(payDocStorageKey(code)) ||
        sessionStorage.getItem(payLegacyCnpjStorageKey(code));
      if (savedDoc && savedDoc.length === expected) {
        setDocInput(formatDocumentoInput(savedDoc, tipo));
        await carregarPagamento(savedDoc, { silent: true });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [code, carregarPagamento]);

  const confirmarDocumento = async () => {
    if (docDigits.length !== expectedDigits) {
      setAuthError(
        tipoDocumento === "CPF"
          ? "Informe o CPF completo (11 dígitos)."
          : "Informe o CNPJ completo da empresa (14 dígitos).",
      );
      return;
    }
    await carregarPagamento(docDigits);
  };

  if (loadingGate) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50">
        <div className="flex items-center gap-2 text-sm text-slate-600">
          <Loader2 className="h-5 w-5 animate-spin" /> Carregando...
        </div>
      </div>
    );
  }

  if (erro || !gate) {
    return (
      <LinkInvalido
        code={code}
        mensagem={erro || undefined}
        regeneravel={Boolean(regenMeta?.regeneravel)}
        tipoDocumento={regenMeta?.tipoDocumento || "CNPJ"}
        empresa={regenMeta?.empresa}
        valor={regenMeta?.valor}
        descricao={regenMeta?.descricao}
        hint={regenMeta?.message}
        onRegenerado={(page) => {
          setCobranca(page);
          setGate({
            codigo: page.codigo,
            requiresCnpj: page.empresa.tipoDocumento !== "CPF",
            requiresDocumento: true,
            tipoDocumento: page.empresa.tipoDocumento || "CNPJ",
            empresa: {
              razao: page.empresa.razao,
              cnpjMascarado: "***",
              documentoMascarado: "***",
              tipoDocumento: page.empresa.tipoDocumento || "CNPJ",
            },
          });
          setErro(null);
          setRegenMeta(null);
        }}
      />
    );
  }

  if (!cobranca) {
    return (
      <PayDocumentoAccessGate
        gate={gate}
        tipoDocumento={tipoDocumento}
        docInput={docInput}
        onDocChange={setDocInput}
        onConfirm={() => void confirmarDocumento()}
        verifying={verifying}
        authError={authError}
      />
    );
  }

  return (
    <PayPage
      cobranca={cobranca}
      code={code}
      documento={docDigits || sessionStorage.getItem(payDocStorageKey(code)) || ""}
      onAtualizar={setCobranca}
    />
  );
}

function PayDocumentoAccessGate({
  gate,
  tipoDocumento,
  docInput,
  onDocChange,
  onConfirm,
  verifying,
  authError,
}: {
  gate: PublicPayGate;
  tipoDocumento: "CPF" | "CNPJ";
  docInput: string;
  onDocChange: (v: string) => void;
  onConfirm: () => void;
  verifying: boolean;
  authError: string | null;
}) {
  const expectedDigits = tipoDocumento === "CPF" ? 11 : 14;
  const docLabel = tipoDocumento === "CPF" ? "CPF" : "CNPJ";
  const docMascarado = gate.empresa.documentoMascarado || gate.empresa.cnpjMascarado;
  const whatsappUrl = buildWhatsAppSuporteUrl(
    `Olá! Estou tentando acessar a página de pagamento CADBRASIL (${gate.codigo}) e preciso de ajuda.`,
  );

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-slate-50 via-white to-slate-100 px-4 py-10">
      <Card className="w-full max-w-md border-slate-200 shadow-lg">
        <CardHeader className="space-y-3 pb-2 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-slate-900 text-white">
            <Lock className="h-6 w-6" />
          </div>
          <div>
            <CardTitle className="text-lg">Acesso seguro ao pagamento</CardTitle>
            <p className="mt-2 text-sm text-muted-foreground">
              {gate.message ||
                (tipoDocumento === "CPF"
                  ? "Informe o CPF cadastrado para visualizar as guias de pagamento."
                  : "Informe o CNPJ da empresa para visualizar as guias de pagamento.")}
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="rounded-lg border bg-slate-50/80 p-3 text-sm">
            <p className="font-semibold text-slate-900">{gate.empresa.razao}</p>
            <p className="mt-1 text-xs text-slate-500">
              {docLabel} cadastrado: <span className="font-mono">{docMascarado}</span>
            </p>
            <p className="mt-1 text-xs text-slate-500">Cobrança #{gate.codigo}</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="pay-documento">
              {tipoDocumento === "CPF" ? "CPF do fornecedor" : "CNPJ da empresa"}
            </Label>
            <Input
              id="pay-documento"
              inputMode="numeric"
              autoComplete="off"
              placeholder={tipoDocumento === "CPF" ? "000.000.000-00" : "00.000.000/0000-00"}
              value={docInput}
              onChange={(e) => onDocChange(formatDocumentoInput(e.target.value, tipoDocumento))}
              onKeyDown={(e) => {
                if (e.key === "Enter") onConfirm();
              }}
              disabled={verifying}
              className="font-mono"
            />
            {authError ? (
              <p className="flex items-start gap-1.5 text-xs text-red-600">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {authError}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                Por segurança, apenas o titular da cobrança pode acessar boleto e PIX.
              </p>
            )}
          </div>

          <Button
            className="w-full gap-2"
            onClick={onConfirm}
            disabled={verifying || docInput.replace(/\D/g, "").length < expectedDigits}
          >
            {verifying ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
            {verifying ? "Validando..." : "Acessar pagamento"}
          </Button>

          <p className="text-center text-[11px] text-muted-foreground">
            Dúvidas?{" "}
            <a href={whatsappUrl} target="_blank" rel="noopener noreferrer" className="text-emerald-700 hover:underline">
              Fale com o suporte CADBRASIL
            </a>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function PayPage({
  cobranca,
  code,
  documento,
  onAtualizar,
}: {
  cobranca: PublicPayPage;
  code: string;
  documento: string;
  onAtualizar: (page: PublicPayPage) => void;
}) {
  const guiasAbertas = cobranca.guias.filter((g) => g.status !== "pago");
  const quitado = cobranca.quitado || (cobranca.guias.length > 0 && guiasAbertas.length === 0);
  const [selecionadas, setSelecionadas] = useState<string[]>([]);
  const [gerandoPix, setGerandoPix] = useState(false);
  const [gerandoBoleto, setGerandoBoleto] = useState(false);
  const [regenOpen, setRegenOpen] = useState(false);
  const [regenDate, setRegenDate] = useState(addDaysIsoLocal(3));
  const [regenSubmitting, setRegenSubmitting] = useState(false);
  const [regenError, setRegenError] = useState<string | null>(null);

  useEffect(() => {
    const focus = cobranca.focusGuiaId;
    const abertas = cobranca.guias.filter((g) => g.status !== "pago").map((g) => g.id);
    // Seleciona só a guia do link (ou a próxima em aberto) — evita marcar 12x manutenção de uma vez.
    if (focus && abertas.includes(focus)) {
      setSelecionadas([focus]);
    } else if (abertas.length) {
      setSelecionadas([abertas[0]]);
    } else {
      setSelecionadas([]);
    }
  }, [cobranca.focusGuiaId, cobranca.guias]);

  const guiasPorGrupo = useMemo(() => {
    const resolveKey = (g: PublicPayGuia) => {
      if (g.tipoKey) return g.tipoKey;
      const t = String(g.tipo || "").toLowerCase();
      if (t.includes("sicaf")) return "sicaf";
      if (t.includes("manut")) return "manutencao";
      return "outros";
    };
    const groups: { key: string; title: string; items: PublicPayGuia[] }[] = [
      { key: "sicaf", title: "Taxa SICAF (anual)", items: [] },
      { key: "manutencao", title: "Manutenção mensal", items: [] },
      { key: "outros", title: "Outras cobranças", items: [] },
    ];
    for (const g of cobranca.guias) {
      const key = resolveKey(g);
      const grupo = groups.find((x) => x.key === key) || groups[2];
      grupo.items.push(g);
    }
    return groups.filter((g) => g.items.length > 0);
  }, [cobranca.guias]);

  const [metodo, setMetodo] = useState<"pix" | "boleto">(() => {
    if (cobranca.pagamento.pixCopiaCola) return "pix";
    if (cobranca.pagamento.linhaDigitavel || cobranca.pagamento.linkPdf) return "boleto";
    return "pix";
  });

  const guiasSelecionadas = useMemo(
    () => cobranca.guias.filter((g) => selecionadas.includes(g.id)),
    [cobranca.guias, selecionadas],
  );

  const total = guiasSelecionadas.reduce((acc, g) => acc + g.valor, 0);

  const pixAtivo =
    guiasSelecionadas.find((g) => g.pixCopiaCola)?.pixCopiaCola ||
    cobranca.pagamento.pixCopiaCola;
  const pixQr =
    guiasSelecionadas.find((g) => g.pixQrImage)?.pixQrImage || cobranca.pagamento.pixQrImage;
  const linhaDigitavel =
    guiasSelecionadas.find((g) => g.linhaDigitavel)?.linhaDigitavel ||
    cobranca.pagamento.linhaDigitavel;
  const linkPdf =
    guiasSelecionadas.find((g) => g.linkPdf)?.linkPdf || cobranca.pagamento.linkPdf;
  const linkBoleto =
    guiasSelecionadas.find((g) => g.linkBoleto)?.linkBoleto || cobranca.pagamento.linkBoleto;

  const toggleGuia = (id: string) => {
    setSelecionadas((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const guiaParaPix =
    guiasSelecionadas.find((g) => g.status !== "pago")?.id ||
    guiasAbertas[0]?.id ||
    cobranca.focusGuiaId;

  const gerarPix = async () => {
    if (!documento) {
      toast.error("Sessão expirada. Recarregue a página e informe o documento novamente.");
      return;
    }
    setGerandoPix(true);
    const res = await gerarPixPublicPay(code, documento, guiaParaPix);
    setGerandoPix(false);
    if (!res.ok || !res.guias) {
      toast.error(res.error || "Não foi possível gerar o PIX agora. Fale com a equipe CADBRASIL.");
      return;
    }
    onAtualizar(res as PublicPayPage);
    setMetodo("pix");
    toast.success("PIX gerado! Escaneie o QR Code ou copie o código.");
  };

  const gerarBoleto = async () => {
    if (!documento) {
      toast.error("Sessão expirada. Recarregue a página e informe o documento novamente.");
      return;
    }
    setGerandoBoleto(true);
    const res = await gerarBoletoPublicPay(code, documento, guiaParaPix);
    setGerandoBoleto(false);
    if (!res.ok || !res.guias) {
      toast.error(res.error || "Não foi possível gerar o boleto agora. Fale com a equipe CADBRASIL.");
      return;
    }
    onAtualizar(res as PublicPayPage);
    setMetodo("boleto");
    toast.success("Boleto gerado! Copie a linha digitável ou baixe o PDF.");
  };

  const guiaVencidaSelecionada = guiasSelecionadas.some((g) => g.status === "vencido");

  const regenerarComData = async () => {
    if (!documento) {
      toast.error("Sessão expirada. Recarregue a página e informe o documento novamente.");
      return;
    }
    const minDate = todayIsoLocal();
    const maxDate = addDaysIsoLocal(60);
    setRegenError(null);
    if (!regenDate || regenDate < minDate) {
      setRegenError("Escolha uma data de vencimento a partir de hoje.");
      return;
    }
    if (regenDate > maxDate) {
      setRegenError("A data de vencimento deve ser em até 60 dias.");
      return;
    }
    setRegenSubmitting(true);
    try {
      const res = await regenerarCobrancaPublicPay(code, documento, regenDate);
      if (!res.ok || !res.guias) {
        setRegenError(res.error || "Não foi possível gerar o novo pagamento.");
        return;
      }
      onAtualizar(res as PublicPayPage);
      setMetodo("boleto");
      setRegenOpen(false);
      toast.success("Novo boleto gerado com a data escolhida.");
    } catch (e) {
      setRegenError(e instanceof Error ? e.message : "Erro ao gerar novo pagamento");
    } finally {
      setRegenSubmitting(false);
    }
  };

  const copy = (txt: string, label: string) => {
    void navigator.clipboard.writeText(txt);
    toast.success(`${label} copiado!`);
  };

  const diasRestantes = Math.max(
    0,
    Math.ceil((new Date(cobranca.expiraEm).getTime() - Date.now()) / (1000 * 60 * 60 * 24)),
  );

  const whatsappUrl = buildWhatsAppSuporteUrl(
    `Olá! Estou na página de pagamento CADBRASIL (${cobranca.codigo}) e preciso de ajuda para regularizar ${cobranca.empresa.razao}.`,
  );

  if (quitado) {
    return <PayPagoLayout cobranca={cobranca} whatsappUrl={whatsappUrl} />;
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-white to-slate-100">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-9 w-9 items-center justify-center rounded-md bg-slate-900 text-white">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div className="leading-tight">
              <p className="text-sm font-bold tracking-tight text-slate-900">
                CADBRASIL <span className="font-semibold text-slate-500">| Oficial</span>
              </p>
              <p className="text-[11px] text-slate-500">Portal seguro de pagamento</p>
            </div>
          </div>
          <div className="hidden items-center gap-2 text-xs text-slate-500 sm:flex">
            <Lock className="h-3.5 w-3.5" />
            Conexão criptografada · SSL
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-6">
        {guiaVencidaSelecionada ? (
          <div className="mb-5 flex flex-col gap-3 rounded-2xl border border-rose-200 bg-rose-50/80 p-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p className="text-sm font-semibold text-rose-800">Boleto vencido ou expirado</p>
              <p className="text-xs text-rose-700/90">
                Gere um novo pagamento escolhendo a data em que deseja quitar.
              </p>
            </div>
            <Button className="gap-2 shrink-0" onClick={() => setRegenOpen(true)}>
              <RefreshCw className="h-4 w-4" />
              Gerar Novo Pagamento
            </Button>
          </div>
        ) : null}

        <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
              Cobrança #{cobranca.codigo}
            </p>
            <h1 className="mt-1 text-2xl font-bold text-slate-900">
              Olá, {cobranca.cliente.nomeMascarado.split(" ")[0]}. Você tem guias em aberto.
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Selecione as guias que deseja pagar e escolha PIX ou boleto.
            </p>
          </div>
          <Badge variant="outline" className="gap-1 border-amber-300 bg-amber-50 text-amber-700">
            <CalendarClock className="h-3.5 w-3.5" />
            Link válido por mais {diasRestantes} dias
          </Badge>
        </div>

        <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
          <div className="space-y-5">
            <Card className="border-slate-200 shadow-sm">
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold text-slate-700">
                  <Building2 className="h-4 w-4 text-slate-500" />
                  Empresa vinculada
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <div className="flex items-center justify-between rounded-md border border-slate-200 bg-slate-50/60 px-4 py-3">
                  <div>
                    <p className="text-sm font-semibold text-slate-900">{cobranca.empresa.razao}</p>
                    <p className="text-xs text-slate-500">
                      {(cobranca.empresa.tipoDocumento ||
                        (String(cobranca.empresa.documento || cobranca.empresa.cnpj || "").replace(/\D/g, "").length === 11
                          ? "CPF"
                          : "CNPJ"))}{" "}
                      {cobranca.empresa.documento || cobranca.empresa.cnpj}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-500">Responsável</p>
                    <p className="text-sm font-medium text-slate-700">{cobranca.cliente.nomeMascarado}</p>
                  </div>
                </div>
              </CardContent>
            </Card>

            <Card className="border-slate-200 shadow-sm">
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold text-slate-700">
                  <Receipt className="h-4 w-4 text-slate-500" />
                  Guias de pagamento ({cobranca.guias.length})
                </CardTitle>
                {(cobranca.resumo.qtdManutencao || 0) > 0 && (
                  <p className="text-xs font-normal text-slate-500">
                    Inclui taxa anual SICAF e mensalidades de manutenção nesta mesma página.
                  </p>
                )}
              </CardHeader>
              <CardContent className="space-y-4 pt-0">
                {guiasPorGrupo.map((grupo) => (
                  <div key={grupo.key}>
                    <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      {grupo.title} ({grupo.items.length})
                    </p>
                    <div className="divide-y divide-slate-200 rounded-md border border-slate-200 bg-white">
                      {grupo.items.map((g) => {
                        const checked = selecionadas.includes(g.id);
                        const disabled = g.status === "pago";
                        return (
                          <label
                            key={g.id}
                            className={`flex cursor-pointer items-center gap-3 px-4 py-3 transition hover:bg-slate-50 ${disabled ? "opacity-60" : ""}`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={disabled}
                              onChange={() => toggleGuia(g.id)}
                              className="h-4 w-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-sm font-semibold text-slate-900">{g.tipo}</span>
                                <span className="text-xs text-slate-500">· {g.descricao}</span>
                                {statusBadge(g.status)}
                              </div>
                              <p className="mt-0.5 text-xs text-slate-500">
                                Competência {g.competencia} · Vencimento {g.vencimento}
                              </p>
                            </div>
                            <p className="text-sm font-semibold tabular-nums text-slate-900">
                              {fmtBRL(g.valor)}
                            </p>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card className="border-slate-200 shadow-sm">
              <CardHeader className="pb-3">
                <CardTitle className="text-sm font-semibold text-slate-700">Forma de pagamento</CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <Tabs value={metodo} onValueChange={(v) => setMetodo(v as "pix" | "boleto")}>
                  <TabsList>
                    <TabsTrigger value="pix" className="gap-2" disabled={!pixAtivo && !guiaParaPix}>
                      <QrCode className="h-4 w-4" /> PIX
                    </TabsTrigger>
                    <TabsTrigger value="boleto" className="gap-2" disabled={!guiaParaPix}>
                      <FileText className="h-4 w-4" /> Boleto
                    </TabsTrigger>
                  </TabsList>

                  <TabsContent value="pix" className="mt-4">
                    {pixAtivo ? (
                      <div className="grid gap-4 sm:grid-cols-[180px_1fr]">
                        {pixQr ? (
                          <div className="flex items-center justify-center rounded-md border border-slate-200 bg-white p-4">
                            <img src={pixQr} alt="QR Code PIX" className="h-40 w-40 object-contain" />
                          </div>
                        ) : (
                          <div className="flex h-40 items-center justify-center rounded-md border border-dashed border-slate-200 bg-slate-50 text-xs text-slate-500">
                            Use o PIX Copia e Cola
                          </div>
                        )}
                        <div className="space-y-3">
                          <p className="text-sm text-slate-600">
                            Escaneie o QR Code no app do seu banco ou use o PIX Copia e Cola abaixo.
                          </p>
                          <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
                            <p className="break-all font-mono text-[11px] leading-relaxed text-slate-700">
                              {pixAtivo}
                            </p>
                          </div>
                          <Button onClick={() => copy(pixAtivo, "PIX Copia e Cola")} className="w-full sm:w-auto">
                            <Copy className="mr-2 h-4 w-4" /> Copiar PIX
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-3 py-2">
                        <p className="text-sm text-slate-600">
                          Esta cobrança foi emitida como boleto. Gere o QR Code PIX agora para pagar
                          na hora — o boleto continua válido.
                        </p>
                        <Button onClick={() => void gerarPix()} disabled={gerandoPix || !guiaParaPix}>
                          {gerandoPix ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <QrCode className="mr-2 h-4 w-4" />
                          )}
                          {gerandoPix ? "Gerando PIX..." : "Gerar PIX"}
                        </Button>
                      </div>
                    )}
                  </TabsContent>

                  <TabsContent value="boleto" className="mt-4 space-y-3">
                    {linhaDigitavel || linkPdf || linkBoleto ? (
                      <>
                        {linhaDigitavel ? (
                          <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
                            <p className="text-xs font-medium uppercase tracking-wider text-slate-500">
                              Linha digitável
                            </p>
                            <p className="mt-1 font-mono text-sm text-slate-800">{linhaDigitavel}</p>
                          </div>
                        ) : null}
                        <div className="flex flex-wrap gap-2">
                          {linhaDigitavel && (
                            <Button onClick={() => copy(linhaDigitavel, "Linha digitável")}>
                              <Copy className="mr-2 h-4 w-4" /> Copiar código
                            </Button>
                          )}
                          {(linkPdf || linkBoleto) && (
                            <Button variant="outline" asChild>
                              <a
                                href={linkPdf || linkBoleto || "#"}
                                target="_blank"
                                rel="noopener noreferrer"
                              >
                                <Download className="mr-2 h-4 w-4" /> Baixar boleto
                              </a>
                            </Button>
                          )}
                        </div>
                      </>
                    ) : (
                      <div className="space-y-3 py-2">
                        <p className="text-sm text-slate-600">
                          Esta guia ainda não tem boleto emitido. Gere agora para pagar no banco —
                          o PIX continua disponível na outra aba.
                        </p>
                        <Button
                          onClick={() => void gerarBoleto()}
                          disabled={gerandoBoleto || !guiaParaPix}
                        >
                          {gerandoBoleto ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <FileText className="mr-2 h-4 w-4" />
                          )}
                          {gerandoBoleto ? "Gerando boleto..." : "Gerar boleto"}
                        </Button>
                      </div>
                    )}
                  </TabsContent>
                </Tabs>
              </CardContent>
            </Card>
          </div>

          <aside className="space-y-5">
            <Card className="border-slate-200 shadow-sm lg:sticky lg:top-6">
              <CardHeader className="pb-3">
                <CardTitle className="text-sm font-semibold text-slate-700">Resumo do pagamento</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3 pt-0">
                <div className="space-y-2">
                  {guiasSelecionadas.map((g) => (
                    <div key={g.id} className="flex items-center justify-between text-sm">
                      <span className="text-slate-600">
                        {g.tipo} · {g.competencia}
                      </span>
                      <span className="font-medium tabular-nums text-slate-900">{fmtBRL(g.valor)}</span>
                    </div>
                  ))}
                  {guiasSelecionadas.length === 0 && (
                    <p className="text-sm text-slate-500">Nenhuma guia selecionada.</p>
                  )}
                </div>
                <Separator />
                <div className="flex items-center justify-between">
                  <span className="text-sm text-slate-600">Total selecionado</span>
                  <span className="text-xl font-bold tabular-nums text-slate-900">{fmtBRL(total)}</span>
                </div>
                {cobranca.resumo.qtdVencidas > 0 && (
                  <p className="text-xs text-rose-600">
                    {cobranca.resumo.qtdVencidas} guia(s) vencida(s) — regularize o quanto antes.
                  </p>
                )}
                <p className="text-center text-[11px] text-slate-500">
                  Ambiente seguro · Dados protegidos por criptografia
                </p>
              </CardContent>
            </Card>

            <Card className="border-slate-200 bg-slate-50/60 shadow-sm">
              <CardContent className="space-y-2 p-4">
                <p className="flex items-center gap-2 text-sm font-semibold text-slate-700">
                  <HelpCircle className="h-4 w-4 text-slate-500" /> Precisa de ajuda?
                </p>
                <a
                  href={whatsappUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-2 text-sm text-emerald-700 hover:text-emerald-900"
                >
                  <Phone className="h-4 w-4" /> WhatsApp (11) 2122-0202
                </a>
                <a
                  href="mailto:documentos@fornecedordigital.com.br"
                  className="flex items-center gap-2 text-sm text-slate-600 hover:text-slate-900"
                >
                  <Mail className="h-4 w-4" /> documentos@fornecedordigital.com.br
                </a>
              </CardContent>
            </Card>
          </aside>
        </div>

        <footer className="mt-10 border-t border-slate-200 pt-4 text-center text-xs text-slate-500">
          © {new Date().getFullYear()} CADBRASIL | Oficial · Sistema operacional para fornecedores do governo
        </footer>
      </main>

      <Dialog open={regenOpen} onOpenChange={(v) => !regenSubmitting && setRegenOpen(v)}>
        <DialogContent className="max-w-md gap-0 overflow-hidden border-0 p-0 sm:rounded-2xl">
          <div className="bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 px-6 pb-5 pt-6 text-white">
            <DialogHeader className="space-y-2 text-left">
              <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-xl bg-white/10 backdrop-blur">
                <CalendarClock className="h-5 w-5 text-emerald-300" />
              </div>
              <DialogTitle className="text-lg text-white">Gerar Novo Pagamento</DialogTitle>
              <DialogDescription className="text-slate-300">
                Escolha a nova data de vencimento do boleto para {cobranca.empresa.razao}.
              </DialogDescription>
            </DialogHeader>
          </div>
          <div className="space-y-4 px-6 py-5">
            <div className="space-y-2">
              <Label htmlFor="pay-regen-venc">Data de vencimento</Label>
              <Input
                id="pay-regen-venc"
                type="date"
                min={todayIsoLocal()}
                max={addDaysIsoLocal(60)}
                value={regenDate}
                onChange={(e) => setRegenDate(e.target.value)}
                disabled={regenSubmitting}
                className="font-semibold"
              />
              <p className="text-xs text-slate-500">
                Vencimento em{" "}
                <span className="font-medium text-slate-700">{formatIsoDateBr(regenDate)}</span>
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                {[
                  { label: "Hoje", value: todayIsoLocal() },
                  { label: "+3 dias", value: addDaysIsoLocal(3) },
                  { label: "+7 dias", value: addDaysIsoLocal(7) },
                  { label: "+15 dias", value: addDaysIsoLocal(15) },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    disabled={regenSubmitting}
                    onClick={() => setRegenDate(opt.value)}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                      regenDate === opt.value
                        ? "border-slate-900 bg-slate-900 text-white"
                        : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
            {regenError ? (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
                {regenError}
              </div>
            ) : null}
          </div>
          <DialogFooter className="gap-2 border-t border-slate-100 bg-slate-50/80 px-6 py-4 sm:space-x-0">
            <Button variant="outline" disabled={regenSubmitting} onClick={() => setRegenOpen(false)}>
              Cancelar
            </Button>
            <Button className="gap-2" disabled={regenSubmitting} onClick={() => void regenerarComData()}>
              {regenSubmitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {regenSubmitting ? "Gerando..." : "Confirmar e gerar boleto"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <WhatsappFloatingButton href={whatsappUrl} />
    </div>
  );
}

function PayPagoLayout({
  cobranca,
  whatsappUrl,
}: {
  cobranca: PublicPayPage;
  whatsappUrl: string;
}) {
  const guias = cobranca.guias;
  const totalPago = guias.reduce((acc, g) => acc + g.valor, 0);
  const dataPagamento = guias.find((g) => g.dataPagamento)?.dataPagamento;

  return (
    <div className="min-h-screen bg-gradient-to-br from-emerald-50 via-white to-slate-100">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-3xl items-center justify-between px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-9 w-9 items-center justify-center rounded-md bg-slate-900 text-white">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div className="leading-tight">
              <p className="text-sm font-bold tracking-tight text-slate-900">
                CADBRASIL <span className="font-semibold text-slate-500">| Oficial</span>
              </p>
              <p className="text-[11px] text-slate-500">Portal seguro de pagamento</p>
            </div>
          </div>
          <div className="hidden items-center gap-2 text-xs text-slate-500 sm:flex">
            <Lock className="h-3.5 w-3.5" />
            Conexão criptografada · SSL
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-10">
        <Card className="border-emerald-200 shadow-sm">
          <CardContent className="space-y-6 p-8">
            <div className="text-center">
              <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-emerald-100 text-emerald-600">
                <CheckCircle2 className="h-9 w-9" />
              </div>
              <h1 className="mt-4 text-2xl font-bold text-slate-900">Fatura paga</h1>
              <p className="mt-2 text-sm text-slate-600">
                Recebemos o pagamento desta cobrança. Não é necessário fazer mais nada.
              </p>
              {dataPagamento ? (
                <p className="mt-1 text-sm font-medium text-emerald-700">
                  Pagamento confirmado em {dataPagamento}
                </p>
              ) : null}
            </div>

            <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-4">
              <p className="text-sm font-semibold text-slate-900">{cobranca.empresa.razao}</p>
              <p className="text-xs text-slate-500">
                {cobranca.empresa.tipoDocumento || "CNPJ"}{" "}
                {cobranca.empresa.documento || cobranca.empresa.cnpj}
              </p>
              <p className="mt-1 text-xs text-slate-500">Cobrança #{cobranca.codigo}</p>
            </div>

            <div className="space-y-2">
              {guias.map((g) => (
                <div
                  key={g.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-200 bg-emerald-50/60 px-4 py-3"
                >
                  <div>
                    <p className="text-sm font-medium text-slate-900">{g.descricao}</p>
                    <p className="text-xs text-slate-500">
                      {g.tipo} · {g.competencia}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-sm font-semibold tabular-nums text-slate-900">
                      {fmtBRL(g.valor)}
                    </span>
                    <Badge className="gap-1 border border-emerald-200 bg-emerald-100 text-emerald-700 hover:bg-emerald-100">
                      <CheckCircle2 className="h-3 w-3" /> Pago
                    </Badge>
                  </div>
                </div>
              ))}
            </div>

            <Separator />

            <div className="flex items-center justify-between">
              <span className="text-sm text-slate-600">Total pago</span>
              <span className="text-xl font-bold tabular-nums text-emerald-700">
                {fmtBRL(totalPago)}
              </span>
            </div>

            <p className="text-center text-xs text-slate-500">
              Precisa do comprovante ou de uma segunda via?{" "}
              <a
                href={whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="text-emerald-700 hover:underline"
              >
                Fale com a equipe CADBRASIL
              </a>
            </p>
          </CardContent>
        </Card>

        <footer className="mt-10 border-t border-slate-200 pt-4 text-center text-xs text-slate-500">
          © {new Date().getFullYear()} CADBRASIL | Oficial · Sistema operacional para fornecedores do
          governo
        </footer>
      </main>

      <WhatsappFloatingButton href={whatsappUrl} />
    </div>
  );
}

function LinkInvalido({
  code,
  mensagem,
  regeneravel,
  tipoDocumento = "CNPJ",
  empresa,
  valor,
  descricao,
  hint,
  onRegenerado,
}: {
  code: string;
  mensagem?: string;
  regeneravel?: boolean;
  tipoDocumento?: "CPF" | "CNPJ";
  empresa?: PublicPayGate["empresa"];
  valor?: number;
  descricao?: string;
  hint?: string;
  onRegenerado?: (page: PublicPayPage) => void;
}) {
  const [open, setOpen] = useState(false);
  const [docInput, setDocInput] = useState("");
  const [dataVencimento, setDataVencimento] = useState(addDaysIsoLocal(3));
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const expectedDigits = tipoDocumento === "CPF" ? 11 : 14;
  const docLabel = tipoDocumento === "CPF" ? "CPF" : "CNPJ";
  const docDigits = docInput.replace(/\D/g, "");
  const minDate = todayIsoLocal();
  const maxDate = addDaysIsoLocal(60);

  const whatsappUrl = buildWhatsAppSuporteUrl(
    `Olá! Estou na página de pagamento CADBRASIL (${code}) e preciso de ajuda com minha cobrança.`,
  );

  const gerarNovo = async () => {
    setFormError(null);
    if (docDigits.length !== expectedDigits) {
      setFormError(
        tipoDocumento === "CPF"
          ? "Informe o CPF completo (11 dígitos)."
          : "Informe o CNPJ completo da empresa (14 dígitos).",
      );
      return;
    }
    if (!dataVencimento || dataVencimento < minDate) {
      setFormError("Escolha uma data de vencimento a partir de hoje.");
      return;
    }
    if (dataVencimento > maxDate) {
      setFormError("A data de vencimento deve ser em até 60 dias.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await regenerarCobrancaPublicPay(code, docDigits, dataVencimento);
      if (!res.ok || !res.guias) {
        setFormError(res.error || "Não foi possível gerar o novo pagamento.");
        return;
      }
      sessionStorage.setItem(payDocStorageKey(code), docDigits);
      sessionStorage.setItem(payLegacyCnpjStorageKey(code), docDigits);
      toast.success("Novo boleto gerado com sucesso");
      setOpen(false);
      onRegenerado?.(res as PublicPayPage);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Erro ao gerar novo pagamento");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-slate-50 via-white to-rose-50/40 px-4 py-10">
      <Card className="w-full max-w-md border-slate-200/80 shadow-lg shadow-slate-200/50">
        <CardContent className="space-y-4 p-8 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-rose-100 text-rose-600 ring-8 ring-rose-50">
            <AlertTriangle className="h-7 w-7" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-bold tracking-tight text-slate-900">
              Link inválido ou expirado
            </h1>
            <p className="text-sm leading-relaxed text-slate-600">
              {hint ||
                mensagem ||
                "Este link de pagamento não existe, já foi quitado ou não está mais disponível."}
            </p>
          </div>

          {regeneravel && empresa ? (
            <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-3 text-left text-sm">
              <p className="font-semibold text-slate-900">{empresa.razao}</p>
              <p className="mt-1 text-xs text-slate-500">
                {docLabel}: <span className="font-mono">{empresa.documentoMascarado || empresa.cnpjMascarado}</span>
              </p>
              {descricao ? <p className="mt-1 text-xs text-slate-500">{descricao}</p> : null}
              {typeof valor === "number" && valor > 0 ? (
                <p className="mt-1 text-sm font-semibold tabular-nums text-slate-800">{fmtBRL(valor)}</p>
              ) : null}
              <p className="mt-1 text-[11px] uppercase tracking-wide text-slate-400">Cobrança #{code}</p>
            </div>
          ) : null}

          {regeneravel ? (
            <div className="space-y-2 pt-1">
              <Button className="w-full gap-2" size="lg" onClick={() => setOpen(true)}>
                <RefreshCw className="h-4 w-4" />
                Gerar Novo Pagamento
              </Button>
              <p className="text-xs text-slate-500">
                Escolha uma nova data de vencimento e emita o boleto na hora.
              </p>
            </div>
          ) : (
            <p className="pt-1 text-xs text-slate-500">
              Entre em contato com a equipe CADBRASIL pelo WhatsApp (11) 2122-0202.
            </p>
          )}
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={(v) => !submitting && setOpen(v)}>
        <DialogContent className="max-w-md gap-0 overflow-hidden border-0 p-0 sm:rounded-2xl">
          <div className="bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 px-6 pb-5 pt-6 text-white">
            <DialogHeader className="space-y-2 text-left">
              <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-xl bg-white/10 backdrop-blur">
                <CalendarClock className="h-5 w-5 text-emerald-300" />
              </div>
              <DialogTitle className="text-lg text-white">Gerar Novo Pagamento</DialogTitle>
              <DialogDescription className="text-slate-300">
                Confirme o {docLabel} e escolha até quando o boleto poderá ser pago.
              </DialogDescription>
            </DialogHeader>
          </div>

          <div className="space-y-4 px-6 py-5">
            {empresa ? (
              <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2.5 text-sm">
                <p className="font-medium text-slate-900">{empresa.razao}</p>
                {typeof valor === "number" && valor > 0 ? (
                  <p className="mt-0.5 text-xs text-slate-500">
                    Valor: <span className="font-semibold tabular-nums text-slate-800">{fmtBRL(valor)}</span>
                  </p>
                ) : null}
              </div>
            ) : null}

            <div className="space-y-2">
              <Label htmlFor="regen-doc">{docLabel} cadastrado</Label>
              <Input
                id="regen-doc"
                inputMode="numeric"
                autoComplete="off"
                placeholder={tipoDocumento === "CPF" ? "000.000.000-00" : "00.000.000/0000-00"}
                value={docInput}
                onChange={(e) => setDocInput(formatDocumentoInput(e.target.value, tipoDocumento))}
                disabled={submitting}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="regen-venc">Data de vencimento do boleto</Label>
              <Input
                id="regen-venc"
                type="date"
                min={minDate}
                max={maxDate}
                value={dataVencimento}
                onChange={(e) => setDataVencimento(e.target.value)}
                disabled={submitting}
                className="font-semibold"
              />
              <p className="text-xs text-slate-500">
                Vencimento em <span className="font-medium text-slate-700">{formatIsoDateBr(dataVencimento)}</span>
                {" · "}permitido até {formatIsoDateBr(maxDate)}.
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                {[
                  { label: "Hoje", value: minDate },
                  { label: "+3 dias", value: addDaysIsoLocal(3) },
                  { label: "+7 dias", value: addDaysIsoLocal(7) },
                  { label: "+15 dias", value: addDaysIsoLocal(15) },
                ].map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    disabled={submitting}
                    onClick={() => setDataVencimento(opt.value)}
                    className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                      dataVencimento === opt.value
                        ? "border-slate-900 bg-slate-900 text-white"
                        : "border-slate-200 bg-white text-slate-600 hover:border-slate-300 hover:bg-slate-50"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {formError ? (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
                {formError}
              </div>
            ) : null}
          </div>

          <DialogFooter className="gap-2 border-t border-slate-100 bg-slate-50/80 px-6 py-4 sm:space-x-0">
            <Button variant="outline" disabled={submitting} onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button className="gap-2" disabled={submitting} onClick={() => void gerarNovo()}>
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {submitting ? "Gerando..." : "Confirmar e gerar boleto"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <WhatsappFloatingButton href={whatsappUrl} />
    </div>
  );
}
