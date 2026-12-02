/**
 * Cobrança de taxa SICAF pendente — listagem admin, envio de e-mail e histórico.
 */
const { getDb } = require('../database/connection');
const { sendCobrancaTaxaEmail } = require('./cobranca-taxa-email.service');
const { getPublicPayBaseUrl } = require('../utils/pay-link.util');
const {
  derivePagamentoSicafResumo,
  isClienteElegivelCobrancaSicaf,
  isClienteBloqueadoCobranca,
  TAXA_SICAF_PAGA_WHERE,
} = require('../utils/sicaf-pagamento-resumo');

const TAXA_ABERTA_STATUSES = [
  'Pendente', 'pendente', 'Aguardando', 'aguardando', 'Gerado', 'gerado',
  'Vencido', 'vencido', 'Atrasado', 'atrasado',
];

const PAGAMENTO_PENDENTE_STATUSES = [
  'pendente', 'aguardando', 'aberto', 'gerado', 'vencido', 'atrasado',
  'Pendente', 'Aguardando', 'Aberto', 'Gerado', 'Vencido', 'Atrasado',
];

const PAY_CODE_RE = /^(t|p|c)-(\d+)$/i;

/**
 * Somente clientes Ativo/Pendente entram na linha de cobrança.
 * Inativo, Cancelado e demais status encerrados ficam de fora.
 */
const CLIENTE_ATIVO_COBRANCA_SQL =
  "LOWER(TRIM(COALESCE(CAST(c.status AS CHAR), ''))) IN ('ativo','pendente')";

/**
 * Exclui cliente se houver SICAF cancelado/inativo (mesmo com boleto legado em aberto).
 * Usa NOT EXISTS para não falhar quando há mais de um registro em sicaf_cadastros.
 */
const SICAF_NAO_CANCELADO_SQL = `NOT EXISTS (
  SELECT 1 FROM sicaf_cadastros sx
  WHERE sx.cliente_id = c.id
  AND LOWER(TRIM(CAST(sx.status AS CHAR))) IN (
    'cancelado','cancelada','inativo','suspenso','suspensa','encerrado','encerrada','removido','removida'
  )
)`;

function parsePayCode(code) {
  const raw = String(code || '').trim().toLowerCase();
  const m = raw.match(PAY_CODE_RE);
  if (!m) return null;
  const id = parseInt(m[2], 10);
  if (!Number.isFinite(id) || id <= 0) return null;
  const type = m[1] === 't' ? 'taxa' : m[1] === 'p' ? 'pagamento' : 'cliente';
  return { type, id, code: `${m[1]}-${id}` };
}

function buildPayCode({ taxaId, pagamentoId, clienteId }) {
  if (taxaId) return `t-${taxaId}`;
  if (pagamentoId) return `p-${pagamentoId}`;
  return `c-${clienteId}`;
}

function buildPayLink(opts) {
  const code = buildPayCode(opts);
  return `${getPublicPayBaseUrl()}/pay/${code}`;
}

function calcSeveridade(diasPendente, status) {
  const dias = toNumber(diasPendente);
  if (status === 'Vencido' && dias >= 15) return 'critica';
  if (dias >= 30 || status === 'Vencido') return 'critica';
  if (dias >= 14) return 'media';
  return 'leve';
}

function maskEmail(email) {
  const e = String(email || '').trim();
  if (!e || !e.includes('@')) return '—';
  const [user, domain] = e.split('@');
  if (!domain) return '***';
  const visible = user.slice(0, Math.min(2, user.length));
  return `${visible}***@${domain}`;
}

function maskDocument(doc) {
  const d = String(doc || '').replace(/\D/g, '');
  if (d.length === 14) return `**.${d.slice(2, 5)}.${d.slice(5, 8)}/****-**`;
  if (d.length === 11) return `***.${d.slice(3, 6)}.${d.slice(6, 9)}-**`;
  return '***';
}

function normalizeDocumentDigits(doc) {
  return String(doc || '').replace(/\D/g, '');
}

/** Cobrança de origem que o código do link representa (sobrevive a reemissões). */
async function resolvePayTarget(db, parsed) {
  if (parsed.type === 'taxa') {
    return { tipo: 'sicaf', id: parsed.id, pagamentoId: null };
  }

  if (parsed.type === 'pagamento') {
    const pg = await db('pagamentos').where('id', parsed.id).whereNull('deleted_at').first();
    if (!pg) return { tipo: null, id: null, pagamentoId: parsed.id };
    const tipo =
      pg.origem === 'sicaf' ? 'sicaf' : pg.origem === 'manutencao' ? 'manutencao' : 'personalizado';
    return { tipo, id: pg.origem_id || null, pagamentoId: parsed.id };
  }

  return { tipo: null, id: null, pagamentoId: null };
}

function matchItemAlvo(itens, alvo) {
  if (!alvo || !itens?.length) return null;

  if (alvo.pagamentoId) {
    const porPagamento = itens.find((i) => Number(i.pagamentoId) === Number(alvo.pagamentoId));
    if (porPagamento) return porPagamento;
  }

  if (alvo.tipo && alvo.id) {
    const porOrigem = itens.find(
      (i) => i.tipo === alvo.tipo && Number(i.id) === Number(alvo.id),
    );
    if (porOrigem) return porOrigem;
  }

  return null;
}

function collectGuiasPagas(financeiro) {
  return [
    ...(financeiro?.sicaf?.pagos || []),
    ...(financeiro?.manutencao?.pagos || []),
    ...(financeiro?.personalizados || []).filter((p) => p.pago),
    ...(financeiro?.servicos || []).filter((p) => p.pago),
  ];
}

async function resolvePublicPayContext(code) {
  const db = getDb();
  if (!db) return { ok: false, error: 'Banco de dados não disponível' };

  const parsed = parsePayCode(code);
  if (!parsed) return { ok: false, error: 'Link de pagamento inválido' };

  const clienteId = await resolveClienteIdFromPayCode(db, parsed);
  if (!clienteId) return { ok: false, error: 'Cobrança não encontrada' };

  const cliente = await db('clientes').where('id', clienteId).first();
  if (!cliente) return { ok: false, error: 'Cliente não encontrado' };

  const alvo = await resolvePayTarget(db, parsed);

  const clientsService = require('./clients.service');
  const fin = await clientsService.getClientFinanceiro(clienteId);
  if (!fin.ok) return { ok: false, error: fin.error || 'Erro ao carregar pendências' };

  const pendencias = fin.financeiro?.pendencias || [];
  if (!pendencias.length) {
    // Cobrança quitada: o link continua válido, só que em modo comprovante.
    const pagas = collectGuiasPagas(fin.financeiro);
    const paga = matchItemAlvo(pagas, alvo) || (parsed.type === 'cliente' ? pagas[0] : null);
    if (paga) {
      return { ok: true, db, parsed, alvo, clienteId, cliente, pendencias: [paga], quitado: true };
    }
    return { ok: false, error: 'Não há pagamentos pendentes para este link' };
  }

  return { ok: true, db, parsed, alvo, clienteId, cliente, pendencias, quitado: false };
}

function resolveTipoDocumentoCliente(documento) {
  const digits = normalizeDocumentDigits(documento);
  if (digits.length === 11) return 'CPF';
  return 'CNPJ';
}

function buildGateEmpresaPayload(cliente) {
  const tipoDocumento = resolveTipoDocumentoCliente(cliente.documento);
  const docMascarado = maskDocument(cliente.documento);
  const isCpf = tipoDocumento === 'CPF';
  return {
    tipoDocumento,
    isCpf,
    empresa: {
      razao: cliente.razao_social || cliente.nome_fantasia || (isCpf ? 'Fornecedor' : 'Empresa'),
      cnpjMascarado: docMascarado,
      documentoMascarado: docMascarado,
      tipoDocumento,
    },
  };
}

function isTaxaSicafPagaOuCancelada(status) {
  const s = String(status || '').trim().toLowerCase();
  return ['pago', 'paga', 'aprovado', 'aprovada', 'cancelado', 'cancelada', 'removido', 'removida'].includes(s);
}

/**
 * Quando o link não abre (boleto expirado / sem pendência ativa), ainda permite
 * identificar a cobrança para regenerar com nova data de vencimento.
 */
