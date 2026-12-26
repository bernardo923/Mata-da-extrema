// ERP Fazenda — backend
const express = require('express');
const path = require('path');
const { Pool } = require('pg');
const crypto = require('crypto');
const satelite = require('./satelite');

const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || 'fazenda2026';
// Senha do vaqueiro: abre só a tela de campo (/campo). Sem a variável, o acesso de campo fica desligado.
const VAQUEIRO_PASSWORD = process.env.VAQUEIRO_PASSWORD || '';
const DATABASE_URL = process.env.DATABASE_URL;

const app = express();
app.use(express.json({ limit: '20mb' }));
app.disable('x-powered-by');

// =============================================================
// Database
// =============================================================
let pool = null;
let memoryFallback = { data: {}, updated_at: null };

if (DATABASE_URL) {
  pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  });
  console.log('[db] Postgres pool initialized');
} else {
  console.warn('[db] DATABASE_URL not set — using in-memory fallback (DEV ONLY)');
}

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS farm_state (
      id INT PRIMARY KEY DEFAULT 1,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CHECK (id = 1)
    );
  `);
  await pool.query(`INSERT INTO farm_state (id, data) VALUES (1, '{}'::jsonb) ON CONFLICT DO NOTHING;`);
  // Lançamentos do campo: tabela própria, só recebe inserts. O ERP incorpora no estado e marca incorporado_em.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS campo_lancamentos (
      id TEXT PRIMARY KEY,
      tipo TEXT NOT NULL,
      payload JSONB NOT NULL,
      anexo TEXT,
      autor TEXT,
      criado_em TIMESTAMPTZ DEFAULT NOW(),
      incorporado_em TIMESTAMPTZ
    );
  `);
  // Cópia de segurança: como o estado estava no início de cada dia em que houve gravação (guarda 60 dias).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS farm_state_backup (
      dia DATE PRIMARY KEY,
      data JSONB NOT NULL,
      criado_em TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // Satélite: recorte de cada passagem sobre a fazenda (ver satelite.js)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS satelite_imagens (
      data TEXT NOT NULL,
      versao TEXT NOT NULL,
      cena TEXT NOT NULL,
      valido REAL NOT NULL,
      grade BYTEA,
      criado_em TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (data, versao)
    );
  `);
  // Mapa da fazenda (divisa, água, reserva): fica só aqui, nunca no repositório
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mapa_fazenda (
      id INT PRIMARY KEY DEFAULT 1,
      dados JSONB NOT NULL,
      atualizado_em TIMESTAMPTZ DEFAULT NOW(),
      CHECK (id = 1)
    );
  `);
  console.log('[db] schema ready');
}

