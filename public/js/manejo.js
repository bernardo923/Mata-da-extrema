// ===== Manejo: pastos, movimentações, ganho por pasto e previsão de abate =====
// Só contas, sem tela. As telas ficam em pastos.js.

Object.assign(DB, {
  pastos: {
    list() { return DB.state.pastos; },
    get(id) { return DB.state.pastos.find(p => p.id === id); },
    add(p) {
      const novo = { id: U.uid(), nome: '', capim: '', ha: 0, poligono: [], observacoes: '', ...p };
      DB.state.pastos.push(novo); DB.save(); return novo;
    },
    update(id, patch) {
      const i = DB.state.pastos.findIndex(p => p.id === id);
      if (i < 0) return;
      DB.state.pastos[i] = { ...DB.state.pastos[i], ...patch }; DB.save();
    },
    remove(id) {
      DB.state.pastos = DB.state.pastos.filter(p => p.id !== id);
      DB.state.movimentacoes = DB.state.movimentacoes.filter(m => m.pastoId !== id);
      DB.save();
    },
  },
  movs: {
    list() { return DB.state.movimentacoes; },
    add(m) {
      const novo = { id: U.uid(), data: U.todayISO(), loteId: null, turmaId: null, pastoId: null, observacoes: '', ...m };
      DB.state.movimentacoes.push(novo); DB.save(); return novo;
    },
    remove(id) { DB.state.movimentacoes = DB.state.movimentacoes.filter(m => m.id !== id); DB.save(); },
  },
});