async function resolvePublicPayRegenTarget(code) {
  const db = getDb();
  if (!db) return { ok: false, error: 'Banco de dados não disponível' };

  const parsed = parsePayCode(code);
  if (!parsed) return { ok: false, error: 'Link de pagamento inválido' };

  const clienteId = await resolveClienteIdFromPayCode(db, parsed);
  if (!clienteId) return { ok: false, error: 'Cobrança não encontrada' };

  const cliente = await db('clientes').where('id', clienteId).first();
  if (!cliente) return { ok: false, error: 'Cliente não encontrado' };

  if (parsed.type === 'taxa') {
    const taxa = await db('taxas_sicaf').where('id', parsed.id).first();
    if (!taxa) return { ok: false, error: 'Taxa não encontrada' };
    if (isTaxaSicafPagaOuCancelada(taxa.status)) {
      return {
        ok: false,
        regeneravel: false,
        quitado: isPaidFinanceStatus(taxa.status),
        error: isPaidFinanceStatus(taxa.status)
          ? 'Esta cobrança já foi quitada.'
          : 'Esta cobrança foi cancelada e não pode ser reemitida.',
      };
    }
    return {
      ok: true,
      regeneravel: true,
      db,
      parsed,
      clienteId,
      cliente,
      tipo: 'sicaf',
      origemId: taxa.id,
      valor: toNumber(taxa.valor),
      descricao: taxa.descricao || 'Taxa SICAF',
    };
  }

  if (parsed.type === 'pagamento') {
    const pg = await db('pagamentos').where('id', parsed.id).whereNull('deleted_at').first();
    if (!pg) return { ok: false, error: 'Cobrança não encontrada' };
    if (isPaidFinanceStatus(pg.status)) {
      return { ok: false, regeneravel: false, quitado: true, error: 'Esta cobrança já foi quitada.' };
    }
    if (isCanceledFinanceStatus(pg.status)) {
      return { ok: false, regeneravel: false, error: 'Esta cobrança foi cancelada e não pode ser reemitida.' };
    }

    const origem = String(pg.origem || '').toLowerCase();
    if (origem === 'sicaf' && pg.origem_id) {
      const taxa = await db('taxas_sicaf').where('id', pg.origem_id).first();
      if (taxa && !isTaxaSicafPagaOuCancelada(taxa.status)) {
        return {
          ok: true,
          regeneravel: true,
          db,
          parsed,
          clienteId,
          cliente,
          tipo: 'sicaf',
          origemId: taxa.id,
          valor: toNumber(taxa.valor || pg.valor),
          descricao: taxa.descricao || pg.descricao || 'Taxa SICAF',
        };
      }
    }
    if (origem === 'manutencao' && pg.origem_id) {
      return {
        ok: true,
        regeneravel: true,
        db,
        parsed,
        clienteId,
        cliente,
        tipo: 'manutencao',
        origemId: pg.origem_id,
        valor: toNumber(pg.valor),
        descricao: pg.descricao || 'Manutenção',
      };
    }
    return {
      ok: true,
      regeneravel: true,
      db,
      parsed,
      clienteId,
      cliente,
      tipo: 'personalizado',
      origemId: pg.origem_id || pg.id,
      pagamentoBase: pg,
      valor: toNumber(pg.valor),
      descricao: pg.descricao || 'Cobrança',
    };
  }

  // Portal do cliente: primeira taxa SICAF em aberto, senão 1º boleto de manutenção.
  const taxaAberta = await db('taxas_sicaf')
    .where('cliente_id', clienteId)
    .whereNotIn('status', ['Pago', 'Aprovado', 'Cancelado', 'Cancelada', 'Removido', 'pago', 'aprovado', 'cancelado'])
    .orderBy('created_at', 'desc')
    .first();
  if (taxaAberta) {
    return {
      ok: true,
      regeneravel: true,
      db,
      parsed,
      clienteId,
      cliente,
      tipo: 'sicaf',
      origemId: taxaAberta.id,
      valor: toNumber(taxaAberta.valor),
      descricao: taxaAberta.descricao || 'Taxa SICAF',
    };
  }

  const boletoManut = await db('manutencao_boletos as mb')
    .leftJoin('manutencoes as m', 'm.id', 'mb.manutencao_id')
    .where('m.cliente_id', clienteId)
    .whereNotIn('mb.status', ['Pago', 'Cancelado', 'pago', 'cancelado'])
    .orderBy('mb.data_vencimento', 'asc')
    .select('mb.id', 'mb.valor', 'mb.status')
    .first();
  if (boletoManut) {
    return {
      ok: true,
      regeneravel: true,
      db,
      parsed,
      clienteId,
      cliente,
      tipo: 'manutencao',
      origemId: boletoManut.id,
      valor: toNumber(boletoManut.valor),
      descricao: 'Manutenção',
    };
  }

  return { ok: false, regeneravel: false, error: 'Não há cobrança em aberto para regenerar neste link.' };
}

async function getPublicPayGate(code) {
  const ctx = await resolvePublicPayContext(code);
  if (ctx.ok) {
    const { parsed, cliente } = ctx;
    const { tipoDocumento, isCpf, empresa } = buildGateEmpresaPayload(cliente);

    return {
      ok: true,
      codigo: parsed.code,
      requiresCnpj: !isCpf,
      requiresDocumento: true,
      tipoDocumento,
      empresa,
      regeneravel: false,
      message: isCpf
        ? 'Informe o CPF cadastrado para acessar a página de pagamento.'
        : 'Informe o CNPJ da empresa para acessar a página de pagamento.',
    };
  }

  const soft = await resolvePublicPayRegenTarget(code);
  if (soft.ok && soft.regeneravel) {
    const { tipoDocumento, isCpf, empresa } = buildGateEmpresaPayload(soft.cliente);
    return {
      ok: false,
      error: ctx.error || 'Link inválido ou expirado',
      regeneravel: true,
      codigo: soft.parsed.code,
      requiresCnpj: !isCpf,
      requiresDocumento: true,
      tipoDocumento,
      empresa,
      valor: soft.valor,
      descricao: soft.descricao,
      message:
        'O boleto anterior expirou ou não está mais disponível. Gere um novo pagamento escolhendo a data de vencimento.',
    };
  }

  return {
    ...ctx,
    regeneravel: false,
    ...(soft.quitado ? { quitado: true } : {}),
  };
}

/** Valida o documento informado no link público e devolve o contexto da cobrança. */
async function authenticatePublicPay(code, documentoInput) {
  const digits = normalizeDocumentDigits(documentoInput);
  if (digits.length !== 11 && digits.length !== 14) {
    return { ok: false, error: 'Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido.' };
  }

  const ctx = await resolvePublicPayContext(code);
  if (!ctx.ok) return ctx;

  const clienteDigits = normalizeDocumentDigits(ctx.cliente.documento);
  const tipoEsperado = resolveTipoDocumentoCliente(clienteDigits);
  const tipoInformado = digits.length === 11 ? 'CPF' : 'CNPJ';

  if (tipoInformado !== tipoEsperado) {
    return {
      ok: false,
      error: tipoEsperado === 'CPF'
        ? 'Este link é de pessoa física. Informe o CPF cadastrado (11 dígitos).'
        : 'Este link é de pessoa jurídica. Informe o CNPJ cadastrado (14 dígitos).',
    };
  }

  if (!clienteDigits || clienteDigits !== digits) {
    return {
      ok: false,
      error: tipoEsperado === 'CPF'
        ? 'CPF não confere com o cadastro desta cobrança.'
        : 'CNPJ não confere com o cadastro desta cobrança.',
    };
  }

  return { ok: true, ctx };
}

/**
 * Confere no provedor se as guias em aberto já foram quitadas.
 * Sem isso o cliente que acabou de pagar via PIX continua vendo a cobrança em aberto.
 */
async function sincronizarGuiasAbertas(ctx) {
  const abertas = (ctx.pendencias || []).filter((i) => !i.pago);
  if (!abertas.length) return false;

  const pagamentosService = require('./pagamentos.service');
  let alterado = false;

  for (const item of abertas) {
    const origem = item.tipo === 'personalizado' ? null : item.tipo;
    const res = origem
      ? await pagamentosService.sincronizarStatusOrigem({
          origem,
          origemId: item.id,
          clienteId: ctx.clienteId,
        })
      : await pagamentosService.sincronizarStatusPagamento(item.pagamentoId);
    if (res?.alterado) alterado = true;
  }

  return alterado;
}

async function verifyPublicPayAccess(code, documentoInput) {
  const auth = await authenticatePublicPay(code, documentoInput);
  if (!auth.ok) return auth;

  // Corrige taxa SICAF ainda no preço antigo (ex.: 476,50 após config subir para 985,50).
  if (auth.ctx.alvo?.tipo === 'sicaf' && auth.ctx.alvo.id) {
    try {
      const sicafTaxa = require('./sicaf-taxa.service');
      const alinhado = await sicafTaxa.alinharValorTaxaSicafPendente(auth.ctx.alvo.id, {
        clienteId: auth.ctx.clienteId,
        regenerar: true,
      });
      if (alinhado?.alterado) {
        const atualizado = await resolvePublicPayContext(code);
        if (atualizado.ok) auth.ctx = atualizado;
      }
    } catch (e) {
      console.warn('[PublicPay] Falha ao alinhar valor da taxa:', e.message);
    }
  }

  const mudou = await sincronizarGuiasAbertas(auth.ctx);
  if (mudou) {
    const atualizado = await resolvePublicPayContext(code);
    if (atualizado.ok) return buildPublicPayPagePayload(atualizado);
  }

  return buildPublicPayPagePayload(auth.ctx);
}

