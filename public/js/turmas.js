// ===== Turmas: gado que anda junto, separado por peso. Pode misturar lotes. =====
// O lote é a origem (custo e resultado) e não muda. A turma é o manejo de agora.
// Cada animal guarda o histórico em b.turmas = [{ turmaId, data }]; turmaId null = saiu da turma.

const TURMA_CORES = [['Azul', '#1d4ed8'], ['Amarela', '#a16207'], ['Verde', '#15803d'], ['Vermelha', '#b91c1c'], ['Roxa', '#7e22ce'], ['Preta', '#292524']];
const TURMA_NOMES = { 1: ['Única'], 2: ['Leve', 'Pesada'], 3: ['Leve', 'Média', 'Pesada'], 4: ['Leve', 'Média leve', 'Média pesada', 'Pesada'], 5: ['Muito leve', 'Leve', 'Média', 'Pesada', 'Muito pesada'], 6: ['Turma 1', 'Turma 2', 'Turma 3', 'Turma 4', 'Turma 5', 'Turma 6'] };

const Turmas = {
  // turmas em uso, da mais leve para a mais pesada; as sem corte de peso ficam no fim
  list() {
    return DB.state.turmas.filter(t => !t.arquivada).sort((a, b) => (a.kgMin == null) - (b.kgMin == null) || (a.kgMin || 0) - (b.kgMin || 0) || a.nome.localeCompare(b.nome));
  },
  get(id) { return DB.state.turmas.find(t => t.id === id); },
  salvar(id, patch) {
    const t = id && Turmas.get(id);
    if (t) { Object.assign(t, patch); DB.save(); return t; }
    const nova = { id: U.uid(), nome: '', cor: TURMA_CORES[0][1], kgMin: null, arquivada: false, ...patch };
    DB.state.turmas.push(nova); DB.save(); return nova;
  },
  // guarda a turma antiga para o histórico de pasto continuar certo; quem estava nela fica sem turma
  arquivar(id) {
    Turmas.mover(Turmas.animais(id).map(b => b.id), null, U.todayISO());
    Turmas.salvar(id, { arquivada: true, kgMin: null });
  },
  // em que turma o animal estava nesse dia
  naData(b, dia) {
    let r = null;
    (b.turmas || []).forEach(x => { if (x.data <= dia && (!r || x.data >= r.data)) r = x; });
    return r ? r.turmaId : null;
  },
  atual(b) {
    const t = Turmas.get(Turmas.naData(b, '9999-12-31'));
    return t && !t.arquivada ? t : null;
  },
  animais(id) { return DB.bovinos.ativos().filter(b => { const t = Turmas.atual(b); return id ? t && t.id === id : !t; }); },
  // muda um animal, sem salvar. Duas mudanças no mesmo dia: vale a última
  aplicar(b, turmaId, data) {
    const h = (b.turmas || []).filter(x => x.data !== data);
    const antes = Turmas.naData({ turmas: h }, data);
    if (antes !== (turmaId || null)) h.push({ turmaId: turmaId || null, data });
    b.turmas = h.sort((x, y) => x.data.localeCompare(y.data));
  },
  mover(ids, turmaId, data) {
    const s = new Set(ids);
    DB.state.bovinos.forEach(b => { if (s.has(b.id)) Turmas.aplicar(b, turmaId, data); });
    DB.save();
  },
  resumo(bs) {
    const kg = bs.map(b => DB.pesagens.pesoAtual(b.id)).filter(k => k > 0);
    return { n: bs.length, kg: U.sum(kg, k => k), media: kg.length ? U.sum(kg, k => k) / kg.length : 0, min: kg.length ? Math.min(...kg) : 0, max: kg.length ? Math.max(...kg) : 0 };
  },
  porLoteTxt(bs) {
    return Object.entries(U.groupBy(bs, b => (DB.lotes.get(b.loteId) || {}).nome || 'sem lote')).map(([n, l]) => `${U.esc(n)}: ${l.length}`).join(' · ');
  },
  // cortes que deixam as turmas com tamanho parecido, arredondados para meia arroba
  sugerir(pesos, n) {
    const s = [...pesos].sort((a, b) => a - b), passo = U.arrobaToKgVivo(0.5), out = [0];
    for (let i = 1; i < n; i++) {
      const k = Math.round((s[Math.floor(s.length * i / n)] || 0) / passo) * passo;
      out.push(Math.round(Math.max(k, out[i - 1] + passo)));
    }
    return out;
  },
  etiqueta(t) { return t ? `<span class="badge" style="background:${U.esc(t.cor)};border-color:${U.esc(t.cor)};color:#fff">${U.esc(t.nome)}</span>` : '<span class="badge badge-stone">sem turma</span>'; },
  faixa(t) {
    if (t.kgMin == null) return 'sem corte de peso';
    const com = Turmas.list().filter(x => x.kgMin != null), prox = com[com.findIndex(x => x.id === t.id) + 1];
    const a = k => U.num(U.kgToArroba(k), 1) + ' @';
    if (!prox) return t.kgMin ? `${U.num(t.kgMin, 0)} kg ou mais (${a(t.kgMin)})` : 'qualquer peso';
    return t.kgMin ? `de ${U.num(t.kgMin, 0)} a menos de ${U.num(prox.kgMin, 0)} kg (${a(t.kgMin)} a ${a(prox.kgMin)})` : `menos de ${U.num(prox.kgMin, 0)} kg (${a(prox.kgMin)})`;
  },
};