// =============================================================
// Auth — single password, constant-time compare
// =============================================================
function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(a || '', 'utf8');
  const bb = Buffer.from(b || '', 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function tokenRole(token) {
  if (timingSafeEqualStr(token, APP_PASSWORD)) return 'admin';
  if (VAQUEIRO_PASSWORD && timingSafeEqualStr(token, VAQUEIRO_PASSWORD)) return 'vaqueiro';
  return null;
}

function bearer(req) {
  return (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
}

// ERP completo: só admin
function auth(req, res, next) {
  if (tokenRole(bearer(req)) !== 'admin') {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

// Tela de campo: admin ou vaqueiro
function authCampo(req, res, next) {
  const role = tokenRole(bearer(req));
  if (!role) return res.status(401).json({ error: 'unauthorized' });
  req.role = role;
  next();
}

app.post('/api/login', (req, res) => {
  const password = (req.body && req.body.password) || '';
  const role = tokenRole(password);
  if (role) return res.json({ token: password, role, ok: true });
  res.status(401).json({ error: 'invalid password' });
});

app.get('/api/health', (req, res) => {
  res.json({ ok: true, db: !!pool, campo: !!VAQUEIRO_PASSWORD, ts: new Date().toISOString() });
});

// Guarda a cópia do dia antes da primeira gravação. Falha aqui nunca impede de salvar.
let diaBackup = null;
async function backupDoDia() {
  const dia = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10); // horário de Brasília
  if (diaBackup === dia) return;
  try {
    await pool.query(
      `INSERT INTO farm_state_backup (dia, data)
       SELECT $1::date, data FROM farm_state WHERE id = 1 AND data <> '{}'::jsonb
       ON CONFLICT (dia) DO NOTHING`, [dia]);
    await pool.query(`DELETE FROM farm_state_backup WHERE dia < $1::date - 60`, [dia]);
    diaBackup = dia;
  } catch (e) { console.error('[backup]', e); }
}

// =============================================================
// State CRUD (single-row JSONB blob)
// =============================================================
app.get('/api/state', auth, async (req, res) => {
  try {
    if (!pool) return res.json(memoryFallback);
    const r = await pool.query('SELECT data, updated_at FROM farm_state WHERE id = 1');
    res.json({
      data: (r.rows[0] && r.rows[0].data) || {},
      updated_at: r.rows[0] && r.rows[0].updated_at,
    });
  } catch (e) {
    console.error('[GET /api/state]', e);
    res.status(500).json({ error: 'db error' });
  }
});

app.put('/api/state', auth, async (req, res) => {
  const data = req.body && req.body.data;
  if (typeof data !== 'object' || data === null) {
    return res.status(400).json({ error: 'invalid payload' });
  }
  // Controle de concorrência: o cliente manda a versão (updated_at) que carregou.
  // Se outro aparelho salvou depois, recusa com 409 para não sobrescrever.
  const base = req.body.baseUpdatedAt || null;
  try {
    if (!pool) {
      if (memoryFallback.updated_at && base !== memoryFallback.updated_at) {
        return res.status(409).json({ error: 'conflict', updated_at: memoryFallback.updated_at });
      }
      memoryFallback = { data, updated_at: new Date().toISOString() };
      return res.json({ ok: true, updated_at: memoryFallback.updated_at });
    }
    await backupDoDia();
    // Sem versão base (tela antiga, aberta antes desta atualização): só grava se a linha ainda não tem dados.
    const r = base
      ? await pool.query(
          `UPDATE farm_state SET data = $1::jsonb, updated_at = NOW()
            WHERE id = 1 AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $2::timestamptz)
            RETURNING updated_at`,
          [JSON.stringify(data), base])
      : await pool.query(
          `UPDATE farm_state SET data = $1::jsonb, updated_at = NOW()
            WHERE id = 1 AND (data IS NULL OR data = '{}'::jsonb) RETURNING updated_at`,
          [JSON.stringify(data)]);
    if (!r.rows.length) {
      const cur = await pool.query('SELECT updated_at FROM farm_state WHERE id = 1');
      return res.status(409).json({ error: 'conflict', updated_at: cur.rows[0] && cur.rows[0].updated_at });
    }
    res.json({ ok: true, updated_at: r.rows[0].updated_at });
  } catch (e) {
    console.error('[PUT /api/state]', e);
    res.status(500).json({ error: 'db error' });
  }
});

// =============================================================
// Campo (vaqueiro) — lançamentos append-only
// =============================================================
let memoryCampo = []; // fallback sem banco

const MAX_ANEXO = 4 * 1024 * 1024; // ~4 MB de data URL
const isISODate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const str = (v, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : parseFloat(v));

// Valida e normaliza um lançamento. Retorna { payload } ou { error }.
function validarLancamento(l) {
  const p = l.payload || {};
  switch (l.tipo) {
    case 'pesagem': {
      const pesoKg = num(p.pesoKg);
      if (!str(p.bovinoId, 80)) return { error: 'bovino obrigatório' };
      if (!isISODate(p.data)) return { error: 'data inválida' };
      if (!(pesoKg > 0 && pesoKg < 2500)) return { error: 'peso inválido' };
      return { payload: { bovinoId: str(p.bovinoId, 80), data: p.data, pesoKg, observacoes: str(p.observacoes), ...(str(p.turmaId, 80) ? { turmaId: str(p.turmaId, 80) } : {}) } };
    }
    case 'consumo': {
      const kg = num(p.kg);
      if (!str(p.tipoRacao, 80)) return { error: 'tipo de ração obrigatório' };
      if (!isISODate(p.data)) return { error: 'data inválida' };
      if (!(kg > 0 && kg < 200000)) return { error: 'quantidade inválida' };
      return { payload: { loteId: str(p.loteId, 80) || null, tipoRacao: str(p.tipoRacao, 80), kg, data: p.data, observacoes: str(p.observacoes) } };
    }
    case 'entradaRacao': {
      const kg = num(p.kg);
      if (!str(p.tipoRacao, 80)) return { error: 'tipo de ração obrigatório' };
      if (!isISODate(p.data)) return { error: 'data inválida' };
      if (!(kg > 0 && kg < 1000000)) return { error: 'quantidade inválida' };
      return { payload: { tipoRacao: str(p.tipoRacao, 80), kg, data: p.data, fornecedor: str(p.fornecedor, 120), observacoes: str(p.observacoes) } };
    }
    case 'conta': {
      const valor = num(p.valor);
      if (!str(p.fornecedor, 120)) return { error: 'fornecedor obrigatório' };
      if (!(valor > 0 && valor < 100000000)) return { error: 'valor inválido' };
      if (!isISODate(p.vencimento)) return { error: 'vencimento inválido' };
      return { payload: { fornecedor: str(p.fornecedor, 120), descricao: str(p.descricao), valor, vencimento: p.vencimento } };
    }
    case 'mudancaPasto': {
      if (!str(p.loteId, 80) && !str(p.turmaId, 80)) return { error: 'lote ou turma obrigatório' };
      if (!str(p.pastoId, 80)) return { error: 'pasto obrigatório' };
      if (!isISODate(p.data)) return { error: 'data inválida' };
      return { payload: { loteId: str(p.turmaId, 80) ? null : str(p.loteId, 80), turmaId: str(p.turmaId, 80) || null, pastoId: str(p.pastoId, 80), data: p.data, observacoes: str(p.observacoes) } };
    }
    default:
      return { error: 'tipo desconhecido' };
  }
}

async function lerEstado() {
  if (!pool) return memoryFallback.data || {};
  const r = await pool.query('SELECT data FROM farm_state WHERE id = 1');
  return (r.rows[0] && r.rows[0].data) || {};
}

async function lerCampo({ pendentes = false, limite = null } = {}) {
  if (!pool) {
    let rows = memoryCampo.map(({ anexo, ...r }) => ({ ...r, tem_anexo: !!anexo }));
    if (pendentes) rows = rows.filter(r => !r.incorporado_em);
    rows.sort((a, b) => String(b.criado_em).localeCompare(String(a.criado_em)));
    return limite ? rows.slice(0, limite) : rows;
  }
  const r = await pool.query(
    `SELECT id, tipo, payload, autor, criado_em, incorporado_em, (anexo IS NOT NULL) AS tem_anexo
       FROM campo_lancamentos
      ${pendentes ? 'WHERE incorporado_em IS NULL' : ''}
      ORDER BY criado_em DESC
      ${limite ? 'LIMIT ' + parseInt(limite, 10) : ''}`
  );
  return r.rows;
}

// Dados de referência para a tela do vaqueiro (sem financeiro)
app.get('/api/campo/ref', authCampo, async (req, res) => {
  try {
    const st = await lerEstado();
    // do mais antigo para o mais novo: se o animal foi pesado duas vezes no dia, vale a última
    const pend = (await lerCampo({ pendentes: true })).reverse();
    const pesagens = [...(st.pesagens || [])];
    const entradas = [...(st.racaoEntradas || [])];
    const consumos = [...(st.racaoConsumos || [])];
    const movs = [...(st.movimentacoes || [])];
    // turma de cada animal: vale a mudança mais recente, contando as pesagens ainda não incorporadas
    const turmas = (st.turmas || []).filter(t => !t.arquivada), emUso = new Set(turmas.map(t => t.id)), turmaDe = {};
    const anotarTurma = (id, turmaId, data) => { if (!turmaDe[id] || data >= turmaDe[id].data) turmaDe[id] = { turmaId, data }; };
    (st.bovinos || []).forEach(b => (b.turmas || []).forEach(t => anotarTurma(b.id, t.turmaId, t.data)));
    pend.forEach(r => {
      const p = r.payload;
      if (r.tipo === 'pesagem') { pesagens.push({ bovinoId: p.bovinoId, data: p.data, pesoKg: p.pesoKg }); if (emUso.has(p.turmaId)) anotarTurma(p.bovinoId, p.turmaId, p.data); }
      if (r.tipo === 'entradaRacao') entradas.push({ tipo: p.tipoRacao, kg: p.kg, data: p.data });
      if (r.tipo === 'consumo') consumos.push({ tipo: p.tipoRacao, kg: p.kg, data: p.data, loteId: p.loteId });
      if (r.tipo === 'mudancaPasto') movs.push({ loteId: p.loteId, turmaId: p.turmaId, pastoId: p.pastoId, data: p.data });
    });

    const ultimaPesagem = {};
    pesagens.forEach(p => {
      const u = ultimaPesagem[p.bovinoId];
      if (!u || p.data >= u.data) ultimaPesagem[p.bovinoId] = p;
    });

    const ativos = (st.bovinos || []).filter(b => b.status === 'ativo');
    const bovinos = ativos.map(b => {
      const u = ultimaPesagem[b.id];
      return {
        id: b.id, brinco: b.brinco || '', nome: b.nome || '', categoria: b.categoria || '',
        loteId: b.loteId || null,
        turmaId: turmaDe[b.id] && emUso.has(turmaDe[b.id].turmaId) ? turmaDe[b.id].turmaId : null,
        pesoAtual: u ? u.pesoKg : (b.pesoEntrada || 0),
        dataPeso: u ? u.data : (b.dataEntrada || null),
        pesadoEm: u ? u.data : null, // só pesagem de verdade (não conta o peso de entrada)
      };
    });
    const ultimoPasto = f => movs.filter(f).reduce((u, m) => (!u || m.data >= u.data ? m : u), null)?.pastoId || null;
    const lotes = (st.lotes || []).map(l => ({
      id: l.id, nome: l.nome, cabecas: ativos.filter(b => b.loteId === l.id).length,
      semTurma: bovinos.filter(b => b.loteId === l.id && !b.turmaId).length,
      pastoId: ultimoPasto(m => !m.turmaId && m.loteId === l.id),
    }));
    const listaTurmas = turmas.map(t => ({
      id: t.id, nome: t.nome, cor: t.cor, kgMin: t.kgMin == null ? null : t.kgMin,
      cabecas: bovinos.filter(b => b.turmaId === t.id).length, pastoId: ultimoPasto(m => m.turmaId === t.id),
    })).sort((a, b) => (a.kgMin == null) - (b.kgMin == null) || (a.kgMin || 0) - (b.kgMin || 0));
    const pastos = (st.pastos || []).map(p => ({ id: p.id, nome: p.nome, ha: p.ha }));

    // Estoque por tipo de ração (kg) e consumo médio dos últimos 7 dias
    const hoje = new Date();
    const seteDias = new Date(hoje.getTime() - 7 * 86400000).toISOString().slice(0, 10);
    const estoque = {};
    const ensure = t => (estoque[t] = estoque[t] || { tipo: t, kg: 0, consumo7d: 0 });
    entradas.forEach(e => { if (e.tipo) ensure(e.tipo).kg += +e.kg || 0; });
    consumos.forEach(c => {
      if (!c.tipo) return;
      const e = ensure(c.tipo);
      e.kg -= +c.kg || 0;
      if (c.data > seteDias) e.consumo7d += +c.kg || 0;
    });

    const recentes = (await lerCampo({ limite: 40 })).map(r => ({
      id: r.id, tipo: r.tipo, payload: r.payload, criado_em: r.criado_em,
      incorporado: !!r.incorporado_em, tem_anexo: r.tem_anexo,
    }));

    res.json({
      fazenda: (st.config && st.config.nomeFazenda) || 'Fazenda',
      role: req.role,
      bovinos, lotes, pastos, turmas: listaTurmas,
      turmaNaPesagem: !(st.config && st.config.turmaNaPesagem === false),
      estoque: Object.values(estoque),
      kgPorSaco: (st.config && st.config.kgPorSaco) || 40,
      rendimento: (st.config && st.config.rendimentoCarcaca) || 0.5,
      recentes,
      ts: new Date().toISOString(),
    });
  } catch (e) {
    console.error('[GET /api/campo/ref]', e);
    res.status(500).json({ error: 'db error' });
  }
});

// Recebe a fila do celular. Idempotente: o id vem do aparelho; reenvio não duplica.
app.post('/api/campo/lancamentos', authCampo, async (req, res) => {
  const lista = Array.isArray(req.body && req.body.lancamentos) ? req.body.lancamentos : [];
  if (!lista.length || lista.length > 200) return res.status(400).json({ error: 'lista vazia ou grande demais' });
  const aceitos = [];
  const rejeitados = [];
  try {
    for (const l of lista) {
      const id = str(l && l.id, 80);
      if (!id) { rejeitados.push({ id: null, error: 'sem id' }); continue; }
      const v = validarLancamento(l);
      if (v.error) { rejeitados.push({ id, error: v.error }); continue; }
      let anexo = null;
      if (l.tipo === 'conta' && typeof l.anexo === 'string' && l.anexo.startsWith('data:image/')) {
        if (l.anexo.length > MAX_ANEXO) { rejeitados.push({ id, error: 'foto grande demais' }); continue; }
        anexo = l.anexo;
      }
      if (pool) {
        await pool.query(
          `INSERT INTO campo_lancamentos (id, tipo, payload, anexo, autor)
           VALUES ($1, $2, $3::jsonb, $4, $5) ON CONFLICT (id) DO NOTHING`,
          [id, l.tipo, JSON.stringify(v.payload), anexo, req.role]
        );
      } else if (!memoryCampo.some(r => r.id === id)) {
        memoryCampo.push({ id, tipo: l.tipo, payload: v.payload, anexo, autor: req.role, criado_em: new Date().toISOString(), incorporado_em: null });
      }
      aceitos.push(id);
    }
    res.json({ ok: true, aceitos, rejeitados });
  } catch (e) {
    console.error('[POST /api/campo/lancamentos]', e);
    res.status(500).json({ error: 'db error', aceitos, rejeitados });
  }
});

// ERP: lançamentos ainda não incorporados ao estado
app.get('/api/campo/pendentes', auth, async (req, res) => {
  try {
    res.json({ lancamentos: await lerCampo({ pendentes: true }) });
  } catch (e) {
    console.error('[GET /api/campo/pendentes]', e);
    res.status(500).json({ error: 'db error' });
  }
});

// ERP: marca como incorporados (depois de salvar o estado)
app.post('/api/campo/ack', auth, async (req, res) => {
  const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).filter(x => typeof x === 'string');
  if (!ids.length) return res.json({ ok: true, n: 0 });
  try {
    if (pool) {
      await pool.query('UPDATE campo_lancamentos SET incorporado_em = NOW() WHERE id = ANY($1) AND incorporado_em IS NULL', [ids]);
    } else {
      memoryCampo.forEach(r => { if (ids.includes(r.id) && !r.incorporado_em) r.incorporado_em = new Date().toISOString(); });
    }
    res.json({ ok: true, n: ids.length });
  } catch (e) {
    console.error('[POST /api/campo/ack]', e);
    res.status(500).json({ error: 'db error' });
  }
});

// ERP: foto do boleto/nota
app.get('/api/campo/anexo/:id', auth, async (req, res) => {
  try {
    let anexo = null;
    if (pool) {
      const r = await pool.query('SELECT anexo FROM campo_lancamentos WHERE id = $1', [req.params.id]);
      anexo = r.rows[0] && r.rows[0].anexo;
    } else {
      const r = memoryCampo.find(x => x.id === req.params.id);
      anexo = r && r.anexo;
    }
    if (!anexo) return res.status(404).json({ error: 'sem anexo' });
    res.json({ anexo });
  } catch (e) {
    console.error('[GET /api/campo/anexo]', e);
    res.status(500).json({ error: 'db error' });
  }
});

// =============================================================
// Pastos e satélite
// =============================================================
const ANOS_HISTORICO = 3;
let mapa = null; // { base, grade, versao, pxFazenda }
let imagens = new Map(); // data -> { data, cena, valido, dados: Uint8Array | null }
let imagensLidas = false;
let focos = []; // focos de fogo dos últimos dias perto da fazenda
const satStatus = { rodando: false, total: 0, feitas: 0, falhas: 0, erro: null, terminouEm: null };

const ehPontos = l => Array.isArray(l) && l.length <= 5000 && l.every(p => Array.isArray(p) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180);
function montarMapa(base) {
  const contornos = [base.contorno, base.perimetroAntigo].filter(c => Array.isArray(c) && c.length >= 3);
  const grade = satelite.criarGrade(contornos);
  return {
    base, grade,
    versao: [grade.w, grade.h, grade.norte.toFixed(5), grade.oeste.toFixed(5), 'v2'].join(':'), // mudou a leitura das imagens? suba o número para baixar de novo
    pxFazenda: satelite.pixelsDoPoligono(grade, base.contorno),
  };
}

async function carregarMapa() {
  if (mapa || !pool) return mapa;
  const r = await pool.query('SELECT dados FROM mapa_fazenda WHERE id = 1');
  if (r.rows[0]) mapa = montarMapa(r.rows[0].dados);
  return mapa;
}

async function carregarImagens() {
  if (imagensLidas || !pool || !(await carregarMapa())) return;
  const r = await pool.query('SELECT data, cena, valido, grade FROM satelite_imagens WHERE versao = $1', [mapa.versao]);
  r.rows.forEach(x => imagens.set(x.data, { data: x.data, cena: x.cena, valido: x.valido, dados: x.grade ? satelite.descompactar(x.grade) : null }));
  imagensLidas = true;
}

// Baixa só o que falta. Se cair no meio, a próxima rodada continua de onde parou.
async function atualizarSatelite() {
  if (satStatus.rodando) return;
  Object.assign(satStatus, { rodando: true, total: 0, feitas: 0, falhas: 0, erro: null });
  try {
    await carregarImagens();
    if (!mapa) return;
    if (pool) await pool.query('DELETE FROM satelite_imagens WHERE versao <> $1', [mapa.versao]);
    const { grade, pxFazenda, versao, base } = mapa;
    await buscarFocos();
    const hoje = new Date();
    const desde = new Date(hoje.getTime() - ANOS_HISTORICO * 365.25 * 86400000).toISOString().slice(0, 10);
    const cenas = (await satelite.buscarCenas(base.quadrante, desde, hoje.toISOString().slice(0, 10)))
      .filter(c => !imagens.has(c.data) && c.nuvemCena <= 90)
      .reverse(); // as mais novas primeiro
    satStatus.total = cenas.length;
    const coords = cenas.length ? satelite.coordsDaGrade(grade, base.quadrante.zona) : null;
    const operario = async () => {
      for (let c = cenas.shift(); c; c = cenas.shift()) {
        try {
          const dados = await satelite.lerCena(c, grade, coords);
          const valido = satelite.media(dados, pxFazenda).valido;
          const guardar = valido >= 0.05; // nublada demais: anota a data para não baixar de novo
          if (pool) {
            await pool.query(
              `INSERT INTO satelite_imagens (data, versao, cena, valido, grade) VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (data, versao) DO NOTHING`,
              [c.data, versao, c.id, valido, guardar ? satelite.compactar(dados) : null]);
          }
          imagens.set(c.data, { data: c.data, cena: c.id, valido, dados: guardar ? dados : null });
        } catch (e) {
          satStatus.falhas++;
          console.error('[satelite]', c.id, e.message);
        }
        satStatus.feitas++;
      }
    };
    await Promise.all([1, 2, 3, 4].map(operario));
  } catch (e) {
    satStatus.erro = 'Não consegui falar com o serviço de satélite. Tento de novo sozinho mais tarde.';
    console.error('[satelite]', e);
  } finally {
    satStatus.rodando = false;
    satStatus.terminouEm = new Date().toISOString();
  }
}

// Focos de fogo do INPE nos últimos 3 dias, até 15 km da fazenda. O arquivo é do Brasil inteiro; o filtro é feito aqui.
const RAIO_FOGO_KM = 15;
async function buscarFocos() {
  const c = mapa.base.contorno, lat = c.reduce((s, p) => s + p[0], 0) / c.length, lng = c.reduce((s, p) => s + p[1], 0) / c.length;
  const achados = [];
  for (let d = 0; d < 3; d++) {
    const dia = new Date(Date.now() - d * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
    try {
      const r = await fetch(`https://dataserver-coids.inpe.br/queimadas/queimadas/focos/csv/diario/Brasil/focos_diario_br_${dia}.csv`, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) continue;
      const [cab, ...linhas] = (await r.text()).split('\n');
      const col = cab.trim().split(','), iLat = col.indexOf('lat'), iLng = col.indexOf('lon'), iData = col.indexOf('data_hora_gmt');
      if (iLat < 0 || iLng < 0 || iData < 0) throw new Error('formato do arquivo mudou');
      linhas.forEach(l => {
        const v = l.split(','), la = parseFloat(v[iLat]), ln = parseFloat(v[iLng]);
        const km = Math.hypot((la - lat) * 110.7, (ln - lng) * 111.32 * Math.cos(lat * Math.PI / 180));
        if (km <= RAIO_FOGO_KM) achados.push({ lat: la, lng: ln, km: Math.round(km * 10) / 10, quando: v[iData].replace(' ', 'T') + 'Z' });
      });
    } catch (e) { console.error('[fogo]', e.message); }
  }
  focos = achados.sort((a, b) => b.quando.localeCompare(a.quando));
}

app.get('/api/mapa-base', auth, async (req, res) => {
  try {
    if (!(await carregarMapa())) return res.json({ vazio: true });
    res.json({ ...mapa.base, grade: mapa.grade });
  } catch (e) {
    console.error('[GET /api/mapa-base]', e);
    res.status(500).json({ error: 'db error' });
  }
});

app.put('/api/mapa-base', auth, async (req, res) => {
  const b = req.body || {}, linhas = l => (Array.isArray(l) ? l.filter(ehPontos).slice(0, 200) : []);
  const q = b.quadrante || {};
  if (!ehPontos(b.contorno) || b.contorno.length < 3 || !Number.isInteger(q.zona) || !/^[A-Z]$/.test(q.faixa) || !/^[A-Z]{2}$/.test(q.quadrante)) {
    return res.status(400).json({ error: 'mapa inválido' });
  }
  if (satStatus.rodando) return res.status(409).json({ error: 'satélite em atualização' });
  const base = {
    contorno: b.contorno, perimetroAntigo: ehPontos(b.perimetroAntigo) ? b.perimetroAntigo : [],
    agua: linhas(b.agua), app: linhas(b.app), reserva: linhas(b.reserva), estradas: linhas(b.estradas), construcoes: linhas(b.construcoes),
    quadrante: { zona: q.zona, faixa: q.faixa, quadrante: q.quadrante },
  };
  try {
    const novo = montarMapa(base);
    if (novo.grade.w * novo.grade.h > 1e6) return res.status(400).json({ error: 'área grande demais' });
    if (pool) await pool.query(`INSERT INTO mapa_fazenda (id, dados) VALUES (1, $1::jsonb) ON CONFLICT (id) DO UPDATE SET dados = $1::jsonb, atualizado_em = NOW()`, [JSON.stringify(base)]);
    mapa = novo; mata = { chave: null, mapa: null }; imagens = new Map(); imagensLidas = false;
    if (process.env.SATELITE_AUTO !== '0') atualizarSatelite();
    res.json({ ok: true });
  } catch (e) {
    console.error('[PUT /api/mapa-base]', e);
    res.status(500).json({ error: 'db error' });
  }
});

app.get('/api/satelite/status', auth, (req, res) => res.json({ ...satStatus, focos, imagens: [...imagens.values()].filter(i => i.dados).length }));

app.post('/api/satelite/atualizar', auth, (req, res) => {
  atualizarSatelite();
  res.json({ ok: true });
});

// Mata: o que continua verde no fim da seca (ago–set), quando o capim já secou.
// Corte de 0,45 medido nas imagens de agosto/2026 desta fazenda: capim em torno de 0,27, mata acima de 0,5.
const CORTE_MATA = 0.45;
let mata = { chave: null, mapa: null };
function mapaDaMata() {
  const secas = [...imagens.values()].filter(i => i.dados && i.valido >= 0.6 && /-(08|09)-/.test(i.data))
    .sort((a, b) => b.data.localeCompare(a.data)).slice(0, 12);
  if (secas.length < 3) return null;
  const chave = secas.map(i => i.data).join();
  if (mata.chave === chave) return mata.mapa;
  const n = mapa.grade.w * mapa.grade.h, m = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const v = secas.map(i => i.dados[k]).filter(Boolean).sort((a, b) => a - b);
    if (v.length && satelite.decodificar(v[v.length >> 1]) >= CORTE_MATA) m[k] = 1;
  }
  mata = { chave, mapa: m };
  return m;
}

// Nuvem fina que o Sentinel não marcou: a fazenda inteira cai num dia e volta na imagem seguinte.
// Capim comido ou queimado não volta em dias, então essas datas saem das contas.
function nuvemFina(imgs, px) {
  const v = imgs.map(i => ({ data: i.data, ...satelite.media(i.dados, px) })).filter(x => x.valido >= 0.6), fora = new Set();
  const dias = (a, b) => (Date.parse(b.data) - Date.parse(a.data)) / 86400000;
  for (let i = 1; i < v.length - 1; i++) {
    if (dias(v[i - 1], v[i]) <= 25 && dias(v[i], v[i + 1]) <= 25 && Math.min(v[i - 1].media, v[i + 1].media) - v[i].media > 0.08) fora.add(v[i].data);
  }
  return fora;
}

// Vigor médio da fazenda e de cada pasto, em cada passagem, só onde é capim
app.get('/api/satelite/serie', auth, async (req, res) => {
  try {
    await carregarImagens();
    if (!mapa) return res.json({ imagens: [], fazenda: [], pastos: {} });
    const { grade, pxFazenda } = mapa;
    const st = await lerEstado();
    const imgs = [...imagens.values()].filter(i => i.dados).sort((a, b) => a.data.localeCompare(b.data));
    const m = mapaDaMata(), capim = px => (m ? px.filter(k => !m[k]) : px);
    const veu = nuvemFina(imgs, capim(pxFazenda));
    // menos de 60% da área visível: o número não representa o pasto
    const serie = px => imgs.map(i => {
      const m = satelite.media(i.dados, px);
      return px.length && m.valido >= 0.6 && !veu.has(i.data) ? Math.round(m.media * 1000) / 1000 : null;
    });
    const pastos = {}, mataHa = {};
    (st.pastos || []).forEach(p => {
      if (Array.isArray(p.poligono) && p.poligono.length >= 3) {
        const px = satelite.pixelsDoPoligono(grade, p.poligono), c = capim(px);
        pastos[p.id] = serie(c);
        if (m) mataHa[p.id] = Math.round((px.length - c.length) * grade.pixelHa * 10) / 10;
      }
    });
    res.json({ imagens: imgs.map(i => ({ data: i.data, valido: Math.round(i.valido * 100) / 100 })), fazenda: serie(capim(pxFazenda)), pastos, mataHa });
  } catch (e) {
    console.error('[GET /api/satelite/serie]', e);
    res.status(500).json({ error: 'db error' });
  }
});

app.get('/api/satelite/imagem/:data', auth, async (req, res) => {
  try {
    await carregarImagens();
    const i = imagens.get(req.params.data);
    if (!i || !i.dados) return res.status(404).json({ error: 'sem imagem' });
    res.json({ data: i.data, w: mapa.grade.w, h: mapa.grade.h, dados: Buffer.from(i.dados).toString('base64') });
  } catch (e) {
    console.error('[GET /api/satelite/imagem]', e);
    res.status(500).json({ error: 'db error' });
  }
});

// API que não existe responde 404 em vez da página do ERP
app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

// =============================================================
// Static frontend
// =============================================================
const publicDir = path.join(__dirname, 'public');
app.use(express.static(publicDir));
// SPA fallback
app.get('*', (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// =============================================================
// Boot
// =============================================================
initDb()
  .then(() => {
    app.listen(PORT, () => console.log(`[erp] listening on :${PORT}`));
    // Satélite: confere passagens novas ao ligar e a cada 12 horas
    if (process.env.SATELITE_AUTO !== '0') {
      setTimeout(atualizarSatelite, 30000);
      setInterval(atualizarSatelite, 12 * 3600000);
    }
  })
  .catch((err) => {
    console.error('[boot] init failed:', err);
    process.exit(1);
  });