/** Guia em aberto que o link aponta, ou a primeira disponível. */
function resolveGuiaAlvoPublicPay(ctx, guiaId) {
  const abertas = (ctx.pendencias || []).filter((i) => !i.pago);
  if (!abertas.length) return null;

  if (guiaId) {
    const escolhida = abertas.find((i) => `${i.tipo}-${i.id}` === String(guiaId).trim());
    if (escolhida) return escolhida;
  }

  return matchItemAlvo(abertas, ctx.alvo) || abertas[0];
}

/**
 * Gera o PIX sob demanda na página pública quando a cobrança só tem boleto.
 * Não substitui o boleto: os dois ficam válidos para a mesma guia.
 */
async function gerarPixPublicPay(code, documentoInput, guiaId) {
  const auth = await authenticatePublicPay(code, documentoInput);
  if (!auth.ok) return auth;

  const { ctx } = auth;
  const alvo = resolveGuiaAlvoPublicPay(ctx, guiaId);
  if (!alvo) {
    return { ok: false, error: 'Nenhuma guia em aberto para gerar PIX.' };
  }
  if (alvo.qrcodeText) {
    return buildPublicPayPagePayload(ctx);
  }

  const pagamentosService = require('./pagamentos.service');
  let result;

  if (alvo.tipo === 'sicaf') {
    result = await pagamentosService.gerarPixSicaf({
      taxaId: alvo.id,
      clienteId: ctx.clienteId,
    });
  } else if (alvo.tipo === 'manutencao') {
    result = await pagamentosService.gerarPixManutencao({
      boletoId: alvo.id,
      clienteId: ctx.clienteId,
    });
  } else {
    const base = alvo.pagamentoId
      ? await ctx.db('pagamentos').where('id', alvo.pagamentoId).first()
      : null;
    result = await pagamentosService.gerarCobrancaPersonalizada({
      clienteId: ctx.clienteId,
      valor: alvo.valor,
      formaPagamento: 'pix',
      descricao: alvo.descricao,
      origem: base?.origem || 'personalizado',
      origemId: base?.origem_id || alvo.id,
    });
  }

  if (!result?.ok) {
    console.error('[PublicPay] Falha ao gerar PIX:', result?.error);
    return { ok: false, error: result?.error || 'Não foi possível gerar o PIX agora.' };
  }

  const atualizado = await resolvePublicPayContext(code);
  if (!atualizado.ok) return atualizado;
  return buildPublicPayPagePayload(atualizado);
}

/**
 * Gera boleto sob demanda na página pública (SICAF, manutenção ou avulso).
 */
async function gerarBoletoPublicPay(code, documentoInput, guiaId) {
  const auth = await authenticatePublicPay(code, documentoInput);
  if (!auth.ok) return auth;

  const { ctx } = auth;
  const alvo = resolveGuiaAlvoPublicPay(ctx, guiaId);
  if (!alvo) {
    return { ok: false, error: 'Nenhuma guia em aberto para gerar boleto.' };
  }
  if (alvo.barcode || alvo.linkPdf || alvo.linkBoletoBanco) {
    return buildPublicPayPagePayload(ctx);
  }

  const pagamentosService = require('./pagamentos.service');
  let result;

  if (alvo.tipo === 'sicaf') {
    result = await pagamentosService.gerarBoletoSicaf({
      taxaId: alvo.id,
      clienteId: ctx.clienteId,
    });
  } else if (alvo.tipo === 'manutencao') {
    result = await pagamentosService.gerarBoletoManutencao({
      boletoId: alvo.id,
      clienteId: ctx.clienteId,
    });
  } else {
    const base = alvo.pagamentoId
      ? await ctx.db('pagamentos').where('id', alvo.pagamentoId).first()
      : null;
    result = await pagamentosService.gerarCobrancaPersonalizada({
      clienteId: ctx.clienteId,
      valor: alvo.valor,
      formaPagamento: 'boleto',
      descricao: alvo.descricao,
      origem: base?.origem || 'personalizado',
      origemId: base?.origem_id || alvo.id,
    });
  }

  if (!result?.ok) {
    console.error('[PublicPay] Falha ao gerar boleto:', result?.error);
    return { ok: false, error: result?.error || 'Não foi possível gerar o boleto agora.' };
  }

  const atualizado = await resolvePublicPayContext(code);
  if (!atualizado.ok) return atualizado;
  return buildPublicPayPagePayload(atualizado);
}

async function marcarPagamentosSubstituidosPublic(db, { tipo, origemId, novoPagamentoId }) {
  if (!db || !origemId || !novoPagamentoId) return;
  const substituivel = ['aguardando', 'gerado', 'expirado', 'vencido', 'pendente', 'erro'];
  try {
    await db('pagamentos')
      .where({ origem: tipo, origem_id: origemId })
      .whereNull('deleted_at')
      .whereNot('id', novoPagamentoId)
      .whereIn('status', substituivel)
      .update({ status: 'expirado', updated_at: db.fn.now() });
  } catch (e) {
    console.warn('[PublicPay] marcarPagamentosSubstituidosPublic:', e.message);
  }
}

/**
 * Regenera boleto público com vencimento escolhido pelo pagador
 * (usado quando o link/boleto anterior expirou).
 */
async function regenerarCobrancaPublicPay(code, documentoInput, dataVencimento) {
  const digits = normalizeDocumentDigits(documentoInput);
  if (digits.length !== 11 && digits.length !== 14) {
    return { ok: false, error: 'Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido.' };
  }

  const soft = await resolvePublicPayRegenTarget(code);
  if (!soft.ok || !soft.regeneravel) {
    return {
      ok: false,
      error: soft.error || 'Não é possível gerar um novo pagamento para este link.',
    };
  }

  const clienteDigits = normalizeDocumentDigits(soft.cliente.documento);
  const tipoEsperado = resolveTipoDocumentoCliente(clienteDigits);
  const tipoInformado = digits.length === 11 ? 'CPF' : 'CNPJ';
  if (tipoInformado !== tipoEsperado) {
    return {
      ok: false,
      error:
        tipoEsperado === 'CPF'
          ? 'Este link é de pessoa física. Informe o CPF cadastrado (11 dígitos).'
          : 'Este link é de pessoa jurídica. Informe o CNPJ cadastrado (14 dígitos).',
    };
  }
  if (!clienteDigits || clienteDigits !== digits) {
    return {
      ok: false,
      error:
        tipoEsperado === 'CPF'
          ? 'CPF não confere com o cadastro desta cobrança.'
          : 'CNPJ não confere com o cadastro desta cobrança.',
    };
  }

  const vencRaw = String(dataVencimento || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(vencRaw)) {
    return { ok: false, error: 'Informe a data de vencimento no formato AAAA-MM-DD.' };
  }
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const [y, m, d] = vencRaw.split('-').map(Number);
  const venc = new Date(y, m - 1, d);
  if (Number.isNaN(venc.getTime()) || venc < today) {
    return { ok: false, error: 'A data de vencimento deve ser hoje ou uma data futura.' };
  }
  const max = new Date(today);
  max.setDate(max.getDate() + 60);
  if (venc > max) {
    return { ok: false, error: 'Escolha uma data de vencimento em até 60 dias.' };
  }

  const pagamentosService = require('./pagamentos.service');
  let result;

  if (soft.tipo === 'sicaf') {
    result = await pagamentosService.gerarBoletoSicaf({
      taxaId: soft.origemId,
      clienteId: soft.clienteId,
      allowCustomDueDate: true,
      dataVencimento: vencRaw,
    });
  } else if (soft.tipo === 'manutencao') {
    result = await pagamentosService.gerarBoletoManutencao({
      boletoId: soft.origemId,
      clienteId: soft.clienteId,
      allowCustomDueDate: true,
      dataVencimento: vencRaw,
    });
  } else {
    const base = soft.pagamentoBase || {};
    result = await pagamentosService.gerarCobrancaPersonalizada({
      clienteId: soft.clienteId,
      valor: soft.valor,
      formaPagamento: 'boleto',
      descricao: soft.descricao,
      origem: base.origem || 'personalizado',
      origemId: base.origem_id || soft.origemId,
      allowCustomDueDate: true,
      dataVencimento: vencRaw,
    });
  }

  if (!result?.ok) {
    console.error('[PublicPay] Falha ao regenerar cobrança:', result?.error);
    return { ok: false, error: result?.error || 'Não foi possível gerar o novo pagamento.' };
  }

  await marcarPagamentosSubstituidosPublic(soft.db, {
    tipo: soft.tipo === 'personalizado' ? soft.pagamentoBase?.origem || 'personalizado' : soft.tipo,
    origemId: soft.origemId,
    novoPagamentoId: result.pagamentoId,
  });

  // Após regenerar, o contexto normal deve voltar a abrir com a nova guia.
  const atualizado = await resolvePublicPayContext(code);
  if (atualizado.ok) {
    const page = buildPublicPayPagePayload(atualizado);
    return { ...page, regenerado: true, novoVencimento: result.vencimento || vencRaw };
  }

  // Fallback: monta payload mínimo autenticando pelo documento.
  const auth = await authenticatePublicPay(code, digits);
  if (auth.ok) return { ...buildPublicPayPagePayload(auth.ctx), regenerado: true };

  return {
    ok: true,
    regenerado: true,
    codigo: soft.parsed.code,
    novoVencimento: result.vencimento || vencRaw,
    pagamento: {
      linhaDigitavel: result.barcode || null,
      linkBoleto: result.link || null,
      linkPdf: result.pdf || null,
      pixCopiaCola: null,
      pixQrImage: null,
      formaPagamento: 'Boleto',
    },
    message: 'Novo boleto gerado. Recarregue a página se os dados não aparecerem.',
  };
}