Views._turmas = { turma: '', lote: '' };
Views.turmas = function () {
  const ts = Turmas.list(), f = Views._turmas, sem = Turmas.animais(null), hoje = U.todayISO();
  if (f.turma && f.turma !== 'sem' && !ts.some(t => t.id === f.turma)) f.turma = '';
  const cartao = t => {
    const bs = Turmas.animais(t.id), r = Turmas.resumo(bs), o = Manejo.ocupacoes().find(x => x.turmaId === t.id && !x.ate), p = o && DB.pastos.get(o.pastoId);
    return `<div class="card" style="border-top:5px solid ${U.esc(t.cor)}">
      <div class="flex items-start justify-between gap-2"><div><div class="text-lg font-semibold">${U.esc(t.nome)}</div><div class="text-xs text-stone-500">${Turmas.faixa(t)}</div></div>
        <div class="text-right"><div class="text-2xl font-semibold">${r.n}</div><div class="text-xs text-stone-500">cabeças</div></div></div>
      <div class="grid grid-cols-2 gap-2 mt-3 text-sm">
        <div><div class="text-xs text-stone-500">Média por cabeça</div><strong>${r.n ? U.num(r.media, 0) + ' kg' : '—'}</strong>${r.n ? ` (${U.num(U.kgToArroba(r.media), 1)} @)` : ''}</div>
        <div><div class="text-xs text-stone-500">Do mais leve ao mais pesado</div>${r.n ? `${U.num(r.min, 0)} a ${U.num(r.max, 0)} kg` : '—'}</div>
        <div><div class="text-xs text-stone-500">Arrobas totais</div>${r.n ? U.num(U.kgToArroba(r.kg), 1) + ' @' : '—'}</div>
        <div><div class="text-xs text-stone-500">Lotes de origem</div>${Turmas.porLoteTxt(bs) || '—'}</div>
      </div>
      <div class="mt-3 p-2 rounded text-sm" style="background:${p ? '#f7fee7' : '#fffbeb'}">${p ? `Pasto: <strong>${U.esc(p.nome)}</strong> <span class="text-stone-500">desde ${U.formatDate(o.de)}</span>` : 'Ainda sem pasto informado'}</div>
      <div class="flex flex-wrap gap-2 mt-3">
        <button class="btn btn-primary btn-sm" onclick="Views.movForm('t:${t.id}')">${p ? 'Mudar de pasto' : 'Escolher pasto'}</button>
        <button class="btn btn-secondary btn-sm" onclick="Views._turmas.turma='${t.id}';App.render();document.getElementById('turma-animais').scrollIntoView()">Ver animais</button>
        <button class="btn btn-secondary btn-sm" onclick="Views.turmaForm('${t.id}')">Editar</button></div></div>`;
  };
  const lista = (f.turma === 'sem' ? sem : f.turma ? Turmas.animais(f.turma) : DB.bovinos.ativos()).filter(b => !f.lote || b.loteId === f.lote)
    .map(b => ({ b, t: Turmas.atual(b), kg: DB.pesagens.pesoAtual(b.id), data: DB.pesagens.dataUltimaPesagem(b.id) })).sort((a, b) => b.kg - a.kg);
  return `
    <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
      <div class="text-sm text-stone-600">O lote é de onde o animal veio. A turma é com quem ele está agora, e pode juntar lotes.</div>
      <div class="flex flex-wrap gap-2"><button class="btn btn-secondary" onclick="Views.turmaForm()">Nova turma</button><button class="btn btn-primary" onclick="Views.turmaDividir()">Dividir pelo peso</button></div>
    </div>
    ${ts.length ? `<div class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 mb-4">${ts.map(cartao).join('')}</div>
      <label class="flex items-center gap-2 text-sm mb-4"><input type="checkbox" ${DB.state.config.turmaNaPesagem === false ? '' : 'checked'} onchange="DB.state.config.turmaNaPesagem=this.checked;DB.save()" />
        Na pesagem, mostrar no celular para qual turma o animal vai</label>`
      : `<div class="card mb-4 text-sm text-stone-600"><p class="font-semibold mb-1">Nenhuma turma ainda.</p><p>Clique em "Dividir pelo peso": o app sugere os cortes e mostra quantas cabeças ficam em cada turma antes de salvar.</p></div>`}
    <div class="card" id="turma-animais">
      <div class="flex flex-wrap items-center gap-2 mb-3">
        <select class="select" style="width:auto" aria-label="Turma" onchange="Views._turmas.turma=this.value;App.render()"><option value="">Todas as turmas</option>${ts.map(t => `<option value="${t.id}" ${f.turma === t.id ? 'selected' : ''}>${U.esc(t.nome)}</option>`).join('')}<option value="sem" ${f.turma === 'sem' ? 'selected' : ''}>Sem turma (${sem.length})</option></select>
        <select class="select" style="width:auto" aria-label="Lote" onchange="Views._turmas.lote=this.value;App.render()"><option value="">Todos os lotes</option>${DB.lotes.list().map(l => `<option value="${l.id}" ${f.lote === l.id ? 'selected' : ''}>${U.esc(l.nome)}</option>`).join('')}</select>
        <span class="text-xs text-stone-500">${lista.length} animal(is)</span>
      </div>
      ${ts.length ? `<div class="flex flex-wrap items-center gap-2 mb-3 text-sm"><span>Mover os marcados para</span>
        <select id="tm-para" class="select" style="width:auto" aria-label="Turma de destino">${ts.map(t => `<option value="${t.id}">${U.esc(t.nome)}</option>`).join('')}<option value="">sem turma</option></select>
        <input id="tm-data" class="input" style="width:auto" type="date" aria-label="Dia da mudança" value="${hoje}" max="${hoje}" />
        <button class="btn btn-secondary btn-sm" onclick="Views.turmaMover()">Mover</button></div>` : ''}
      <div class="overflow-x-auto" style="max-height:560px;overflow-y:auto"><table class="table"><thead><tr><th><input type="checkbox" aria-label="Marcar todos" onchange="document.querySelectorAll('.tm-cb').forEach(c=>c.checked=this.checked)" /></th><th>Brinco</th><th>Lote</th><th>Turma</th><th class="text-right">Peso</th><th class="text-right">@</th><th>Pesado em</th></tr></thead><tbody>
        ${lista.map(x => `<tr><td><input type="checkbox" class="tm-cb" value="${x.b.id}" aria-label="Marcar ${U.esc(x.b.brinco)}" /></td><td class="font-mono"><a class="hover:underline" href="#/bovinos/${x.b.id}">${U.esc(x.b.brinco)}</a></td><td>${U.esc((DB.lotes.get(x.b.loteId) || {}).nome || '—')}</td><td>${Turmas.etiqueta(x.t)}</td><td class="text-right">${U.num(x.kg, 0)} kg</td><td class="text-right">${U.num(U.kgToArroba(x.kg), 1)}</td><td>${U.formatDate(x.data)}</td></tr>`).join('')
          || '<tr><td colspan="7" class="text-center text-stone-500 py-6">Nenhum animal</td></tr>'}</tbody></table></div>
    </div>`;
};

