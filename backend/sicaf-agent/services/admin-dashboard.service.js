/**
 * Dashboard administrativo — KPIs e visão executiva com dados reais do banco v2.
 */
const { getDb } = require('../database/connection');

function toNumber(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

function aggregateNumber(row, preferredKey = 'total') {
  if (!row || typeof row !== 'object') return 0;
  const pref = row[preferredKey];
  if (pref !== undefined && pref !== null && pref !== '') return toNumber(pref);
  const lk = String(preferredKey).toLowerCase();
  const alt = Object.keys(row).find((k) => String(k).toLowerCase() === lk);
  if (alt) return toNumber(row[alt]);
  const keys = Object.keys(row);
  if (keys.length === 1) return toNumber(row[keys[0]]);
  return 0;
}

function formatCurrencyBR(value) {
  return toNumber(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatMesAnoLegendaBR(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
}

function formatDateBR(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('pt-BR');
}

function formatTimeBR(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function calcChangePercent(current, previous) {
  const cur = toNumber(current);
  const prev = toNumber(previous);
  if (prev === 0) return cur > 0 ? 100 : 0;
  return Math.round(((cur - prev) / prev) * 100);
}

async function safeDashboardQuery(fallback, fn) {
  try {
    return await fn();
  } catch (e) {
    console.warn('[AdminDashboard] Consulta ignorada:', e.message);
    return fallback;
  }
}

/** Cache de existência de tabelas (evita 13 round-trips a cada abertura do /admin). */
const _tableFlagsCache = { at: 0, flags: null };
const TABLE_FLAGS_TTL_MS = 10 * 60 * 1000;

/** Cache curto do payload executive (abre /admin bem mais rápido em reloads). */
const _dashboardPayloadCache = new Map();
const DASHBOARD_CACHE_TTL_MS = 20 * 1000;

async function hasDashboardTable(db, tableName) {
  return safeDashboardQuery(false, () => db.schema.hasTable(tableName));
}

async function getDashboardFlags(db) {
  const now = Date.now();
  if (_tableFlagsCache.flags && now - _tableFlagsCache.at < TABLE_FLAGS_TTL_MS) {
    return _tableFlagsCache.flags;
  }
  const [
    hasUsuarios,
    hasClientes,
    hasSicaf,
    hasManutencoes,
    hasManutBoletos,
    hasTaxas,
    hasCertidoes,
    hasLicitacoes,
    hasTickets,
    hasAuditoria,
    hasTracking,
    hasNiveis,
    hasDocumentos,
  ] = await Promise.all([
    hasDashboardTable(db, 'usuarios'),
    hasDashboardTable(db, 'clientes'),
    hasDashboardTable(db, 'sicaf_cadastros'),
    hasDashboardTable(db, 'manutencoes'),
    hasDashboardTable(db, 'manutencao_boletos'),
    hasDashboardTable(db, 'taxas_sicaf'),
    hasDashboardTable(db, 'certidoes'),
    hasDashboardTable(db, 'licitacoes'),
    hasDashboardTable(db, 'tickets'),
    hasDashboardTable(db, 'auditoria_log'),
    hasDashboardTable(db, 'tracking_sessoes'),
    hasDashboardTable(db, 'sicaf_niveis'),
    hasDashboardTable(db, 'documentos'),
  ]);
  const flags = {
    hasUsuarios,
    hasClientes,
    hasSicaf,
    hasManutencoes,
    hasManutBoletos,
    hasTaxas,
    hasCertidoes,
    hasLicitacoes,
    hasTickets,
    hasAuditoria,
    hasTracking,
    hasNiveis,
    hasDocumentos,
    taxaPagaAliasWhere:
      "(LOWER(TRIM(CAST(t.status AS CHAR))) IN ('pago','paga','aprovado','aprovada') OR t.status IN ('Pago','Paga','pago','paga','Aprovado','Aprovada','aprovado','aprovada'))",
  };
  _tableFlagsCache.flags = flags;
  _tableFlagsCache.at = now;
  return flags;
}

function dashboardCacheKey(period) {
  return `${period.id}|${period.start}|${period.end}`;
}

const RECEITA_MANUT_PAGO_WHERE =
  "(LOWER(TRIM(CAST(manutencao_boletos.status AS CHAR))) IN ('pago','aprovado') OR manutencao_boletos.status IN ('Pago','pago','Aprovado','aprovado'))";
const RECEITA_MANUT_REF_DIA =
  'DATE(COALESCE(manutencao_boletos.data_pagamento, manutencao_boletos.data_vencimento, manutencao_boletos.created_at))';

const RECEITA_SICAF_PAGO_WHERE =
  "(LOWER(TRIM(CAST(taxas_sicaf.status AS CHAR))) IN ('pago','paga','aprovado','aprovada') OR taxas_sicaf.status IN ('Pago','Paga','pago','paga','Aprovado','Aprovada','aprovado','aprovada'))";
const RECEITA_SICAF_REF_DIA = 'DATE(COALESCE(taxas_sicaf.data_pagamento, taxas_sicaf.created_at))';

const DIAS_SEMANA = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

function diaLabel(offsetFromToday) {
  const d = new Date();
  d.setDate(d.getDate() - offsetFromToday);
  if (offsetFromToday === 0) return 'Hoje';
  return DIAS_SEMANA[d.getDay()];
}

function parseYmd(value) {
  const raw = String(value || '').trim();
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return new Date(NaN);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function formatYmd(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${mo}-${day}`;
}

function resolveDashboardPeriod(periodo, dataIni, dataFim) {
  const id = String(periodo || 'hoje').trim() || 'hoje';
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  let start = new Date(today);
  let end = new Date(today);

  if (id === 'ontem') {
    start.setDate(start.getDate() - 1);
    end = new Date(start);
  } else if (id === '7d') {
    start.setDate(start.getDate() - 6);
  } else if (id === '15d') {
    start.setDate(start.getDate() - 14);
  } else if (id === '30d') {
    start.setDate(start.getDate() - 29);
  } else if (id === 'custom') {
    const ini = dataIni ? parseYmd(dataIni) : new Date(start);
    const fim = dataFim ? parseYmd(dataFim) : new Date(end);
    if (!Number.isNaN(ini.getTime())) start = ini;
    if (!Number.isNaN(fim.getTime())) end = fim;
    if (start > end) {
      const tmp = start;
      start = end;
      end = tmp;
    }
  }

  const days = Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000) + 1);
  const prevEnd = new Date(start);
  prevEnd.setDate(prevEnd.getDate() - 1);
  const prevStart = new Date(prevEnd);
  prevStart.setDate(prevStart.getDate() - (days - 1));

  const presetLabels = {
    hoje: 'Hoje',
    ontem: 'Ontem',
    '7d': 'Últimos 7 dias',
    '15d': 'Últimos 15 dias',
    '30d': 'Últimos 30 dias',
    custom: 'Período personalizado',
  };

  const startYmd = formatYmd(start);
  const endYmd = formatYmd(end);
  const sameDay = startYmd === endYmd;

  return {
    id,
    label: presetLabels[id] || presetLabels.hoje,
    start: startYmd,
    end: endYmd,
    prevStart: formatYmd(prevStart),
    prevEnd: formatYmd(prevEnd),
    days,
    changeLabel: days === 1 ? 'vs dia anterior' : `vs ${days} dias anteriores`,
    rangeLabel: sameDay ? formatDateBR(start) : `${formatDateBR(start)} — ${formatDateBR(end)}`,
  };
}

function chartDayLabel(ymd, bucketCount) {
  const todayYmd = formatYmd(new Date());
  if (ymd === todayYmd) return 'Hoje';
  const d = parseYmd(ymd);
  if (Number.isNaN(d.getTime())) return ymd;
  if (bucketCount <= 7) return DIAS_SEMANA[d.getDay()];
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' });
}

const RECEITA_MANUT_REF_TS =
  'COALESCE(manutencao_boletos.data_pagamento, manutencao_boletos.data_vencimento, manutencao_boletos.created_at)';
const RECEITA_SICAF_REF_TS = 'COALESCE(taxas_sicaf.data_pagamento, taxas_sicaf.created_at)';

async function sumFaturamentoBetween(db, start, end, flags) {
  const startAt = dayRangeStart(start);
  const endEx = dayRangeEndExclusive(end);
  const [manut, sicaf] = await Promise.all([
    flags.hasManutBoletos
      ? safeDashboardQuery(null, () =>
          db('manutencao_boletos')
            .whereRaw(RECEITA_MANUT_PAGO_WHERE)
            .whereRaw(`${RECEITA_MANUT_REF_TS} >= ?`, [startAt])
            .whereRaw(`${RECEITA_MANUT_REF_TS} < ?`, [endEx])
            .sum({ total: 'valor' })
            .first(),
        ).then((row) => aggregateNumber(row))
      : Promise.resolve(0),
    flags.hasTaxas
      ? safeDashboardQuery(null, () =>
          db('taxas_sicaf')
            .whereRaw(RECEITA_SICAF_PAGO_WHERE)
            .whereRaw(`${RECEITA_SICAF_REF_TS} >= ?`, [startAt])
            .whereRaw(`${RECEITA_SICAF_REF_TS} < ?`, [endEx])
            .sum({ total: 'valor' })
            .first(),
        ).then((row) => aggregateNumber(row))
      : Promise.resolve(0),
  ]);
  return Math.round((manut + sicaf) * 100) / 100;
}

async function buildFaturamentoChartForRange(db, start, end, flags) {
  const buckets = new Map();
  for (let d = parseYmd(start); !Number.isNaN(d.getTime()) && d <= parseYmd(end); d.setDate(d.getDate() + 1)) {
    buckets.set(formatYmd(d), 0);
  }
  if (!buckets.size) return [];

  const mergeRows = (rows) => {
    for (const row of rows) {
      const raw = row.dia;
      const key =
        typeof raw === 'string'
          ? raw.slice(0, 10)
          : raw instanceof Date
            ? formatYmd(raw)
            : formatYmd(new Date(raw));
      if (buckets.has(key)) buckets.set(key, (buckets.get(key) || 0) + toNumber(row.total));
    }
  };

  const startAt = dayRangeStart(start);
  const endEx = dayRangeEndExclusive(end);

  const [manutRows, sicafRows] = await Promise.all([
    flags.hasManutBoletos
      ? safeDashboardQuery([], () =>
          db('manutencao_boletos')
            .whereRaw(RECEITA_MANUT_PAGO_WHERE)
            .whereRaw(`${RECEITA_MANUT_REF_TS} >= ?`, [startAt])
            .whereRaw(`${RECEITA_MANUT_REF_TS} < ?`, [endEx])
            .select(db.raw(`DATE(${RECEITA_MANUT_REF_TS}) as dia`), db.raw('SUM(valor) as total'))
            .groupByRaw(`DATE(${RECEITA_MANUT_REF_TS})`),
        )
      : Promise.resolve([]),
    flags.hasTaxas
      ? safeDashboardQuery([], () =>
          db('taxas_sicaf')
            .whereRaw(RECEITA_SICAF_PAGO_WHERE)
            .whereRaw(`${RECEITA_SICAF_REF_TS} >= ?`, [startAt])
            .whereRaw(`${RECEITA_SICAF_REF_TS} < ?`, [endEx])
            .select(db.raw(`DATE(${RECEITA_SICAF_REF_TS}) as dia`), db.raw('SUM(valor) as total'))
            .groupByRaw(`DATE(${RECEITA_SICAF_REF_TS})`),
        )
      : Promise.resolve([]),
  ]);
  mergeRows(manutRows);
  mergeRows(sicafRows);

  const count = buckets.size;
  return [...buckets.entries()].map(([ymd, v]) => ({
    d: chartDayLabel(ymd, count),
    v: Math.round(v * 100) / 100,
  }));
}

function dayRangeStart(ymd) {
  return `${ymd} 00:00:00`;
}

function dayRangeEndExclusive(ymd) {
  const d = parseYmd(ymd);
  if (Number.isNaN(d.getTime())) return `${ymd} 23:59:59`;
  d.setDate(d.getDate() + 1);
  return `${formatYmd(d)} 00:00:00`;
}

async function enrichExecutiveWithPeriod(db, executive, period, flags) {
  const { start, end, prevStart, prevEnd, changeLabel } = period;
  const startAt = dayRangeStart(start);
  const endEx = dayRangeEndExclusive(end);
  const prevStartAt = dayRangeStart(prevStart);
  const prevEndEx = dayRangeEndExclusive(prevEnd);

  const [fatPeriodo, fatAnterior, chart, novosPeriodo, novosAnterior, novosPagos, sessions, converted, receitaGads] =
    await Promise.all([
      sumFaturamentoBetween(db, start, end, flags),
      sumFaturamentoBetween(db, prevStart, prevEnd, flags),
      buildFaturamentoChartForRange(db, start, end, flags),
      flags.hasClientes
        ? safeDashboardQuery(0, () =>
            db('clientes')
              .where('created_at', '>=', startAt)
              .where('created_at', '<', endEx)
              .count({ total: '*' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
      flags.hasClientes
        ? safeDashboardQuery(0, () =>
            db('clientes')
              .where('created_at', '>=', prevStartAt)
              .where('created_at', '<', prevEndEx)
              .count({ total: '*' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
      flags.hasClientes && flags.hasTaxas
        ? safeDashboardQuery(0, () =>
            db('clientes as c')
              .innerJoin('taxas_sicaf as t', 't.cliente_id', 'c.id')
              .where('c.created_at', '>=', startAt)
              .where('c.created_at', '<', endEx)
              .whereRaw(flags.taxaPagaAliasWhere)
              .countDistinct({ total: 'c.id' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
      flags.hasTracking
        ? safeDashboardQuery(0, () =>
            db('tracking_sessoes')
              .whereNotNull('gclid')
              .where('created_at', '>=', startAt)
              .where('created_at', '<', endEx)
              .count({ total: '*' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
      flags.hasTracking
        ? safeDashboardQuery(0, () =>
            db('tracking_sessoes')
              .whereNotNull('gclid')
              .where('converted', 1)
              .where('created_at', '>=', startAt)
              .where('created_at', '<', endEx)
              .count({ total: '*' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
      flags.hasTracking
        ? safeDashboardQuery(0, () =>
            db('tracking_sessoes')
              .whereNotNull('gclid')
              .where('created_at', '>=', startAt)
              .where('created_at', '<', endEx)
              .sum({ total: 'conversion_value' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
    ]);

  const chartData = chart.length ? chart : [{ d: period.label, v: fatPeriodo }];
  const chartTotal = chartData.reduce((acc, row) => acc + row.v, 0);

  executive.faturamento = {
    hoje: fatPeriodo,
    ontem: fatAnterior,
    mes: fatPeriodo,
    mesAnterior: fatAnterior,
    changeHoje: calcChangePercent(fatPeriodo, fatAnterior),
    changeMes: calcChangePercent(fatPeriodo, fatAnterior),
    chart7d: chartData,
    total7d: Math.round(chartTotal * 100) / 100,
  };

  executive.novosClientes = {
    hoje: novosPeriodo,
    ontem: novosAnterior,
    mes: novosPeriodo,
    pagos: novosPagos,
    pendentes: Math.max(0, novosPeriodo - novosPagos),
    changeHoje: calcChangePercent(novosPeriodo, novosAnterior),
  };

  const conversao = sessions > 0 ? Math.round((converted / sessions) * 1000) / 10 : 0;
  const roas = sessions > 0 && receitaGads > 0 ? Math.round((receitaGads / sessions) * 10) / 10 : null;
  executive.googleAds = {
    conversao,
    roas,
    sessions,
    converted,
  };

  if (flags.hasTracking || flags.hasTickets || flags.hasClientes) {
    const [palavrasRows, equipeRows, visitas, cadastros, pagaram] = await Promise.all([
      flags.hasTracking
        ? safeDashboardQuery([], () =>
            db('tracking_sessoes')
              .whereNotNull('utm_term')
              .where('utm_term', '!=', '')
              .where(function () {
                this.whereNotNull('gclid').orWhere('utm_source', 'google');
              })
              .where('created_at', '>=', startAt)
              .where('created_at', '<', endEx)
              .select(
                db.raw('utm_term as palavra'),
                db.raw('COUNT(*) as clicks'),
                db.raw('SUM(CASE WHEN converted = 1 THEN 1 ELSE 0 END) as pagos'),
                db.raw('SUM(COALESCE(conversion_value, 0)) as receita'),
              )
              .groupBy('utm_term')
              .orderBy('receita', 'desc')
              .limit(4),
          )
        : Promise.resolve([]),
      flags.hasTickets && flags.hasUsuarios
        ? safeDashboardQuery([], () =>
            db('tickets as t')
              .innerJoin('usuarios as u', 'u.id', 't.atribuido_a')
              .whereIn('t.status', ['aberto', 'em_andamento', 'resolvido', 'fechado'])
              .where('t.created_at', '>=', startAt)
              .where('t.created_at', '<', endEx)
              .groupBy('u.id', 'u.nome')
              .select(
                'u.nome',
                db.raw('COUNT(t.id) as tickets'),
                db.raw(
                  "ROUND(100 * SUM(CASE WHEN t.status IN ('resolvido','fechado') AND (t.sla_minutos_restantes >= 0 OR t.sla_minutos_restantes IS NULL) THEN 1 ELSE 0 END) / NULLIF(COUNT(t.id), 0), 0) as sla_pct",
                ),
                db.raw('ROUND(AVG(TIMESTAMPDIFF(MINUTE, t.created_at, COALESCE(t.fechado_em, NOW()))), 0) as media_min'),
              )
              .orderBy('tickets', 'desc')
              .limit(4),
          )
        : Promise.resolve([]),
      flags.hasTracking
        ? safeDashboardQuery(0, () =>
            db('tracking_sessoes')
              .where('created_at', '>=', startAt)
              .where('created_at', '<', endEx)
              .count({ total: '*' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
      flags.hasClientes
        ? Promise.resolve(novosPeriodo)
        : Promise.resolve(0),
      flags.hasTaxas
        ? safeDashboardQuery(0, () =>
            db('taxas_sicaf')
              .whereRaw(RECEITA_SICAF_PAGO_WHERE)
              .whereRaw(`${RECEITA_SICAF_REF_TS} >= ?`, [startAt])
              .whereRaw(`${RECEITA_SICAF_REF_TS} < ?`, [endEx])
              .countDistinct({ total: 'cliente_id' })
              .first(),
          ).then((row) => aggregateNumber(row))
        : Promise.resolve(0),
    ]);

    if (flags.hasTracking) {
      executive.palavras = palavrasRows.map((row) => ({
        palavra: row.palavra,
        clicks: toNumber(row.clicks),
        pagos: toNumber(row.pagos),
        receita: toNumber(row.receita),
      }));
    }
    if (flags.hasTickets && flags.hasUsuarios) {
      executive.equipe = equipeRows.map((row) => ({
        nome: row.nome || 'Equipe',
        tickets: toNumber(row.tickets),
        sla: `${toNumber(row.sla_pct)}%`,
        mediaMin: toNumber(row.media_min),
      }));
    }
    executive.funil = [
      { etapa: 'Visitou site', v: visitas },
      { etapa: 'Cadastrou', v: cadastros },
      { etapa: 'Pagou', v: pagaram },
      ...(executive.funil || []).slice(3),
    ];
  }

  executive.periodo = {
    ...period,
    changeLabel,
  };
}

async function getAdminDashboard(options = {}) {
  try {
    return await loadAdminDashboardData(options);
  } catch (e) {
    console.error('[AdminDashboard] Erro fatal:', e);
    return { ok: false, error: e.message || 'Erro ao carregar dashboard' };
  }
}

async function loadAlertasExecutive(db, flags) {
  const tasks = [];

  if (flags.hasCertidoes && flags.hasClientes) {
    tasks.push(
      safeDashboardQuery([], () =>
        db('certidoes as ce')
          .leftJoin('clientes as c', 'c.id', 'ce.cliente_id')
          .leftJoin('tipo_certidoes as tc', 'tc.id', 'ce.tipo_certidao_id')
          .whereRaw('ce.data_validade >= CURDATE()')
          .whereRaw('ce.data_validade < DATE_ADD(CURDATE(), INTERVAL 8 DAY)')
          .whereNot('ce.status', 'Vencida')
          .select('c.razao_social', 'c.nome_fantasia', 'ce.data_validade', 'tc.nome as tipo_nome')
          .orderBy('ce.data_validade', 'asc')
          .limit(2),
      ).then((rows) =>
        rows.map((row) => {
          const dias = Math.max(
            0,
            Math.ceil((new Date(row.data_validade).getTime() - Date.now()) / (1000 * 60 * 60 * 24)),
          );
          return {
            tipo: `${row.tipo_nome || 'Certidão'} vencendo`,
            cliente: row.razao_social || row.nome_fantasia || 'Cliente',
            em: dias === 0 ? 'Hoje' : `${dias} dias`,
            tom: dias <= 3 ? 'rose' : 'amber',
          };
        }),
      ),
    );
  }

  if (flags.hasManutBoletos && flags.hasClientes) {
    tasks.push(
      safeDashboardQuery([], () =>
        db('manutencao_boletos as b')
          .leftJoin('clientes as c', 'c.id', 'b.cliente_id')
          .whereIn('b.status', ['Atrasado', 'Vencido'])
          .select('c.razao_social', 'c.nome_fantasia', 'b.data_vencimento')
          .orderBy('b.data_vencimento', 'asc')
          .limit(1),
      ).then((rows) =>
        rows.map((row) => ({
          tipo: 'Boleto vencido',
          cliente: row.razao_social || row.nome_fantasia || 'Cliente',
          em: formatDateBR(row.data_vencimento) || '—',
          tom: 'amber',
        })),
      ),
    );
  }

  if (flags.hasTickets && flags.hasClientes) {
    tasks.push(
      safeDashboardQuery([], () =>
        db('tickets as t')
          .leftJoin('clientes as c', 'c.id', 't.cliente_id')
          .whereIn('t.status', ['aberto', 'em_andamento'])
          .where(function () {
            this.where('t.sla_minutos_restantes', '<=', 0).orWhereRaw(
              't.sla_prazo IS NOT NULL AND t.sla_prazo < NOW()',
            );
          })
          .select('t.titulo', 'c.razao_social', 'c.nome_fantasia', 't.sla_minutos_restantes')
          .orderBy('t.created_at', 'asc')
          .limit(1),
      ).then((rows) =>
        rows.map((row) => ({
          tipo: 'Ticket sem resposta',
          cliente: row.razao_social || row.nome_fantasia || row.titulo || 'Cliente',
          em: row.sla_minutos_restantes <= 0 ? 'SLA estourado' : 'SLA crítico',
          tom: 'rose',
        })),
      ),
    );
  }

  if (flags.hasSicaf && flags.hasClientes) {
    tasks.push(
      safeDashboardQuery([], () =>
        db('sicaf_cadastros as s')
          .leftJoin('clientes as c', 'c.id', 's.cliente_id')
          .where('s.status', 'Pendente')
          .select('c.razao_social', 'c.nome_fantasia', 's.updated_at')
          .orderBy('s.updated_at', 'desc')
          .limit(1),
      ).then((rows) =>
        rows.map((row) => ({
          tipo: 'SICAF Pendente',
          cliente: row.razao_social || row.nome_fantasia || 'Cliente',
          em: 'Hoje',
          tom: 'amber',
        })),
      ),
    );
  }

  if (!tasks.length) return [];
  const groups = await Promise.all(tasks);
  return groups.flat().slice(0, 6);
}

async function loadAdminDashboardData(options = {}) {
  const period = resolveDashboardPeriod(options.periodo, options.dataIni, options.dataFim);
  const db = getDb();
  if (!db) return { ok: false, error: 'Banco de dados não disponível' };

  const cacheKey = dashboardCacheKey(period);
  const cached = _dashboardPayloadCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DASHBOARD_CACHE_TTL_MS) {
    return cached.payload;
  }

  const flags = await getDashboardFlags(db);
  const {
    hasClientes,
    hasSicaf,
    hasManutencoes,
    hasManutBoletos,
    hasTaxas,
    hasCertidoes,
    hasTickets,
    hasNiveis,
    hasDocumentos,
    taxaPagaAliasWhere,
  } = flags;

  const scalar = async (fallback, queryFn, key = 'total') => {
    const row = await safeDashboardQuery(null, queryFn);
    return row ? aggregateNumber(row, key) : fallback;
  };
  const scalarWhen = (cond, queryFn, key = 'total') => (cond ? scalar(0, queryFn, key) : Promise.resolve(0));

  const [
    ticketsAbertos,
    ticketsForaSla,
    chamadasPendentes,
    chamadasPendentesOntem,
    certidoesVencidas,
    certidoesVencidasSemana,
    inadimplenciaManut,
    inadimplenciaSicaf,
    clientesInadimplentes,
    sicafAtivos,
    sicafPendentes,
    sicafVencendo7d,
    sicafNiveisAmarelo,
    sicafNiveisVermelho,
    docsEnviados,
    renovaram,
    manutencaoTotal,
    alertas,
  ] = await Promise.all([
    scalarWhen(hasTickets, () => db('tickets').whereIn('status', ['aberto', 'em_andamento']).count({ total: '*' }).first()),
    scalarWhen(hasTickets, () =>
      db('tickets')
        .whereIn('status', ['aberto', 'em_andamento'])
        .where(function () {
          this.where('sla_minutos_restantes', '<=', 0).orWhereRaw('sla_prazo IS NOT NULL AND sla_prazo < NOW()');
        })
        .count({ total: '*' })
        .first(),
    ),
    scalarWhen(hasTickets, () => db('tickets').where('status', 'aguardando_cliente').count({ total: '*' }).first()),
    scalarWhen(hasTickets, () =>
      db('tickets')
        .where('status', 'aguardando_cliente')
        .where('updated_at', '>=', db.raw('DATE_SUB(CURDATE(), INTERVAL 1 DAY)'))
        .where('updated_at', '<', db.raw('CURDATE()'))
        .count({ total: '*' })
        .first(),
    ),
    scalarWhen(hasCertidoes, () =>
      db('certidoes')
        .where(function () {
          this.where('status', 'Vencida').orWhere('data_validade', '<', db.raw('CURDATE()'));
        })
        .count({ total: '*' })
        .first(),
    ),
    scalarWhen(hasCertidoes, () =>
      db('certidoes')
        .where('data_validade', '>=', db.raw('DATE_SUB(CURDATE(), INTERVAL 7 DAY)'))
        .where('data_validade', '<', db.raw('CURDATE()'))
        .count({ total: '*' })
        .first(),
    ),
    scalarWhen(hasManutBoletos, () =>
      db('manutencao_boletos').whereIn('status', ['Atrasado', 'Vencido']).sum({ total: 'valor' }).first(),
    ),
    scalarWhen(hasTaxas, () =>
      db('taxas_sicaf').whereIn('status', ['Atrasado', 'Vencido']).sum({ total: 'valor' }).first(),
    ),
    scalarWhen(hasManutBoletos || hasTaxas, async () => {
      const ids = new Set();
      if (hasManutBoletos) {
        const rows = await db('manutencao_boletos')
          .whereIn('status', ['Atrasado', 'Vencido'])
          .distinct('cliente_id');
        rows.forEach((r) => ids.add(r.cliente_id));
      }
      if (hasTaxas) {
        const rows = await db('taxas_sicaf').whereIn('status', ['Atrasado', 'Vencido']).distinct('cliente_id');
        rows.forEach((r) => ids.add(r.cliente_id));
      }
      return { total: ids.size };
    }),
    scalarWhen(hasSicaf, () => db('sicaf_cadastros').where('status', 'Ativo').count({ total: '*' }).first()),
    scalarWhen(hasSicaf, () => db('sicaf_cadastros').where('status', 'Pendente').count({ total: '*' }).first()),
    scalarWhen(hasSicaf, () =>
      db('sicaf_cadastros')
        .whereNotNull('data_validade')
        .where('data_validade', '>=', db.raw('CURDATE()'))
        .where('data_validade', '<=', db.raw('DATE_ADD(CURDATE(), INTERVAL 7 DAY)'))
        .count({ total: '*' })
        .first(),
    ),
    scalarWhen(hasNiveis, () =>
      db('sicaf_niveis')
        .where(function () {
          this.whereRaw("LOWER(COALESCE(status,'')) LIKE '%pendente%'")
            .orWhereRaw("LOWER(COALESCE(status,'')) LIKE '%vencendo%'")
            .orWhereRaw("LOWER(COALESCE(status,'')) LIKE '%a vencer%'");
        })
        .count({ total: '*' })
        .first(),
    ),
    scalarWhen(hasNiveis, () =>
      db('sicaf_niveis').whereRaw("LOWER(COALESCE(status,'')) LIKE '%vencido%'").count({ total: '*' }).first(),
    ),
    scalarWhen(hasClientes && hasDocumentos, () =>
      db('clientes as c').innerJoin('documentos as d', 'd.cliente_id', 'c.id').countDistinct({ total: 'c.id' }).first(),
    ),
    scalarWhen(hasSicaf, () => db('sicaf_cadastros').where('credenciamento_anual', 1).count({ total: '*' }).first()),
    scalarWhen(hasManutencoes, () => db('manutencoes').where('status', 'Ativo').count({ total: '*' }).first()),
    loadAlertasExecutive(db, flags),
  ]);

  const executive = {
    faturamento: {
      hoje: 0,
      ontem: 0,
      mes: 0,
      mesAnterior: 0,
      changeHoje: 0,
      changeMes: 0,
      chart7d: [],
      total7d: 0,
    },
    novosClientes: {
      hoje: 0,
      ontem: 0,
      mes: 0,
      pagos: 0,
      pendentes: 0,
      changeHoje: 0,
    },
    sicaf: {
      atualizados: sicafAtivos,
      meta: 150,
      pendentes: sicafPendentes,
      vencendo7d: sicafVencendo7d,
      amarelo: sicafNiveisAmarelo,
      vermelho: sicafNiveisVermelho,
    },
    tickets: {
      abertos: ticketsAbertos,
      foraSla: ticketsForaSla,
    },
    chamadasPendentes: {
      total: chamadasPendentes,
      changeOntem: calcChangePercent(chamadasPendentes, chamadasPendentesOntem),
    },
    googleAds: {
      conversao: 0,
      roas: null,
      sessions: 0,
      converted: 0,
    },
    boletosVencidos: {
      valor: inadimplenciaManut + inadimplenciaSicaf,
      clientes: clientesInadimplentes,
    },
    certidoesVencidas: {
      total: certidoesVencidas,
      changeSemana: certidoesVencidasSemana,
    },
    funil: [
      { etapa: 'Visitou site', v: 0 },
      { etapa: 'Cadastrou', v: 0 },
      { etapa: 'Pagou', v: 0 },
      { etapa: 'Enviou docs', v: docsEnviados },
      { etapa: 'SICAF OK', v: sicafAtivos },
      { etapa: 'Manutenção', v: manutencaoTotal },
      { etapa: 'Renovou', v: renovaram },
    ],
    alertas,
    palavras: [],
    equipe: [],
  };

  await enrichExecutiveWithPeriod(db, executive, period, {
    hasManutBoletos,
    hasTaxas,
    hasClientes,
    hasTracking: flags.hasTracking,
    hasTickets,
    hasUsuarios: flags.hasUsuarios,
    taxaPagaAliasWhere,
  });

  const payload = {
    ok: true,
    todayLabel: period.rangeLabel,
    periodo: executive.periodo || period,
    executive,
  };

  _dashboardPayloadCache.set(cacheKey, { at: Date.now(), payload });
  return payload;
}

module.exports = { getAdminDashboard };