function buildPublicPayPagePayload(ctx) {
  const { parsed, cliente, pendencias } = ctx;
  const guias = pendencias.map(mapPendenciaToGuia);

  const itemAlvo = matchItemAlvo(pendencias, ctx.alvo);
  const focusGuiaId = itemAlvo ? `${itemAlvo.tipo}-${itemAlvo.id}` : guias[0]?.id;

  const guiasAbertas = guias.filter((g) => g.status !== 'pago');
  const totalAberto = guiasAbertas.reduce((acc, g) => acc + g.valor, 0);
  const quitado = guias.length > 0 && guiasAbertas.length === 0;

  const focusGuia = guias.find((g) => g.id === focusGuiaId) || guiasAbertas[0] || guias[0];
  const pixGuia = guiasAbertas.find((g) => g.pixCopiaCola) || focusGuia;
  const boletoGuia =
    guiasAbertas.find((g) => g.linhaDigitavel || g.linkPdf || g.linkBoleto) || focusGuia;

  const cidade = [cliente.cidade, cliente.estado].filter(Boolean).join('/') || '';

  // Cobrança quitada não expõe mais meio de pagamento.
  const pagamento = quitado
    ? {
        pixCopiaCola: null,
        pixQrImage: null,
        linhaDigitavel: null,
        linkBoleto: null,
        linkPdf: null,
        formaPagamento: focusGuia?.formaPagamento || null,
      }
    : {
        pixCopiaCola: pixGuia?.pixCopiaCola || null,
        pixQrImage: pixGuia?.pixQrImage || null,
        linhaDigitavel: boletoGuia?.linhaDigitavel || null,
        linkBoleto: boletoGuia?.linkBoleto || null,
        linkPdf: boletoGuia?.linkPdf || null,
        formaPagamento: focusGuia?.formaPagamento || null,
      };

  const portalCode = buildPayCode({ clienteId: ctx.clienteId });
  const qtdSicaf = guias.filter((g) => g.tipoKey === 'sicaf').length;
  const qtdManutencao = guias.filter((g) => g.tipoKey === 'manutencao').length;

  return {
    ok: true,
    quitado,
    codigo: parsed.code,
    payLink: `${getPublicPayBaseUrl()}/pay/${parsed.code}`,
    portalLink: `${getPublicPayBaseUrl()}/pay/${portalCode}`,
    cliente: {
      nome: cliente.responsavel_nome || cliente.razao_social || 'Cliente',
      nomeMascarado: cliente.responsavel_nome
        ? `${cliente.responsavel_nome.split(' ')[0]} ***`
        : 'Cliente',
      documento: maskDocument(cliente.documento),
      email: maskEmail(cliente.email),
    },
    empresa: {
      razao: cliente.razao_social || cliente.nome_fantasia || 'Empresa',
      cnpj: cliente.documento || '',
      documento: cliente.documento || '',
      tipoDocumento: resolveTipoDocumentoCliente(cliente.documento),
    },
    cidade,
    guias,
    focusGuiaId,
    resumo: {
      totalGuias: guias.length,
      totalAberto: Math.round(totalAberto * 100) / 100,
      qtdVencidas: guiasAbertas.filter((g) => g.status === 'vencido').length,
      qtdSicaf,
      qtdManutencao,
    },
    pagamento,
    expiraEm: new Date(Date.now() + 1000 * 60 * 60 * 24 * 30).toISOString(),
  };
}

function mapGuiaStatus(item) {
  if (!item.pendente) return 'pago';
  if (item.vencido) return 'vencido';
  return 'pendente';
}

function mapGuiaTipoLabel(tipo) {
  if (tipo === 'sicaf') return 'SICAF';
  if (tipo === 'manutencao') return 'Manutenção';
  return 'Cobrança';
}

function toNumber(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

function normPayStatus(raw) {
  return String(raw || '').toLowerCase().trim();
}

function isPaidFinanceStatus(status) {
  const s = normPayStatus(status);
  return ['pago', 'paga', 'aprovado', 'aprovada', 'paid', 'quitado', 'liberado', 'liberada'].includes(s);
}

function isCanceledFinanceStatus(status) {
  const s = normPayStatus(status);
  return ['cancelado', 'cancelada', 'estornado', 'erro', 'removido'].includes(s);
}

function isPendingFinanceStatus(status) {
  const s = normPayStatus(status);
  if (isPaidFinanceStatus(s) || isCanceledFinanceStatus(s)) return false;
  return true;
}

function resolveFinanceStatus(taxaStatus, pgStatus) {
  if (isCanceledFinanceStatus(pgStatus)) return pgStatus || 'Cancelado';
  if (isCanceledFinanceStatus(taxaStatus)) return taxaStatus || 'Cancelado';
  if (isPaidFinanceStatus(pgStatus)) return 'Pago';
  if (isPaidFinanceStatus(taxaStatus)) return 'Pago';
  return pgStatus || taxaStatus || 'Pendente';
}

function isCobrancaRealmentePendente({ taxaStatus, pagamentoStatus, taxaTemPagamentoQuitado }) {
  if (taxaTemPagamentoQuitado) return false;
  if (resolveFinanceStatus(taxaStatus, pagamentoStatus) === 'Pago') return false;
  if (isCanceledFinanceStatus(taxaStatus) || isCanceledFinanceStatus(pagamentoStatus)) return false;
  return isPendingFinanceStatus(taxaStatus) || isPendingFinanceStatus(pagamentoStatus);
}

function formatDateBr(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('pt-BR');
}

function formatDateTimeBr(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function calcDiasPendente(refDate) {
  if (!refDate) return 0;
  const d = new Date(refDate);
  if (Number.isNaN(d.getTime())) return 0;
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / (1000 * 60 * 60 * 24)));
}

function mapStatusUi(status, dataVencimento) {
  const s = String(status || '').toLowerCase();
  if (['vencido', 'atrasado', 'expirado'].includes(s)) return 'Vencido';
  if (dataVencimento) {
    const venc = new Date(dataVencimento);
    const hoje = new Date();
    hoje.setHours(0, 0, 0, 0);
    venc.setHours(0, 0, 0, 0);
    if (!Number.isNaN(venc.getTime()) && venc < hoje) return 'Vencido';
  }
  if (['pendente', 'aguardando', 'gerado'].includes(s)) return 'Aguardando';
  return status || 'Aguardando';
}