Views.turmaMover = function () {
  const ids = [...document.querySelectorAll('.tm-cb:checked')].map(c => c.value), data = document.getElementById('tm-data').value;
  if (!ids.length) { U.toast('Marque os animais na lista', 'error'); return; }
  if (!data || data > U.todayISO()) { U.toast('Data inválida', 'error'); return; }
  Turmas.mover(ids, document.getElementById('tm-para').value || null, data);
  U.toast(`${ids.length} animal(is) mudaram de turma`, 'success'); App.render();
};

const turmaCorSelect = (cor, extra = '') => `<select class="select" name="cor" aria-label="Cor" ${extra}>${TURMA_CORES.map(([n, c]) => `<option value="${c}" ${c === cor ? 'selected' : ''}>${n}</option>`).join('')}</select>`;

Views.turmaForm = function (id) {
  const t = id ? Turmas.get(id) : { nome: '', cor: TURMA_CORES[Turmas.list().length % TURMA_CORES.length][1], kgMin: null };
  U.modal(id ? 'Editar turma' : 'Nova turma', `<form id="ft" class="space-y-3">
      <div><label class="field-label" for="ft-nome">Nome *</label><input id="ft-nome" class="input" name="nome" value="${U.esc(t.nome)}" required placeholder="Ex.: Pesada, Refugo, Enfermaria" /></div>
      <div><label class="field-label">Cor</label>${turmaCorSelect(t.cor)}</div>
      <div><label class="field-label" for="ft-kg">A partir de quantos kg</label><input id="ft-kg" class="input" name="kgMin" type="number" min="0" step="1" value="${t.kgMin == null ? '' : t.kgMin}" /><div class="text-xs text-stone-500 mt-1">Vai até o começo da turma seguinte. Em branco, a pesagem não manda ninguém para ela. Mudar aqui não troca os animais que já foram separados.</div></div>
      <div class="flex justify-between gap-2">${id ? `<button type="button" class="btn btn-danger" onclick="Views.turmaArquivar('${id}')">Encerrar turma</button>` : '<span></span>'}<button class="btn btn-primary">Salvar</button></div></form>`, el => {
    el.querySelector('#ft').addEventListener('submit', e => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target)), nome = f.nome.trim(), kgMin = f.kgMin === '' ? null : Math.max(0, parseFloat(f.kgMin) || 0);
      if (!nome) return;
      if (kgMin != null && Turmas.list().some(x => x.id !== id && x.kgMin === kgMin)) { U.toast('Outra turma já começa nesse peso', 'error'); return; }
      Turmas.salvar(id, { nome, cor: f.cor, kgMin }); U.closeModal(); U.toast('Turma salva', 'success'); App.render();
    });
  });
};
Views.turmaArquivar = function (id) {
  const n = Turmas.animais(id).length;
  if (!U.confirm(`Encerrar a turma ${Turmas.get(id).nome}?${n ? ` ${n} animal(is) ficam sem turma.` : ''}`)) return;
  Turmas.arquivar(id); U.closeModal(); App.render();
};