const DIA = 86400000;
const Manejo = {
  mais(iso, dias) { return new Date(Date.parse(iso) + dias * DIA).toISOString().slice(0, 10); },

  config() {
    return {
      metaArroba: 18, gmdAguas: 0.6, gmdSeca: 0.2, preco: 320, jurosAA: 9, custoDia: null,
      ...(DB.state.config.abate || {}),
    };
  },
  rendimento() { return U.rendimento(); },
  // águas: novembro a abril
  ehAguas(iso) { const m = +iso.slice(5, 7); return m >= 11 || m <= 4; },
  esperado(iso, cfg) { return Manejo.ehAguas(iso) ? cfg.gmdAguas : cfg.gmdSeca; },
  // ganho esperado de `de` (inclusive) até `ate` (exclusive)
  ganhoEsperado(de, ate, cfg) {
    let s = 0;
    for (let d = de; d < ate; d = Manejo.mais(d, 1)) s += Manejo.esperado(d, cfg);
    return s;
  },

  // ---------- Ocupação ----------
  // Períodos de cada lote ou turma em cada pasto. `chave` = l:lote ou t:turma. `ate` é o dia da saída (exclusive); null = está lá hoje.
  ocupacoes() {
    const grupos = U.groupBy(DB.movs.list().filter(m => m.data), m => m.turmaId ? 't:' + m.turmaId : 'l:' + m.loteId);
    const out = [];
    Object.entries(grupos).forEach(([chave, ms]) => {
      // duas mudanças no mesmo dia: vale a última lançada
      const dias = {};
      ms.forEach(m => { dias[m.data] = m; });
      const ord = Object.values(dias).sort((a, b) => a.data.localeCompare(b.data));
      ord.forEach((m, i) => {
        const ant = out[out.length - 1];
        if (ant && ant.chave === chave && ant.pastoId === m.pastoId) return; // já estava nele
        if (ant && ant.chave === chave) ant.ate = m.data;
        out.push({ chave, loteId: m.turmaId ? null : m.loteId, turmaId: m.turmaId || null, pastoId: m.pastoId, de: m.data, ate: null });
      });
    });
    return out;
  },
  nomeDe(o) { return ((o.turmaId ? Turmas.get(o.turmaId) : DB.lotes.get(o.loteId)) || {}).nome || '?'; },
  pastoDe(chave) { const o = Manejo.ocupacoes().find(x => x.chave === chave && !x.ate); return o ? DB.pastos.get(o.pastoId) : null; },
  // Onde o animal estava no dia: vale o pasto da turma; sem turma, ou turma ainda sem pasto, o do lote
  ocupDoAnimal(b, dia, porChave) {
    const achar = k => (porChave[k] || []).find(x => x.de <= dia && (!x.ate || dia < x.ate)), t = Turmas.naData(b, dia);
    return (t && achar('t:' + t)) || achar('l:' + b.loteId) || null;
  },

  // ---------- Custo por cabeça por dia ----------
  // Despesas dos últimos 12 meses ÷ dias de cada animal na fazenda no mesmo período
  custoDia() {
    const hoje = U.todayISO(), ini = Manejo.mais(hoje, -365);
    const desp = DB.state.despesas.filter(d => d.data > ini && d.data <= hoje);
    if (!desp.length) return { valor: 0, cabDias: 0, total: 0 };
    // começa na primeira despesa lançada, para não dividir por meses sem lançamento
    const de = desp.reduce((m, d) => d.data < m ? d.data : m, hoje);
    const ate = desp.reduce((m, d) => d.data > m ? d.data : m, de);
    const cabDias = U.sum(DB.state.bovinos, b => {
      const a = b.dataEntrada > de ? b.dataEntrada : de, z = b.dataSaida && b.dataSaida < ate ? b.dataSaida : ate;
      return Math.max(0, U.daysBetween(a, z) + 1);
    });
    const total = U.sum(desp, 'valor');
    return { valor: cabDias ? total / cabDias : 0, cabDias, total, de, ate };
  },

  // ---------- Pesos ----------
  // Lote comprado por peso médio: todos entram com o mesmo peso, e o ganho de cada animal desde a entrada não é real
  entradaMedia(loteId) {
    const bs = DB.state.bovinos.filter(b => b.loteId === loteId);
    if (bs.length < 5) return false;
    const n = {};
    bs.forEach(b => { n[b.pesoEntrada] = (n[b.pesoEntrada] || 0) + 1; });
    return Math.max(...Object.values(n)) >= bs.length * 0.8;
  },
  // Pesagens em ordem, uma por dia, começando pelo peso de entrada
  pontos(b, porAnimal) {
    const dias = {};
    if (b.pesoEntrada > 0 && b.dataEntrada) dias[b.dataEntrada] = { data: b.dataEntrada, kg: b.pesoEntrada, entrada: true };
    (porAnimal[b.id] || []).forEach(p => { if (p.pesoKg > 0 && p.data) dias[p.data] = { data: p.data, kg: p.pesoKg }; });
    return Object.values(dias).sort((a, z) => a.data.localeCompare(z.data));
  },

  // ---------- Ganho por pasto ----------
  // Divide o ganho entre duas pesagens pelos pastos onde o lote ficou, proporcional aos dias e à época.
  ganhoPorPasto() {
    const cfg = Manejo.config(), ocup = U.groupBy(Manejo.ocupacoes(), 'chave');
    const porAnimal = U.groupBy(DB.state.pesagens, 'bovinoId');
    const memo = {}, res = {};
    const zerar = () => ({ cabDias: 0, ganho: 0, puros: 0, animais: new Set() });
    // quanto do intervalo (peso da época) e quantos dias caem em cada pasto
    const partilha = (b, de, ate) => {
      const k = b.loteId + de + ate + JSON.stringify(b.turmas || []);
      if (memo[k]) return memo[k];
      const p = {}; let total = 0;
      for (let d = de; d < ate; d = Manejo.mais(d, 1)) {
        const o = Manejo.ocupDoAnimal(b, d, ocup);
        const id = o ? o.pastoId : 'sem', g = Math.max(0.01, Manejo.esperado(d, cfg));
        p[id] = p[id] || { dias: 0, g: 0 };
        p[id].dias++; p[id].g += g; total += g;
      }
      return (memo[k] = { p, total });
    };
    DB.state.bovinos.forEach(b => {
      const pts = Manejo.pontos(b, porAnimal);
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1], z = pts[i];
        if (U.daysBetween(a.data, z.data) < 15) continue; // intervalo curto: a variação da barriga pesa mais que o ganho
        const { p, total } = partilha(b, a.data, z.data), ids = Object.keys(p);
        ids.forEach(id => {
          const r = (res[id] = res[id] || zerar());
          r.cabDias += p[id].dias; r.ganho += (z.kg - a.kg) * p[id].g / total; r.animais.add(b.id);
          if (ids.length === 1) r.puros += p[id].dias;
        });
      }
    });
    const custo = Manejo.custoDia().valor, rend = Manejo.rendimento();
    return Object.entries(res).map(([pastoId, r]) => {
      const pasto = DB.pastos.get(pastoId), arrobas = r.ganho * rend / ARROBA_KG;
      return {
        pastoId, pasto, animais: r.animais.size, cabDias: r.cabDias, ganho: r.ganho, gmd: r.ganho / r.cabDias, arrobas,
        arrobaHa: pasto && pasto.ha ? arrobas / pasto.ha : null,
        custoArroba: arrobas > 0 && custo ? custo * r.cabDias / arrobas : null,
        certeza: r.puros / r.cabDias,
      };
    }).sort((a, b) => (a.pastoId === 'sem') - (b.pastoId === 'sem') || b.gmd - a.gmd);
  },

  // ---------- Previsão de abate ----------
  // Ritmo = ganho medido ÷ ganho esperado para a época. 1 = no esperado; 1,2 = 20% melhor.
  // Quanto menos dias medidos do animal, mais a previsão se apoia no ritmo do lote.
  previsao(loteFiltro) {
    const cfg = Manejo.config(), hoje = U.todayISO(), rend = Manejo.rendimento();
    const metaKg = cfg.metaArroba * ARROBA_KG / rend;
    const porAnimal = U.groupBy(DB.state.pesagens, 'bovinoId');
    const ativos = DB.bovinos.ativos().filter(b => !loteFiltro || loteFiltro === 'todos' || b.loteId === loteFiltro);
    const memo = {};
    const esperadoEntre = (a, z) => (memo[a + z] = memo[a + z] || Manejo.ganhoEsperado(a, z, cfg));
    const limitar = k => Math.max(0.4, Math.min(1.8, k));

    const lotes = {};
    const dados = ativos.map(b => {
      const L = (lotes[b.loteId] = lotes[b.loteId] || { media: Manejo.entradaMedia(b.loteId), ganho: 0, esp: 0, dias: 0, n: 0 });
      const pts = Manejo.pontos(b, porAnimal), ult = pts[pts.length - 1];
      // pesagem anterior mais próxima com pelo menos 60 dias de distância
      const ant = ult && [...pts].reverse().find(p => U.daysBetween(p.data, ult.data) >= 60);
      const x = { b, ult, ant, dias: ant ? U.daysBetween(ant.data, ult.data) : 0 };
      if (ant) {
        x.ganho = ult.kg - ant.kg; x.esp = esperadoEntre(ant.data, ult.data);
        L.ganho += x.ganho; L.esp += x.esp; L.dias += x.dias; L.n++;
      }
      return x;
    });

    // curva acumulada de ganho esperado, por data de partida
    const curvas = {};
    const chegada = (de, falta) => {
      const c = (curvas[de] = curvas[de] || (() => { const v = [0]; for (let i = 0; i < 1460; i++) v.push(v[i] + Manejo.esperado(Manejo.mais(de, i), cfg)); return v; })());
      if (falta <= 0) return de;
      if (c[c.length - 1] < falta) return null;
      let a = 0, z = c.length - 1;
      while (a < z) { const m = (a + z) >> 1; c[m] >= falta ? (z = m) : (a = m + 1); }
      return Manejo.mais(de, a);
    };

    // intervalo curto engana (barriga cheia, recuperação da viagem): 60 dias pesam 25%, um ano pesa 67%
    const confianca = d => d / (d + 180);
    const animais = dados.filter(x => x.ult).map(({ b, ult, ant, dias, ganho, esp }) => {
      const L = lotes[b.loteId], ritmoLote = L.esp > 0 ? 1 + confianca(L.dias / L.n) * (limitar(L.ganho / L.esp) - 1) : 1;
      const individual = ant && esp > 0 && !(ant.entrada && L.media);
      const peso = individual ? confianca(dias) : 0;
      const ritmo = limitar(peso * (individual ? limitar(ganho / esp) : 0) + (1 - peso) * ritmoLote);
      const kgHoje = ult.data >= hoje ? ult.kg : ult.kg + esperadoEntre(ult.data, hoje) * ritmo;
      const falta = metaKg - ult.kg;
      const quando = r => { const d = chegada(ult.data, falta / r); return d && d < hoje ? hoje : d; };
      return {
        b, loteId: b.loteId, ultimo: ult, ritmo, kgHoje, arrobaHoje: kgHoje * rend / ARROBA_KG,
        data: quando(ritmo), cedo: quando(ritmo * 1.15), tarde: quando(ritmo * 0.85),
        base: ult.entrada ? 'sem pesagem' : individual ? (dias < 120 ? 'próprio, período curto' : 'próprio') : ant ? 'lote' : 'referência',
        alerta: individual && dias >= 120 && ganho / esp < 0.6,
      };
    });
    return { cfg, metaKg, animais, hoje };
  },

  // Vender o grupo todo num mês futuro contra vender hoje, por cabeça:
  // receita com o peso previsto − custo de manter − juros do dinheiro parado no boi
  melhorMes(prev, meses = 18) {
    const { cfg, animais, hoje } = prev;
    if (!animais.length) return [];
    const custoDia = cfg.custoDia != null ? cfg.custoDia : Manejo.custoDia().valor, rend = Manejo.rendimento();
    const n = animais.length, kg0 = U.sum(animais, 'kgHoje') / n, ritmo = U.sum(animais, 'ritmo') / n;
    const valor = kg => kg * rend / ARROBA_KG * cfg.preco, base = valor(kg0);
    const out = [{ data: hoje, kg: kg0, receita: base, custo: 0, juros: 0, saldo: 0 }];
    let ganho = 0, d = hoje, dias = 0;
    const [a, m] = hoje.split('-').map(Number);
    for (let i = 1; i <= meses; i++) {
      const alvo = new Date(Date.UTC(a, m - 1 + i, 15)).toISOString().slice(0, 10);
      for (; d < alvo; d = Manejo.mais(d, 1)) { ganho += Manejo.esperado(d, cfg) * ritmo; dias++; }
      const kg = kg0 + ganho, receita = valor(kg), custo = custoDia * dias, juros = base * (Math.pow(1 + cfg.jurosAA / 100, dias / 365) - 1);
      out.push({ data: alvo, kg, receita, custo, juros, saldo: receita - base - custo - juros });
    }
    return out;
  },

  // ---------- Leitura do satélite ----------
  // Junta vigor, ocupação e histórico de cada pasto. `serie` vem de /api/satelite/serie.
  situacaoPastos(serie) {
    const hoje = U.todayISO(), ocup = Manejo.ocupacoes(), datas = (serie.imagens || []).map(i => i.data), faz = serie.fazenda || [];
    const media = v => v.length ? v.reduce((s, x) => s + x, 0) / v.length : null;
    const diaAno = iso => Math.floor((Date.parse(iso) - Date.parse(iso.slice(0, 4) + '-01-01')) / DIA);
    // cada animal conta uma vez, no pasto onde está de verdade
    const porChave = U.groupBy(ocup, 'chave'), onde = DB.bovinos.ativos().map(b => ({ b, o: Manejo.ocupDoAnimal(b, hoje, porChave) }));
    const chegou = x => { const h = (x.b.turmas || []).filter(t => t.data <= hoje).map(t => t.data).sort().pop() || ''; return x.o.turmaId && h > x.o.de ? h : x.o.de; };
    return DB.pastos.list().map(p => {
      const s = (serie.pastos || {})[p.id] || [];
      const val = datas.map((data, i) => ({ data, v: s[i], f: faz[i] })).filter(x => x.v != null);
      const ult = val[val.length - 1] || null;
      const mataHa = (serie.mataHa || {})[p.id] || 0;
      const r = { pasto: p, ult, vigor: ult ? ult.v : null, mataHa, capimHa: Math.max(0, p.ha - mataHa) };
      if (ult) {
        const antes = media(val.filter(x => { const d = U.daysBetween(x.data, ult.data); return d >= 20 && d <= 45; }).map(x => x.v));
        r.tendencia = antes == null ? null : ult.v - antes;
        // mesma época (± 25 dias) nos anos anteriores
        const epoca = val.filter(x => { const k = Math.abs(diaAno(x.data) - diaAno(ult.data)); return U.daysBetween(x.data, ult.data) > 200 && Math.min(k, 365 - k) <= 25; }).map(x => x.v);
        r.normal = epoca.length >= 2 ? media(epoca) : null;
        r.contraNormal = r.normal == null ? null : ult.v - r.normal;
        const naData = val.filter(x => x.f != null);
        const u2 = naData[naData.length - 1];
        r.contraFazenda = u2 ? u2.v - u2.f : null;
        // degradação: distância para a média da fazenda no último ano contra os anteriores
        const dif = naData.map(x => ({ rec: U.daysBetween(x.data, ult.data) <= 365, d: x.v - x.f }));
        const rec = dif.filter(x => x.rec).map(x => x.d), velho = dif.filter(x => !x.rec).map(x => x.d);
        r.longoPrazo = rec.length >= 8 && velho.length >= 8 ? media(rec) - media(velho) : null;
      }
      const aqui = ocup.filter(o => o.pastoId === p.id), agora = aqui.filter(o => !o.ate && o.de <= hoje);
      const gado = onde.filter(x => x.o && x.o.pastoId === p.id);
      r.lotes = agora.map(o => ({ nome: Manejo.nomeDe(o), cab: gado.filter(x => x.o === o).length, dias: U.daysBetween(o.de, hoje) })).filter(x => x.cab);
      const kg = U.sum(gado, x => DB.pesagens.pesoAtual(x.b.id));
      r.uaHa = r.capimHa > 0 && r.lotes.length ? kg / (DB.state.config.pesoUA || 450) / r.capimHa : null;
      // lote que ficou vazio aqui porque os animais foram para turmas: a saída é o dia em que o último chegou ao outro pasto
      const foram = agora.map(o => onde.filter(x => x.o && x.o !== o && (o.loteId ? x.b.loteId === o.loteId : (x.b.turmas || []).some(t => t.turmaId === o.turmaId))).map(chegou).sort().pop());
      const saidas = [...aqui.filter(o => o.ate).map(o => o.ate), ...foram.filter(Boolean)].sort();
      r.descanso = !r.lotes.length && saidas.length ? U.daysBetween(saidas[saidas.length - 1], hoje) : null;
      r.sugestao = Manejo.sugerir(r, hoje);
      return r;
    });
  },

  // Regras simples e à vista. Comparar com a média da fazenda tira o efeito da chuva e da seca.
  sugerir(r, hoje) {
    if ((r.pasto.poligono || []).length < 3) return { t: 'Falta a cerca', cls: 'badge-stone', porque: 'Desenhe a cerca para o satélite acompanhar este pasto' };
    if (!r.ult) return { t: 'Sem imagem', cls: 'badge-stone', porque: 'Ainda não há imagem limpa deste pasto' };
    if (U.daysBetween(r.ult.data, hoje) > 45) return { t: 'Sem imagem recente', cls: 'badge-stone', porque: 'Última imagem limpa em ' + U.formatDate(r.ult.data) };
    const min = Manejo.ehAguas(hoje) ? 30 : 60;
    const caiu = r.tendencia != null && r.tendencia <= -0.08, fraco = r.contraFazenda != null && r.contraFazenda <= -0.06;
    if (r.lotes.length) {
      if (caiu && fraco) return { t: 'Trocar de pasto', cls: 'badge-red', porque: 'O vigor caiu no último mês e está abaixo da média da fazenda' };
      if (caiu || fraco) return { t: 'Olhar de perto', cls: 'badge-amber', porque: caiu ? 'O vigor caiu no último mês' : 'Vigor abaixo da média da fazenda' };
      return { t: 'Pode continuar', cls: 'badge-green', porque: 'Vigor estável' };
    }
    if (r.descanso != null && r.descanso < min) return { t: 'Descansando', cls: 'badge-blue', porque: `${r.descanso} de ${min} dias de descanso` };
    if (fraco) return { t: 'Esperar rebrota', cls: 'badge-amber', porque: 'Vigor abaixo da média da fazenda' };
    return { t: 'Pronto para receber', cls: 'badge-green', porque: r.descanso == null ? 'Sem gado registrado e com bom vigor' : `${r.descanso} dias de descanso e bom vigor` };
  },
};