async function ensureCobrancasTable(db) {
  const has = await db.schema.hasTable('cobrancas_taxa_sicaf');
  if (has) return;
  await db.raw(`
    CREATE TABLE cobrancas_taxa_sicaf (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
      taxa_sicaf_id BIGINT UNSIGNED DEFAULT NULL,
      pagamento_id BIGINT UNSIGNED DEFAULT NULL,
      cliente_id BIGINT UNSIGNED NOT NULL,
      email_destino VARCHAR(255) NOT NULL,
      enviado_em TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      enviado_por BIGINT UNSIGNED DEFAULT NULL,
      sucesso TINYINT(1) NOT NULL DEFAULT 1,
      erro TEXT DEFAULT NULL,
      PRIMARY KEY (id),
      KEY idx_cobranca_cliente (cliente_id, enviado_em),
      KEY idx_cobranca_taxa (taxa_sicaf_id, enviado_em)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  console.log('[CobrancaTaxa] Tabela cobrancas_taxa_sicaf criada.');
}

async function hasTable(db, name) {
  try {
    return await db.schema.hasTable(name);
  } catch (_) {
    return false;
  }
}

async function loadCobrancaResumoMap(db, clienteIds) {
  const map = {};
  if (!clienteIds.length) return map;
  const hasCobrancas = await hasTable(db, 'cobrancas_taxa_sicaf');
  if (!hasCobrancas) return map;

  const rows = await db('cobrancas_taxa_sicaf')
    .whereIn('cliente_id', clienteIds)
    .where('sucesso', 1)
    .groupBy('cliente_id')
    .select(
      'cliente_id',
      db.raw('MAX(enviado_em) as ultima_cobranca_em'),
      db.raw('COUNT(*) as total_cobrancas'),
    );
  for (const row of rows) {
    map[row.cliente_id] = {
      ultimaCobrancaEm: row.ultima_cobranca_em,
      ultimaCobrancaFormatada: formatDateTimeBr(row.ultima_cobranca_em),
      totalCobrancas: parseInt(row.total_cobrancas, 10) || 0,
      foiCobrado: true,
    };
  }
  return map;
}

async function loadPagamentoVencimentoByTaxaMap(db, taxaIds) {
  const map = new Map();
  if (!taxaIds.length) return map;

  if (await hasTable(db, 'pagamentos')) {
    const rows = await db('pagamentos')
      .where('origem', 'sicaf')
      .whereIn('origem_id', taxaIds)
      .whereNull('deleted_at')
      .whereIn('status', PAGAMENTO_PENDENTE_STATUSES)
      .select('id', 'origem_id', 'data_vencimento')
      .orderBy('created_at', 'desc');
    for (const row of rows) {
      if (!map.has(row.origem_id)) {
        map.set(row.origem_id, {
          pagamentoId: row.id,
          dataVencimento: row.data_vencimento,
        });
      }
    }
  }

  if (await hasTable(db, 'pagamentos_gerencianet')) {
    const missing = taxaIds.filter((id) => !map.has(id));
    if (missing.length) {
      const rows = await db('pagamentos_gerencianet')
        .where('origem', 'sicaf')
        .whereIn('origem_id', missing)
        .whereIn('status', PAGAMENTO_PENDENTE_STATUSES)
        .select('id', 'origem_id', 'data_vencimento')
        .orderBy('created_at', 'desc');
      for (const row of rows) {
        if (!map.has(row.origem_id)) {
          map.set(row.origem_id, {
            pagamentoId: row.id,
            dataVencimento: row.data_vencimento,
          });
        }
      }
    }
  }

  return map;
}

/** Taxas SICAF com ao menos um pagamento quitado (origem=sicaf). */
async function loadTaxaIdsComPagamentoQuitado(db, taxaIds) {
  const paid = new Set();
  if (!taxaIds.length) return paid;

  const tables = [];
  if (await hasTable(db, 'pagamentos')) tables.push('pagamentos');
  if (await hasTable(db, 'pagamentos_gerencianet')) tables.push('pagamentos_gerencianet');

  for (const table of tables) {
    const hasDeleted = table === 'pagamentos';
    let q = db(table)
      .where('origem', 'sicaf')
      .whereIn('origem_id', taxaIds)
      .select('origem_id', 'status');
    if (hasDeleted) q = q.whereNull('deleted_at');
    const rows = await q;
    for (const row of rows) {
      if (isPaidFinanceStatus(row.status)) paid.add(row.origem_id);
    }
  }

  return paid;
}

async function loadTaxasStatusMap(db, taxaIds) {
  const map = new Map();
  if (!taxaIds.length || !(await hasTable(db, 'taxas_sicaf'))) return map;
  const rows = await db('taxas_sicaf').whereIn('id', taxaIds).select('id', 'status');
  for (const row of rows) map.set(row.id, row.status);
  return map;
}

async function loadUltimoPagamentoSicafPagoPorCliente(db, clienteIds) {
  const map = new Map();
  if (!clienteIds.length || !(await hasTable(db, 'pagamentos'))) return map;

  const rows = await db('pagamentos')
    .whereIn('cliente_id', clienteIds)
    .whereNull('deleted_at')
    .where('origem', 'sicaf')
    .select('cliente_id', 'status', 'created_at', 'data_pagamento');

  for (const row of rows) {
    if (!isPaidFinanceStatus(row.status)) continue;
    const ref = row.data_pagamento || row.created_at;
    if (!ref) continue;
    const prev = map.get(row.cliente_id);
    if (!prev || new Date(ref).getTime() > new Date(prev).getTime()) {
      map.set(row.cliente_id, ref);
    }
  }

  return map;
}

function isPagamentoObsoletoAposQuitacao(row, ultimoPagoPorCliente) {
  const ultimoPago = ultimoPagoPorCliente.get(row.clienteId);
  if (!ultimoPago) return false;
  const pendenteEm = row.pendenteDesde;
  if (!pendenteEm) return false;
  return new Date(ultimoPago).getTime() >= new Date(pendenteEm).getTime();
}

/** Mesma regra do card Pagamento SICAF em /admin/clientes — filtra quem está em dia/vigente. */
async function loadClienteCobrancaElegibilidadeMap(db, clienteIds) {
  const map = new Map();
  if (!clienteIds.length) return map;

  const sicafByCliente = new Map();
  const clienteStatusById = new Map();
  try {
    const rows = await db('sicaf_cadastros')
      .whereIn('cliente_id', clienteIds)
      .select('cliente_id', 'status', 'data_validade')
      .orderBy('id', 'desc');
    for (const r of rows) {
      const prev = sicafByCliente.get(r.cliente_id);
      if (!prev) {
        sicafByCliente.set(r.cliente_id, r);
        continue;
      }
      const status = String(r.status || '').trim().toLowerCase();
      // Se existir qualquer SICAF cancelado/inativo, usa ele para bloquear cobrança.
      if (['cancelado', 'cancelada', 'inativo'].includes(status)) {
        sicafByCliente.set(r.cliente_id, r);
      }
    }
  } catch (_) {}

  try {
    const clientes = await db('clientes').whereIn('id', clienteIds).select('id', 'status');
    for (const c of clientes) clienteStatusById.set(c.id, c.status);
  } catch (_) {}

  const taxaReleasedSet = new Set();
  try {
    const pagos = await db('taxas_sicaf')
      .whereIn('cliente_id', clienteIds)
      .whereRaw(TAXA_SICAF_PAGA_WHERE)
      .distinct('cliente_id')
      .pluck('cliente_id');
    for (const id of pagos) taxaReleasedSet.add(id);
  } catch (_) {}

  for (const clienteId of clienteIds) {
    const clienteStatus = clienteStatusById.get(clienteId);
    const sicaf = sicafByCliente.get(clienteId);

    if (isClienteBloqueadoCobranca({ clienteStatus, sicafStatus: sicaf?.status })) {
      map.set(clienteId, {
        elegivel: false,
        motivo: 'conta_ou_sicaf_cancelado',
        resumo: null,
      });
      continue;
    }

    const resumo = derivePagamentoSicafResumo({
      sicafStatus: sicaf?.status,
      sicafValidade: sicaf?.data_validade,
      temTaxaAberta: true,
      temPagamentoPendente: true,
      hasSicaf: !!sicaf,
      taxaReleased: taxaReleasedSet.has(clienteId),
    });

    map.set(clienteId, {
      elegivel: isClienteElegivelCobrancaSicaf(resumo),
      resumo,
    });
  }

  return map;
}

function filtrarClientesElegiveisCobranca(rows, elegibilidadeMap) {
  return rows.filter((row) => elegibilidadeMap.get(row.clienteId)?.elegivel === true);
}

async function loadPagamentoStatusMap(db, pagamentoIds) {
  const map = new Map();
  if (!pagamentoIds.length || !(await hasTable(db, 'pagamentos'))) return map;
  const rows = await db('pagamentos')
    .whereIn('id', pagamentoIds)
    .whereNull('deleted_at')
    .select('id', 'status', 'origem', 'origem_id');
  for (const row of rows) map.set(row.id, row);
  return map;
}

async function loadTaxasPendentesRows(db) {
  const hasTaxas = await hasTable(db, 'taxas_sicaf');
  if (!hasTaxas) return [];

  const rows = await db('taxas_sicaf as t')
    .innerJoin('clientes as c', 'c.id', 't.cliente_id')
    .whereIn('t.status', TAXA_ABERTA_STATUSES)
    .whereNotNull('t.cliente_id')
    .whereRaw(CLIENTE_ATIVO_COBRANCA_SQL)
    .whereRaw(SICAF_NAO_CANCELADO_SQL)
    .select(
      't.id as taxaId',
      't.cliente_id as clienteId',
      't.descricao',
      't.valor',
      't.status',
      't.forma_pagamento as formaPagamento',
      't.created_at as pendenteDesde',
      'c.razao_social as razaoSocial',
      'c.nome_fantasia as nomeFantasia',
      'c.documento',
      'c.email',
      'c.telefone',
      'c.celular',
      'c.responsavel_nome as responsavelNome',
      'c.cidade',
      'c.estado',
      'c.status as clienteStatus',
    )
    .orderBy('t.created_at', 'asc');

  const taxaIds = rows.map((r) => r.taxaId);
  const [vencMap, paidTaxaIds] = await Promise.all([
    loadPagamentoVencimentoByTaxaMap(db, taxaIds),
    loadTaxaIdsComPagamentoQuitado(db, taxaIds),
  ]);

  const linkedPagamentoIds = [...new Set(
    [...vencMap.values()].map((v) => v.pagamentoId).filter(Boolean),
  )];
  const pagamentoStatusMap = await loadPagamentoStatusMap(db, linkedPagamentoIds);

  const byCliente = new Map();
  for (const row of rows) {
    const venc = vencMap.get(row.taxaId);
    const pagamentoStatus = venc?.pagamentoId
      ? pagamentoStatusMap.get(venc.pagamentoId)?.status
      : null;

    if (
      !isCobrancaRealmentePendente({
        taxaStatus: row.status,
        pagamentoStatus,
        taxaTemPagamentoQuitado: paidTaxaIds.has(row.taxaId),
      })
    ) {
      continue;
    }

    const enriched = {
      ...row,
      pagamentoId: venc?.pagamentoId || null,
      dataVencimento: venc?.dataVencimento || null,
      pagamentoStatus: pagamentoStatus || null,
    };
    if (!byCliente.has(row.clienteId)) {
      byCliente.set(row.clienteId, enriched);
    }
  }
  return Array.from(byCliente.values());
}

async function loadPagamentosPendentesRows(db) {
  const hasPagamentos = await hasTable(db, 'pagamentos');
  if (!hasPagamentos) return [];

  const rows = await db('pagamentos as p')
    .innerJoin('clientes as c', 'c.id', 'p.cliente_id')
    .whereNull('p.deleted_at')
    .whereIn('p.status', ['aguardando', 'gerado', 'pendente', 'Pendente', 'Aguardando', 'Gerado'])
    .where(function () {
      this.where('p.origem', 'sicaf').orWhereNull('p.origem');
    })
    .whereNotNull('p.cliente_id')
    .whereRaw(CLIENTE_ATIVO_COBRANCA_SQL)
    .whereRaw(SICAF_NAO_CANCELADO_SQL)
    .select(
      'p.id as pagamentoId',
      'p.cliente_id as clienteId',
      'p.origem',
      'p.origem_id as origemId',
      'p.descricao',
      'p.valor',
      'p.status',
      'p.tipo as formaPagamento',
      'p.data_vencimento as dataVencimento',
      'p.created_at as pendenteDesde',
      'c.razao_social as razaoSocial',
      'c.nome_fantasia as nomeFantasia',
      'c.documento',
      'c.email',
      'c.telefone',
      'c.celular',
      'c.responsavel_nome as responsavelNome',
      'c.cidade',
      'c.estado',
      'c.status as clienteStatus',
    )
    .orderBy('p.created_at', 'asc');

  const clienteIds = [...new Set(rows.map((r) => r.clienteId))];
  const taxaIds = [...new Set(
    rows.filter((r) => r.origem === 'sicaf' && r.origemId).map((r) => r.origemId),
  )];

  const [paidTaxaIds, taxasStatusMap, ultimoPagoPorCliente] = await Promise.all([
    loadTaxaIdsComPagamentoQuitado(db, taxaIds),
    loadTaxasStatusMap(db, taxaIds),
    loadUltimoPagamentoSicafPagoPorCliente(db, clienteIds),
  ]);

  return rows.filter((row) => {
    if (isPagamentoObsoletoAposQuitacao(row, ultimoPagoPorCliente)) return false;

    const taxaStatus =
      row.origem === 'sicaf' && row.origemId ? taxasStatusMap.get(row.origemId) : null;
    const taxaTemPagamentoQuitado =
      row.origem === 'sicaf' && row.origemId ? paidTaxaIds.has(row.origemId) : false;

    return isCobrancaRealmentePendente({
      taxaStatus,
      pagamentoStatus: row.status,
      taxaTemPagamentoQuitado,
    });
  });
}

function mergePendencias(taxaRows, pagamentoRows) {
  const map = new Map();

  for (const row of taxaRows) {
    const cidade = [row.cidade, row.estado].filter(Boolean).join('/') || '';
    const payCode = buildPayCode({ taxaId: row.taxaId, pagamentoId: row.pagamentoId, clienteId: row.clienteId });
    map.set(row.clienteId, {
      clienteId: row.clienteId,
      taxaId: row.taxaId,
      pagamentoId: row.pagamentoId || null,
      company: row.razaoSocial || row.nomeFantasia || 'Cliente não informado',
      cnpj: row.documento || '',
      email: row.email || '',
      telefone: row.celular || row.telefone || '',
      responsavel: row.responsavelNome || '',
      cidade,
      descricao: row.descricao || 'Taxa SICAF CADBRASIL',
      valor: toNumber(row.valor),
      formaPagamento: row.formaPagamento || '—',
      dataVencimento: row.dataVencimento,
      vencimentoFormatado: formatDateBr(row.dataVencimento),
      pendenteDesde: row.pendenteDesde,
      pendenteDesdeFormatado: formatDateBr(row.pendenteDesde),
      diasPendente: calcDiasPendente(row.pendenteDesde),
      status: mapStatusUi(row.status, row.dataVencimento),
      severidade: calcSeveridade(calcDiasPendente(row.pendenteDesde), mapStatusUi(row.status, row.dataVencimento)),
      payCode,
      payLink: buildPayLink({ taxaId: row.taxaId, pagamentoId: row.pagamentoId, clienteId: row.clienteId }),
      origem: 'taxa_sicaf',
      clienteStatus: row.clienteStatus || null,
    });
  }

  for (const row of pagamentoRows) {
    if (map.has(row.clienteId)) continue;
    const cidade = [row.cidade, row.estado].filter(Boolean).join('/') || '';
    const payCode = buildPayCode({ pagamentoId: row.pagamentoId, clienteId: row.clienteId });
    map.set(row.clienteId, {
      clienteId: row.clienteId,
      taxaId: null,
      pagamentoId: row.pagamentoId,
      company: row.razaoSocial || row.nomeFantasia || 'Cliente não informado',
      cnpj: row.documento || '',
      email: row.email || '',
      telefone: row.celular || row.telefone || '',
      responsavel: row.responsavelNome || '',
      cidade,
      descricao: row.descricao || 'Taxa SICAF CADBRASIL',
      valor: toNumber(row.valor),
      formaPagamento: row.formaPagamento || '—',
      dataVencimento: row.dataVencimento,
      vencimentoFormatado: formatDateBr(row.dataVencimento),
      pendenteDesde: row.pendenteDesde,
      pendenteDesdeFormatado: formatDateBr(row.pendenteDesde),
      diasPendente: calcDiasPendente(row.pendenteDesde),
      status: mapStatusUi(row.status, row.dataVencimento),
      severidade: calcSeveridade(calcDiasPendente(row.pendenteDesde), mapStatusUi(row.status, row.dataVencimento)),
      payCode,
      payLink: buildPayLink({ pagamentoId: row.pagamentoId, clienteId: row.clienteId }),
      origem: 'pagamento',
      clienteStatus: row.clienteStatus || null,
    });
  }

  return Array.from(map.values()).sort(
    (a, b) => new Date(a.pendenteDesde || 0).getTime() - new Date(b.pendenteDesde || 0).getTime(),
  );
}

function applyFiltros(rows, filtros) {
  const q = String(filtros.q || '').trim().toLowerCase();
  const cobrado = String(filtros.cobrado || 'todos').toLowerCase();
  const status = String(filtros.status || 'todos').toLowerCase();
  const diasMin = parseInt(filtros.diasMin, 10);
  const semEmail = String(filtros.semEmail || 'todos').toLowerCase();
  const severidade = String(filtros.severidade || 'todos').toLowerCase();
  const clienteId = parseInt(filtros.clienteId, 10);

  return rows.filter((row) => {
    if (Number.isFinite(clienteId) && clienteId > 0 && row.clienteId !== clienteId) return false;

    if (q) {
      const hay = [row.company, row.cnpj, row.email, row.responsavel].join(' ').toLowerCase();
      const digits = q.replace(/\D/g, '');
      const cnpjDigits = (row.cnpj || '').replace(/\D/g, '');
      const matchText = hay.includes(q);
      const matchCnpj = digits.length >= 4 && cnpjDigits.includes(digits);
      if (!matchText && !matchCnpj) return false;
    }

    if (cobrado === 'sim' && !row.foiCobrado) return false;
    if (cobrado === 'nao' && row.foiCobrado) return false;

    if (status === 'vencido' && row.status !== 'Vencido') return false;
    if (status === 'aguardando' && row.status !== 'Aguardando') return false;

    if (Number.isFinite(diasMin) && diasMin > 0 && row.diasPendente < diasMin) return false;

    if (semEmail === 'sim' && row.email) return false;
    if (semEmail === 'nao' && !row.email) return false;

    if (severidade !== 'todos' && row.severidade !== severidade) return false;

    return true;
  });
}

/**
 * @param {object} [opts]
 * @param {number} [opts.page]
 * @param {number} [opts.pageSize]
 * @param {string} [opts.q]
 * @param {string} [opts.cobrado] - todos | sim | nao
 * @param {string} [opts.status] - todos | vencido | aguardando
 * @param {number|string} [opts.diasMin]
 * @param {string} [opts.semEmail] - todos | sim | nao
 */
async function listClientesCobrancaPendentes(opts = {}) {
  const db = getDb();
  if (!db) return { ok: false, error: 'Banco de dados não disponível' };

  await ensureCobrancasTable(db);

  const page = Math.max(1, parseInt(opts.page, 10) || 1);
  const pageSize = Math.min(50, Math.max(5, parseInt(opts.pageSize, 10) || 15));

  const [taxaRows, pagamentoRows] = await Promise.all([
    loadTaxasPendentesRows(db),
    loadPagamentosPendentesRows(db),
  ]);

  let merged = mergePendencias(taxaRows, pagamentoRows);
  const clienteIds = merged.map((r) => r.clienteId);
  const elegibilidadeMap = await loadClienteCobrancaElegibilidadeMap(db, clienteIds);
  merged = filtrarClientesElegiveisCobranca(merged, elegibilidadeMap);
  const cobrancaMap = await loadCobrancaResumoMap(db, merged.map((r) => r.clienteId));

  merged = merged.map((row) => {
    const cob = cobrancaMap[row.clienteId] || {
      ultimaCobrancaEm: null,
      ultimaCobrancaFormatada: '',
      totalCobrancas: 0,
      foiCobrado: false,
    };
    return { ...row, ...cob };
  });

  const filtrados = applyFiltros(merged, opts);
  const total = filtrados.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, totalPages);
  const offset = (safePage - 1) * pageSize;
  const clientes = filtrados.slice(offset, offset + pageSize);

  const resumo = {
    total,
    totalVencidos: filtrados.filter((r) => r.status === 'Vencido').length,
    totalAguardando: filtrados.filter((r) => r.status === 'Aguardando').length,
    totalCobrados: filtrados.filter((r) => r.foiCobrado).length,
    totalNaoCobrados: filtrados.filter((r) => !r.foiCobrado).length,
    totalSemEmail: filtrados.filter((r) => !r.email).length,
    valorTotal: Math.round(filtrados.reduce((acc, r) => acc + r.valor, 0) * 100) / 100,
    totalCriticos: filtrados.filter((r) => r.severidade === 'critica').length,
    mediaAtrasoDias: filtrados.length
      ? Math.round(filtrados.reduce((acc, r) => acc + r.diasPendente, 0) / filtrados.length)
      : 0,
  };

  return {
    ok: true,
    clientes,
    pagination: {
      page: safePage,
      pageSize,
      total,
      totalPages,
    },
    resumo,
  };
}

async function loadAllClientesCobrancaPendentes() {
  const db = getDb();
  if (!db) return [];

  await ensureCobrancasTable(db);

  const [taxaRows, pagamentoRows] = await Promise.all([
    loadTaxasPendentesRows(db),
    loadPagamentosPendentesRows(db),
  ]);

  let merged = mergePendencias(taxaRows, pagamentoRows);
  const clienteIds = merged.map((r) => r.clienteId);
  const elegibilidadeMap = await loadClienteCobrancaElegibilidadeMap(db, clienteIds);
  merged = filtrarClientesElegiveisCobranca(merged, elegibilidadeMap);
  const cobrancaMap = await loadCobrancaResumoMap(db, merged.map((r) => r.clienteId));

  return merged.map((row) => {
    const cob = cobrancaMap[row.clienteId] || {
      ultimaCobrancaEm: null,
      ultimaCobrancaFormatada: '',
      totalCobrancas: 0,
      foiCobrado: false,
    };
    return { ...row, ...cob };
  });
}

async function enviarCobrancaTaxa({
  clienteId,
  taxaId,
  pagamentoId,
  usuarioId,
  mensagemCustom,
  modelo,
  canal,
  disparoMassaId,
  reguaEtapaId,
  skipHistoricoDuplicado,
}) {
  const db = getDb();
  if (!db) return { ok: false, error: 'Banco de dados não disponível' };

  const cid = parseInt(clienteId, 10);
  if (!Number.isFinite(cid) || cid <= 0) {
    return { ok: false, error: 'Cliente inválido' };
  }

  await ensureCobrancasTable(db);

  const cliente = await db('clientes').where('id', cid).first();
  if (!cliente) return { ok: false, error: 'Cliente não encontrado' };

  let taxa = null;
  let pagamentoIdResolved = null;
  const tid = parseInt(taxaId, 10);
  if (Number.isFinite(tid) && tid > 0) {
    taxa = await db('taxas_sicaf').where({ id: tid, cliente_id: cid }).first();
  }
  if (!taxa) {
    taxa = await db('taxas_sicaf')
      .where('cliente_id', cid)
      .whereIn('status', TAXA_ABERTA_STATUSES)
      .orderBy('created_at', 'asc')
      .first();
  }

  if (!taxa && (await hasTable(db, 'pagamentos'))) {
    const pid = parseInt(pagamentoId, 10);
    let pagamento = null;
    if (Number.isFinite(pid) && pid > 0) {
      pagamento = await db('pagamentos').where({ id: pid, cliente_id: cid }).whereNull('deleted_at').first();
    }
    if (!pagamento) {
      pagamento = await db('pagamentos')
        .where('cliente_id', cid)
        .whereNull('deleted_at')
        .whereIn('status', PAGAMENTO_PENDENTE_STATUSES)
        .orderBy('created_at', 'asc')
        .first();
    }
    if (pagamento) {
      pagamentoIdResolved = pagamento.id;
      taxa = {
        id: null,
        valor: pagamento.valor,
        descricao: pagamento.descricao || 'Taxa SICAF CADBRASIL',
        data_vencimento: pagamento.data_vencimento,
        status: pagamento.status,
      };
    }
  }

  if (!taxa) {
    return { ok: false, error: 'Nenhuma taxa ou pagamento pendente encontrado para este cliente' };
  }

  if (!taxa.data_vencimento && taxa.id) {
    const vencMap = await loadPagamentoVencimentoByTaxaMap(db, [taxa.id]);
    const venc = vencMap.get(taxa.id);
    if (venc) {
      taxa = { ...taxa, data_vencimento: venc.dataVencimento };
      if (!pagamentoIdResolved && venc.pagamentoId) {
        pagamentoIdResolved = venc.pagamentoId;
      }
    }
  }

  let pagamentoStatus = null;
  let taxaTemPagamentoQuitado = false;
  if (pagamentoIdResolved && (await hasTable(db, 'pagamentos'))) {
    const pg = await db('pagamentos')
      .where('id', pagamentoIdResolved)
      .whereNull('deleted_at')
      .first();
    pagamentoStatus = pg?.status || null;
    if (pg?.origem === 'sicaf' && pg.origem_id) {
      const paidSet = await loadTaxaIdsComPagamentoQuitado(db, [pg.origem_id]);
      taxaTemPagamentoQuitado = paidSet.has(pg.origem_id);
    }
  }
  if (taxa.id) {
    const paidSet = await loadTaxaIdsComPagamentoQuitado(db, [taxa.id]);
    if (paidSet.has(taxa.id)) taxaTemPagamentoQuitado = true;
  }

  if (
    !isCobrancaRealmentePendente({
      taxaStatus: taxa.status,
      pagamentoStatus,
      taxaTemPagamentoQuitado,
    })
  ) {
    return {
      ok: false,
      error: 'Cliente já quitou esta cobrança — não consta como inadimplente',
    };
  }

  const elegMap = await loadClienteCobrancaElegibilidadeMap(db, [cid]);
  const eleg = elegMap.get(cid);
  if (!eleg?.elegivel) {
    if (eleg?.motivo === 'conta_ou_sicaf_cancelado') {
      return {
        ok: false,
        error: 'Conta cancelada ou SICAF cancelado — cobrança não permitida',
      };
    }
    const status = eleg?.resumo?.pagamentoSicafStatus || 'em dia';
    return {
      ok: false,
      error: `Cliente com SICAF ${status} — não elegível para cobrança (mesma regra do detalhe do cliente)`,
    };
  }

  const {
    ensureClienteEmailExtrasColumns,
    collectClienteEmails,
  } = require('../utils/cliente-emails.util');
  await ensureClienteEmailExtrasColumns(db);
  // Recarrega cliente para pegar e-mails extras recém-criados na tabela.
  const clienteFresh = (await db('clientes').where('id', cid).first()) || cliente;
  const destinatarios = collectClienteEmails(clienteFresh);
  if (!destinatarios.length) {
    return { ok: false, error: 'Cliente sem e-mail cadastrado' };
  }

  const envios = [];
  for (const para of destinatarios) {
    const envio = await sendCobrancaTaxaEmail({
      db,
      cliente: clienteFresh,
      taxa,
      mensagemCustom: mensagemCustom || null,
      to: para,
    });
    envios.push({
      para,
      ok: Boolean(envio.ok),
      error: envio.ok ? null : envio.error || 'Falha no envio',
      simulado: Boolean(envio.simulado),
    });

    if (!skipHistoricoDuplicado) {
      try {
        await db('cobrancas_taxa_sicaf').insert({
          taxa_sicaf_id: taxa.id || null,
          pagamento_id: pagamentoIdResolved,
          cliente_id: cid,
          email_destino: para,
          canal: canal || 'email',
          mensagem: mensagemCustom ? String(mensagemCustom).slice(0, 5000) : null,
          modelo: modelo || null,
          disparo_massa_id: disparoMassaId || null,
          regua_etapa_id: reguaEtapaId || null,
          enviado_por: usuarioId || null,
          sucesso: envio.ok ? 1 : 0,
          erro: envio.ok ? null : String(envio.error || 'Falha no envio').slice(0, 2000),
          enviado_em: new Date(),
        });
      } catch (e) {
        console.warn('[CobrancaTaxa] Falha ao registrar histórico:', e.message);
      }
    }
  }

  const okCount = envios.filter((e) => e.ok).length;
  const sucesso = okCount > 0;
  const emailDestino = destinatarios.join(', ');

  try {
    const falhas = envios.filter((e) => !e.ok).map((e) => e.error).filter(Boolean);
    const hasAudit = await db.schema.hasTable('auditoria_log');
    const detalhes = JSON.stringify({
      taxaId: taxa.id,
      emails: destinatarios,
      envios,
      sucesso,
    });
    const descOk = `Cobrança enviada para ${okCount}/${destinatarios.length} e-mail(s)`;
    const descErro = `Falha cobrança: ${falhas[0] || 'nenhum e-mail enviado'}`;
    if (hasAudit) {
      await db('auditoria_log').insert({
        usuario_id: usuarioId || null,
        cliente_id: cid,
        acao: sucesso ? 'CUSTOM:cobranca_taxa_email' : 'CUSTOM:cobranca_taxa_email_erro',
        descricao: sucesso ? descOk : descErro,
        entidade: 'clientes',
        entidade_id: cid,
        dados_novos: detalhes,
        created_at: new Date(),
      });
    } else {
      await db('historico_acoes').insert({
        cliente_id: cid,
        usuario_id: usuarioId || null,
        acao: sucesso ? descOk : descErro,
        entidade: taxa.id ? 'taxas_sicaf' : 'clientes',
        entidade_id: taxa.id || cid,
        created_at: new Date(),
      });
    }
  } catch (_) {}

  if (!sucesso) {
    const firstErr = envios.find((e) => !e.ok)?.error;
    return {
      ok: false,
      error: firstErr || 'Falha ao enviar e-mail',
      envios,
      para: emailDestino,
    };
  }

  const algumSimulado = envios.some((e) => e.simulado);
  return {
    ok: true,
    message: algumSimulado
      ? `Cobrança registrada para ${okCount} e-mail(s) (SMTP em simulação)`
      : okCount === destinatarios.length
        ? `E-mail de cobrança enviado para ${okCount} destinatário(s)`
        : `Enviado para ${okCount} de ${destinatarios.length} e-mail(s)`,
    simulado: algumSimulado,
    para: emailDestino,
    envios,
    ultimaCobrancaEm: new Date().toISOString(),
    ultimaCobrancaFormatada: formatDateTimeBr(new Date()),
  };
}

async function listCobrancaHistorico(clienteId) {
  const db = getDb();
  if (!db) return { ok: false, error: 'Banco de dados não disponível' };

  const cid = parseInt(clienteId, 10);
  if (!Number.isFinite(cid) || cid <= 0) {
    return { ok: false, error: 'Cliente inválido' };
  }

  await ensureCobrancasTable(db);

  const hasCobrancas = await hasTable(db, 'cobrancas_taxa_sicaf');
  if (!hasCobrancas) {
    return { ok: true, historico: [] };
  }

  const rows = await db('cobrancas_taxa_sicaf as c')
    .leftJoin('usuarios as u', 'u.id', 'c.enviado_por')
    .where('c.cliente_id', cid)
    .orderBy('c.enviado_em', 'desc')
    .limit(40)
    .select(
      'c.id',
      'c.email_destino',
      'c.canal',
      'c.mensagem',
      'c.modelo',
      'c.enviado_em',
      'c.sucesso',
      'c.erro',
      'u.nome as enviadoPorNome',
    );

  const canalLabel = (c) => {
    const map = {
      email: 'E-mail',
      whatsapp: 'WhatsApp',
      sms: 'SMS',
      ligacao: 'Ligação',
    };
    return map[String(c || '').toLowerCase()] || 'E-mail';
  };

  const historico = rows.map((row) => ({
    id: row.id,
    email: row.email_destino,
    enviadoEm: row.enviado_em,
    enviadoEmFormatado: formatDateTimeBr(row.enviado_em),
    sucesso: !!row.sucesso,
    erro: row.erro || null,
    enviadoPor: row.enviadoPorNome || 'Sistema',
    canal: canalLabel(row.canal),
    descricao: row.sucesso
      ? `Cobrança via ${canalLabel(row.canal)}${row.email_destino ? ` — ${row.email_destino}` : ''}`
      : `Falha ao enviar cobrança: ${row.erro || 'erro desconhecido'}`,
  }));

  return { ok: true, historico };
}

async function resolveClienteIdFromPayCode(db, parsed) {
  if (parsed.type === 'cliente') return parsed.id;

  if (parsed.type === 'taxa') {
    const taxa = await db('taxas_sicaf').where('id', parsed.id).first();
    return taxa?.cliente_id || null;
  }

  if (parsed.type === 'pagamento') {
    if (await hasTable(db, 'pagamentos')) {
      const pg = await db('pagamentos').where('id', parsed.id).whereNull('deleted_at').first();
      if (pg?.cliente_id) return pg.cliente_id;
    }
    if (await hasTable(db, 'pagamentos_gerencianet')) {
      const pg = await db('pagamentos_gerencianet').where('id', parsed.id).first();
      if (pg?.cliente_id) return pg.cliente_id;
    }
  }

  return null;
}

function mapPendenciaToGuia(item) {
  const competencia =
    item.mesReferencia != null && item.anoReferencia
      ? `${String(item.mesReferencia).padStart(2, '0')}/${item.anoReferencia}`
      : String(item.anoReferencia || item.descricao || '—');

  return {
    id: `${item.tipo}-${item.id}`,
    tipoKey: item.tipo || 'personalizado',
    tipo: mapGuiaTipoLabel(item.tipo),
    descricao: item.descricao || mapGuiaTipoLabel(item.tipo),
    competencia,
    vencimento: item.dataVencimento ? formatDateBr(item.dataVencimento) : '—',
    vencimentoIso: item.dataVencimento || null,
    valor: toNumber(item.valor),
    status: mapGuiaStatus(item),
    dataPagamento: item.dataPagamento ? formatDateBr(item.dataPagamento) : null,
    pagamentoId: item.pagamentoId || null,
    taxaId: item.tipo === 'sicaf' ? item.id : null,
    boletoId: item.tipo === 'manutencao' ? item.id : null,
    formaPagamento: item.formaPagamento || null,
    pixCopiaCola: item.qrcodeText || null,
    pixQrImage: item.qrcodeImage || null,
    linhaDigitavel: item.barcode || null,
    // Só o arquivo real do provedor — item.linkBoleto aponta para a própria página /pay.
    linkBoleto: item.linkBoletoBanco || null,
    linkPdf: item.linkPdf || null,
    protocolo: item.protocolo || null,
  };
}

async function getPublicPayPage(code) {
  const ctx = await resolvePublicPayContext(code);
  if (!ctx.ok) return ctx;
  return buildPublicPayPagePayload(ctx);
}

module.exports = {
  listClientesCobrancaPendentes,
  loadAllClientesCobrancaPendentes,
  enviarCobrancaTaxa,
  ensureCobrancasTable,
  listCobrancaHistorico,
  getPublicPayGate,
  verifyPublicPayAccess,
  getPublicPayPage,
  gerarPixPublicPay,
  gerarBoletoPublicPay,
  regenerarCobrancaPublicPay,
  buildPayLink,
  buildPayCode,
  parsePayCode,
};