// Divide pelo peso, com prévia. Só mexe nos animais escolhidos.
Views.turmaDividir = function () {
  const hoje = U.todayISO(), lotes = DB.lotes.list().filter(l => DB.bovinos.porLote(l.id).length);
  const todos = DB.bovinos.ativos().map(b => ({ b, kg: DB.pesagens.pesoAtual(b.id), data: DB.pesagens.dataUltimaPesagem(b.id) })).filter(x => x.kg > 0);
  if (!todos.length) { U.toast('Nenhum animal ativo com peso', 'error'); return; }
  const datas = [...new Set(todos.map(x => x.data))].sort().reverse().slice(0, 6);
  const atuais = Turmas.list().filter(t => t.kgMin != null);
  let linhas = [];
  U.modal('Dividir pelo peso', `<form id="fd" class="space-y-3">
      <div><div class="field-label">Lotes que entram</div><div class="flex flex-wrap gap-3 text-sm">${lotes.map(l => `<label class="flex items-center gap-1"><input type="checkbox" name="lote" value="${l.id}" checked /> ${U.esc(l.nome)}</label>`).join('')}</div></div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div><label class="field-label" for="fd-quem">Animais</label><select id="fd-quem" class="select">${datas.map((d, i) => `<option value="${d}">${i ? 'pesados desde ' : 'pesados em '}${U.formatDate(d)}</option>`).join('')}<option value="">todos, pelo último peso</option></select></div>
        <div><label class="field-label" for="fd-n">Quantas turmas</label><select id="fd-n" class="select">${[1, 2, 3, 4, 5, 6].map(n => `<option ${n === (atuais.length || 3) ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        <div><label class="field-label" for="fd-data">Dia da separação</label><input id="fd-data" class="input" type="date" value="${hoje}" max="${hoje}" required /></div>
      </div>
      <div id="fd-linhas"></div>
      <p id="fd-aviso" class="text-sm text-stone-600"></p>
      <div class="flex justify-between gap-2"><button type="button" class="btn btn-secondary" id="fd-sug">Sugerir cortes</button><button class="btn btn-primary">Salvar turmas</button></div></form>`, el => {
    const q = s => el.querySelector(s);
    const escolhidos = () => {
      const ls = new Set([...el.querySelectorAll('[name=lote]:checked')].map(c => c.value)), d = q('#fd-quem').value;
      return todos.filter(x => ls.has(x.b.loteId) && (!d || x.data >= d));
    };
    const previa = () => {
      const xs = escolhidos();
      linhas.forEach((l, i) => {
        const fim = linhas[i + 1] ? linhas[i + 1].kgMin : Infinity, aqui = xs.filter(x => x.kg >= l.kgMin && x.kg < fim), r = Turmas.resumo(aqui.map(x => x.b));
        q(`#fd-r${i}`).innerHTML = `<strong>${r.n} cabeças</strong>${r.n ? ` · média ${U.num(r.media, 0)} kg (${U.num(U.kgToArroba(r.media), 1)} @) · de ${U.num(r.min, 0)} a ${U.num(r.max, 0)} kg<br><span class="text-stone-500">${Turmas.porLoteTxt(aqui.map(x => x.b))}</span>` : ''}`;
        q(`#fd-a${i}`).textContent = i ? `= ${U.num(U.kgToArroba(l.kgMin), 1)} @` : 'os mais leves';
      });
      const fora = DB.bovinos.ativos().length - xs.length;
      q('#fd-aviso').textContent = `${xs.length} animais entram na divisão.${fora ? ` Os outros ${fora} ficam como estão.` : ''}`;
    };
    const desenhar = () => {
      q('#fd-linhas').innerHTML = linhas.map((l, i) => `<div class="p-2 mb-2 rounded" style="border:1px solid #e7e5e4;border-left:6px solid ${U.esc(l.cor)}" data-i="${i}">
        <div class="grid grid-cols-3 gap-2 items-end">
          <div><label class="field-label" for="fd-nome${i}">Turma</label><input id="fd-nome${i}" class="input" data-k="nome" value="${U.esc(l.nome)}" required /></div>
          <div><label class="field-label">Cor</label>${turmaCorSelect(l.cor, 'data-k="cor"')}</div>
          <div><label class="field-label" for="fd-kg${i}">A partir de (kg)</label><input id="fd-kg${i}" class="input" data-k="kgMin" type="number" min="0" step="1" value="${l.kgMin}" ${i ? '' : 'disabled'} /><div id="fd-a${i}" class="text-xs text-stone-500"></div></div>
        </div><div id="fd-r${i}" class="text-sm mt-1"></div></div>`).join('');
      previa();
    };
    const montar = sugerir => {
      const n = +q('#fd-n').value, cortes = Turmas.sugerir(escolhidos().map(x => x.kg), n), usar = !sugerir && atuais.length === n;
      linhas = cortes.map((k, i) => {
        const t = atuais[i], ant = linhas[i];
        return { id: t ? t.id : null, nome: ant && linhas.length === n ? ant.nome : usar && t ? t.nome : TURMA_NOMES[n][i], cor: ant ? ant.cor : t ? t.cor : TURMA_CORES[i][1], kgMin: i === 0 ? 0 : usar ? t.kgMin : k };
      });
      desenhar();
    };
    q('#fd-linhas').addEventListener('input', e => {
      const k = e.target.dataset.k, l = linhas[+e.target.closest('[data-i]').dataset.i];
      if (!k) return;
      l[k] = k === 'kgMin' ? parseFloat(e.target.value) || 0 : e.target.value;
      if (k === 'cor') e.target.closest('[data-i]').style.borderLeftColor = l.cor;
      previa();
    });
    el.querySelectorAll('[name=lote]').forEach(c => c.addEventListener('change', previa));
    q('#fd-quem').addEventListener('change', previa);
    q('#fd-n').addEventListener('change', () => montar(true));
    q('#fd-sug').addEventListener('click', () => montar(true));
    montar(false);
    q('#fd').addEventListener('submit', e => {
      e.preventDefault();
      const xs = escolhidos(), data = q('#fd-data').value;
      if (!xs.length) { U.toast('Nenhum animal escolhido', 'error'); return; }
      if (linhas.some(l => !l.nome.trim())) { U.toast('Dê nome a todas as turmas', 'error'); return; }
      if (linhas.some((l, i) => i && l.kgMin <= linhas[i - 1].kgMin)) { U.toast('Cada turma precisa começar em um peso maior que a anterior', 'error'); return; }
      const feitas = linhas.map(l => Turmas.salvar(l.id, { nome: l.nome.trim(), cor: l.cor, kgMin: l.kgMin }));
      linhas.forEach((l, i) => {
        const fim = linhas[i + 1] ? linhas[i + 1].kgMin : Infinity;
        Turmas.mover(xs.filter(x => x.kg >= l.kgMin && x.kg < fim).map(x => x.b.id), feitas[i].id, data);
      });
      // turma antiga que saiu da divisão: perde o corte e, se ficou vazia, é encerrada
      atuais.filter(t => !feitas.some(x => x.id === t.id)).forEach(t => { if (Turmas.animais(t.id).length) Turmas.salvar(t.id, { kgMin: null }); else Turmas.arquivar(t.id); });
      U.closeModal(); U.toast('Turmas salvas. Agora escolha o pasto de cada uma', 'success'); App.render();
    });
  });
};
