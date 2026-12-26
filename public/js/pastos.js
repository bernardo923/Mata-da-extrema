// ===== Telas: Pastos (mapa, satélite, rodízio, ganho) e Previsão de abate =====
const Pastos = {
  base: null, serie: null, status: null, img: null, mapa: null, camadas: {}, desenho: null, sel: 'fazenda',

  async api(url, opts) {
    const r = await DB._fetch(url, opts);
    if (!r.ok) throw Object.assign(new Error('erro ' + r.status), { status: r.status });
    return r.json();
  },
  leaflet() {
    if (window.L) return Promise.resolve();
    return (this._leaflet = this._leaflet || new Promise((ok, erro) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      document.head.appendChild(css);
      const s = document.createElement('script');
      s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      s.onload = ok; s.onerror = () => { this._leaflet = null; erro(new Error('mapa')); };
      document.head.appendChild(s);
    }));
  },
  area(pol) { // hectares
    if (!pol || pol.length < 3) return 0;
    const lat = pol.reduce((s, p) => s + p[0], 0) / pol.length, kx = 111320 * Math.cos(lat * Math.PI / 180), ky = 110700;
    let s = 0;
    pol.forEach((p, i) => { const q = pol[(i + 1) % pol.length]; s += (p[1] - pol[0][1]) * kx * (q[0] - pol[0][0]) * ky - (q[1] - pol[0][1]) * kx * (p[0] - pol[0][0]) * ky; });
    return Math.abs(s) / 2 / 1e4;
  },
  // marrom (0,15) → amarelo → verde-escuro (0,80)
  cor(v) {
    const e = [[0.15, 140, 81, 10], [0.3, 216, 179, 101], [0.45, 246, 232, 140], [0.6, 127, 188, 65], [0.8, 0, 90, 50]];
    if (v <= e[0][0]) return e[0].slice(1);
    for (let i = 1; i < e.length; i++) if (v <= e[i][0]) { const t = (v - e[i - 1][0]) / (e[i][0] - e[i - 1][0]); return [1, 2, 3].map(k => Math.round(e[i - 1][k] + t * (e[i][k] - e[i - 1][k]))); }
    return e[e.length - 1].slice(1);
  },

  async montar() {
    const naTela = () => document.getElementById('mapa');
    if (this._relogio) { clearTimeout(this._relogio); this._relogio = null; }
    this.desenho = null; this.mapa = null; this.camadas = {};
    try {
      if (!this.base || this.base.vazio) this.base = await this.api('/api/mapa-base');
      if (!naTela()) return;
      if (this.base.vazio) { this.semMapa(); return; }
      await this.leaflet();
      if (!naTela()) return;
      this.criarMapa();
      await this.atualizarDados();
    } catch (e) {
      console.error(e);
      if (naTela()) naTela().innerHTML = '<div class="p-8 text-sm text-stone-500">Não consegui abrir o mapa. Confira a internet e recarregue a página.</div>';
    }
  },

  semMapa() {
    document.getElementById('mapa').innerHTML = `<div class="p-8 text-sm text-stone-600 max-w-md">
      <div class="font-semibold mb-1">Falta o mapa da fazenda</div>
      <p class="mb-3">Escolha o arquivo <span class="font-mono">mapa-base.json</span>. Ele fica guardado só no banco de dados do app.</p>
      <input type="file" id="mapa-arq" accept=".json,application/json" class="input" /></div>`;
    document.getElementById('mapa-arq').addEventListener('change', async e => {
      try {
        const corpo = await e.target.files[0].text(); JSON.parse(corpo);
        await this.api('/api/mapa-base', { method: 'PUT', body: corpo });
        this.base = null; U.toast('Mapa guardado', 'success'); App.render();
      } catch (err) { U.toast('Esse arquivo não é um mapa válido', 'error'); }
    });
  },

  criarMapa() {
    const m = this.mapa = L.map('mapa', { doubleClickZoom: false, maxZoom: 19 });
    L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, maxNativeZoom: 17, attribution: 'Imagem: Esri, Maxar' }).addTo(m);
    const b = this.base;
    m.fitBounds(b.contorno);
    m.createPane('vigor').style.zIndex = 350;
    const agua = L.layerGroup(b.agua.map(l => L.polyline(l, { color: '#38bdf8', weight: 1.5, interactive: false }))).addTo(m);
    const app = L.layerGroup([...b.app, ...b.reserva].map(l => L.polyline(l, { color: '#22c55e', weight: 1, dashArray: '4 4', interactive: false })));
    const divisa = L.polygon(b.contorno, { color: '#fff', weight: 2.5, fill: false, interactive: false }).addTo(m);
    this.camadas.pastos = L.layerGroup().addTo(m);
    this.camadas.vigor = L.layerGroup().addTo(m);
    this.camadas.fogo = L.layerGroup().addTo(m);
    L.control.layers(null, { 'Vigor do capim': this.camadas.vigor, 'Pastos': this.camadas.pastos, 'Água': agua, 'APP e reserva': app, 'Divisa': divisa, 'Focos de fogo': this.camadas.fogo }).addTo(m);
    L.control.scale({ imperial: false }).addTo(m);
    m.on('click', e => this.clique(e));
    this.desenharPastos();
  },

  desenharPastos() {
    const g = this.camadas.pastos;
    if (!g) return;
    g.clearLayers();
    DB.pastos.list().filter(p => (p.poligono || []).length >= 3).forEach(p => {
      if (this.desenho && this.desenho.id === p.id) return;
      const s = this.sel === p.id;
      L.polygon(p.poligono, { color: s ? '#fde047' : '#fb923c', weight: s ? 4 : 2, fillOpacity: 0.02 })
        .bindTooltip(U.esc(p.nome), { permanent: true, direction: 'center', className: 'rotulo-pasto' })
        .on('click', e => { if (this.desenho) return; L.DomEvent.stop(e); this.selecionar(p.id); }).addTo(g);
    });
  },

  async atualizarDados() {
    const [serie, status] = await Promise.all([this.api('/api/satelite/serie'), this.api('/api/satelite/status')]);
    if (!document.getElementById('mapa')) return;
    this.serie = serie; this.status = status;
    this.painel();
    const boas = serie.imagens.filter(i => i.valido >= 0.6);
    if (boas.length && !this.img) await this.mostrarImagem(boas[boas.length - 1].data); else if (this.img) await this.mostrarImagem(this.img);
    if (this.camadas.fogo) {
      this.camadas.fogo.clearLayers();
      (status.focos || []).forEach(f => L.circleMarker([f.lat, f.lng], { radius: 8, color: '#dc2626', fillOpacity: 0.7 }).bindTooltip(`Foco de fogo a ${U.num(f.km, 1)} km`).addTo(this.camadas.fogo));
    }
    if (status.rodando) this._relogio = setTimeout(() => { if (document.getElementById('mapa') && !this.desenho) this.atualizarDados().catch(() => {}); }, 15000);
  },

  async mostrarImagem(data) {
    this.img = data;
    const sel = document.getElementById('sat-data');
    if (sel) sel.value = data;
    const im = await this.api('/api/satelite/imagem/' + data);
    if (this.img !== data || !this.camadas.vigor) return; // já trocou de data
    const bin = atob(im.dados), cv = document.createElement('canvas');
    cv.width = im.w; cv.height = im.h;
    const cx = cv.getContext('2d'), id = cx.createImageData(im.w, im.h);
    for (let i = 0; i < bin.length; i++) {
      const b = bin.charCodeAt(i);
      if (!b) continue;
      const c = this.cor((b - 1) / 254 * 1.2 - 0.2);
      id.data.set([c[0], c[1], c[2], 255], i * 4);
    }
    cx.putImageData(id, 0, 0);
    const g = this.base.grade;
    this.camadas.vigor.clearLayers();
    L.imageOverlay(cv.toDataURL(), [[g.sul, g.oeste], [g.norte, g.leste]], { opacity: 0.75, pane: 'vigor', className: 'vigor-img' }).addTo(this.camadas.vigor);
  },
  passo(n) {
    const boas = this.serie.imagens.filter(i => i.valido >= 0.6), i = boas.findIndex(x => x.data === this.img) + n;
    if (boas[i]) this.mostrarImagem(boas[i].data).catch(() => U.toast('Não consegui abrir essa imagem', 'error'));
  },

  selecionar(id) { this.sel = this.sel === id ? 'fazenda' : id; this.desenharPastos(); this.painel(); },

  painel() {
    const s = this.serie, st = this.status;
    const barra = document.getElementById('sat-barra');
    if (!barra || !s) return;
    const boas = s.imagens.filter(i => i.valido >= 0.6);
    const andamento = st.rodando
      ? `<span class="text-amber-700">Baixando imagens: ${st.feitas} de ${st.total || '…'}</span>`
      : st.erro ? `<span class="text-red-700">${U.esc(st.erro)}</span>` : `${boas.length} imagens limpas${st.falhas ? ` · ${st.falhas} falharam e serão tentadas de novo` : ''}`;
    barra.innerHTML = `
      ${boas.length ? `<div class="flex items-center gap-1">
        <button class="btn btn-icon" onclick="Pastos.passo(-1)" aria-label="Imagem anterior">‹</button>
        <select id="sat-data" class="select" style="width:auto" aria-label="Data da imagem" onchange="Pastos.mostrarImagem(this.value)">${[...boas].reverse().map(i => `<option value="${i.data}">${U.formatDate(i.data)}</option>`).join('')}</select>
        <button class="btn btn-icon" onclick="Pastos.passo(1)" aria-label="Próxima imagem">›</button></div>` : ''}
      <div class="flex items-center gap-2 text-xs text-stone-500"><span>pouco verde</span><span style="display:inline-block;width:110px;height:10px;border-radius:5px;background:linear-gradient(90deg,rgb(140,81,10),rgb(216,179,101),rgb(246,232,140),rgb(127,188,65),rgb(0,90,50))"></span><span>muito verde</span></div>
      <div class="text-xs text-stone-500">${andamento}</div>
      <button class="btn btn-secondary btn-sm" ${st.rodando ? 'disabled' : ''} onclick="Pastos.buscar()">Buscar imagens novas</button>`;
    if (this.img) document.getElementById('sat-data').value = this.img;

    const fogo = document.getElementById('fogo');
    fogo.innerHTML = (st.focos || []).length ? `<div class="card mb-4" style="border-color:#fca5a5;background:#fef2f2"><strong class="text-red-700">🔥 ${st.focos.length} foco(s) de fogo perto da fazenda</strong>
      <span class="text-sm">nos últimos 3 dias. O mais próximo está a ${U.num(Math.min(...st.focos.map(f => f.km)), 1)} km. Fonte: INPE.</span></div>` : '';

    const sit = Manejo.situacaoPastos(s), v = (x, sinal) => x == null ? '—' : (sinal && x > 0 ? '+' : '') + U.num(x, 2);
    document.getElementById('pastos-lista').innerHTML = sit.length ? `<div class="overflow-x-auto"><table class="table"><thead><tr>
        <th>Pasto</th><th class="text-right">Área</th><th>Gado agora</th><th class="text-right">Lotação</th><th class="text-right">Vigor</th><th class="text-right">No mês</th><th class="text-right">Contra a época</th><th>Sugestão</th><th></th></tr></thead><tbody>
      ${sit.map(r => `<tr class="clickable" onclick="Pastos.selecionar('${r.pasto.id}')" ${this.sel === r.pasto.id ? 'style="background:#fefce8"' : ''}>
        <td><div class="font-semibold">${U.esc(r.pasto.nome)}</div><div class="text-xs text-stone-500">${U.esc(r.pasto.capim || '')}</div></td>
        <td class="text-right">${U.num(r.pasto.ha, 1)} ha${r.mataHa >= 0.5 ? `<div class="text-xs text-stone-500">${U.num(r.capimHa, 1)} de capim</div>` : ''}</td>
        <td>${r.lotes.map(x => `${U.esc(x.nome)}<div class="text-xs text-stone-500">${x.cab} cab. · ${x.dias} dia(s)</div>`).join('') || `<span class="text-stone-500">${r.descanso == null ? 'vazio' : 'vazio há ' + r.descanso + ' dias'}</span>`}</td>
        <td class="text-right">${r.uaHa == null ? '—' : U.num(r.uaHa, 1) + ' UA/ha'}</td>
        <td class="text-right font-semibold">${v(r.vigor)}</td>
        <td class="text-right">${v(r.tendencia, 1)}</td>
        <td class="text-right">${v(r.contraNormal, 1)}</td>
        <td><span class="badge ${r.sugestao.cls}">${r.sugestao.t}</span><div class="text-xs text-stone-500 mt-1">${U.esc(r.sugestao.porque)}${r.longoPrazo != null && r.longoPrazo <= -0.04 ? '. Vem perdendo para o resto da fazenda no último ano: possível degradação' : ''}</div></td>
        <td class="text-right" style="white-space:nowrap"><button class="btn btn-icon" onclick="event.stopPropagation();Views.pastoForm('${r.pasto.id}')">Editar</button></td></tr>`).join('')}
      </tbody></table></div>
      <p class="text-xs text-stone-500 mt-3">Vigor é o NDVI, o quanto o capim está verde (na prática, de 0,2 a 0,85). A mata é descontada por estimativa: o que continua verde em agosto e setembro. "No mês" compara com 20 a 45 dias antes. "Contra a época" compara com a mesma época dos anos anteriores. As sugestões não medem quilos de capim: confirme no olho antes de mover o gado.</p>`
      : `<div class="text-sm text-stone-600"><p class="mb-1 font-semibold">Nenhum pasto desenhado ainda.</p><p>Clique em "Desenhar pasto" e marque os cantos da cerca sobre a imagem. O histórico do satélite aparece na hora.</p></div>`;
    this.grafico();
  },

  // um traço por ano, de julho a junho, para comparar a mesma época
  grafico() {
    const cv = document.getElementById('graf-vigor');
    if (!cv || !window.Chart) return;
    if (this._graf) this._graf.destroy();
    const p = DB.pastos.get(this.sel), s = p ? this.serie.pastos[p.id] || [] : this.serie.fazenda;
    document.getElementById('graf-titulo').textContent = 'Vigor ao longo do ano: ' + (p ? p.nome : 'fazenda inteira');
    const anos = {};
    this.serie.imagens.forEach((im, i) => {
      if (s[i] == null) return;
      const [a, m] = im.data.split('-').map(Number), ini = m >= 7 ? a : a - 1;
      (anos[ini] = anos[ini] || []).push({ x: Math.round((Date.parse(im.data) - Date.UTC(ini, 6, 1)) / DIA), y: s[i], data: im.data });
    });
    const ks = Object.keys(anos).sort(), cores = ['#d6d3d1', '#a8a29e', '#78716c', '#15803d'];
    this._graf = new Chart(cv, {
      type: 'line',
      data: { datasets: ks.map((k, i) => ({ label: `${k}/${String(+k + 1).slice(2)}`, data: anos[k], borderColor: cores[cores.length - ks.length + i] || '#d6d3d1', backgroundColor: 'transparent', borderWidth: i === ks.length - 1 ? 3 : 1.5, pointRadius: i === ks.length - 1 ? 3 : 1.5, tension: 0.25 })) },
      options: {
        maintainAspectRatio: false, animation: false, parsing: false,
        scales: {
          x: { type: 'linear', min: 0, max: 365, ticks: { stepSize: 30.42, maxRotation: 0, callback: val => ['jul', 'ago', 'set', 'out', 'nov', 'dez', 'jan', 'fev', 'mar', 'abr', 'mai', 'jun'][Math.round(val / 30.42)] || '' }, grid: { display: false } },
          y: { suggestedMin: 0.2, suggestedMax: 0.8, ticks: { callback: x => U.num(x, 1) } },
        },
        plugins: { legend: { position: 'bottom' }, tooltip: { callbacks: { title: i => U.formatDate(i[0].raw.data), label: i => `Vigor ${U.num(i.raw.y, 2)}` } } },
      },
    });
  },

  async buscar() {
    try { await this.api('/api/satelite/atualizar', { method: 'POST' }); await new Promise(r => setTimeout(r, 1500)); await this.atualizarDados(); }
    catch (e) { U.toast('Não consegui buscar agora', 'error'); }
  },

  // ---------- Desenho ----------
  iniciarDesenho(id) {
    if (!this.mapa) { U.toast('Espere o mapa abrir', 'error'); return; }
    U.closeModal();
    const p = id ? DB.pastos.get(id) : null;
    if (this.desenho) this.desenho.g.remove();
    this.desenho = { id: id || null, ajuste: !!(p && p.poligono.length), pts: p ? p.poligono.map(x => [...x]) : [], g: L.layerGroup().addTo(this.mapa) };
    if (this.camadas.vigor) this.mapa.removeLayer(this.camadas.vigor); // a cerca aparece melhor sem as cores
    document.getElementById('mapa').style.cursor = 'crosshair';
    document.getElementById('mapa').scrollIntoView({ block: 'center' });
    if (p && p.poligono.length) this.mapa.fitBounds(p.poligono);
    this.desenharPastos(); this.redesenhar();
  },
  // gruda no canto de um pasto vizinho ou na divisa, para a cerca comum ficar igual nos dois
  grudar(ll, ignorar) {
    const px = this.mapa.latLngToContainerPoint(ll);
    let melhor = null, dist = 14;
    const cantos = [...DB.pastos.list().filter(p => !this.desenho || p.id !== this.desenho.id).flatMap(p => p.poligono || []), ...this.base.contorno];
    cantos.forEach(c => { const d = px.distanceTo(this.mapa.latLngToContainerPoint(c)); if (d < dist && c !== ignorar) { dist = d; melhor = c; } });
    const r = melhor || [ll.lat, ll.lng];
    return [Math.round(r[0] * 1e6) / 1e6, Math.round(r[1] * 1e6) / 1e6];
  },
  clique(e) {
    if (!this.desenho || this.desenho.ajuste) return; // pasto existente: arrasta os cantos
    this.desenho.pts.push(this.grudar(e.latlng)); this.redesenhar();
  },
  redesenhar() {
    const d = this.desenho, b = document.getElementById('desenho-barra');
    if (!d) { b.classList.add('hidden'); return; }
    d.g.clearLayers();
    const forma = L.polygon(d.pts, { color: '#fde047', weight: 3, fillOpacity: 0.15, interactive: false }).addTo(d.g);
    d.pts.forEach((p, i) => {
      const k = L.marker(p, { draggable: true, icon: L.divIcon({ className: 'canto', iconSize: [14, 14] }) }).addTo(d.g);
      k.on('drag', ev => { d.pts[i] = [ev.latlng.lat, ev.latlng.lng]; forma.setLatLngs(d.pts); });
      k.on('dragend', () => { d.pts[i] = this.grudar(k.getLatLng()); this.redesenhar(); });
      k.on('contextmenu', () => { if (d.pts.length > 3) { d.pts.splice(i, 1); this.redesenhar(); } });
      if (d.ajuste) { // ponto no meio do lado: arrastar cria um canto novo
        const q = d.pts[(i + 1) % d.pts.length];
        const meio = L.marker([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], { draggable: true, icon: L.divIcon({ className: 'canto meio', iconSize: [10, 10] }) }).addTo(d.g);
        meio.on('dragend', () => { d.pts.splice(i + 1, 0, this.grudar(meio.getLatLng())); this.redesenhar(); });
      }
    });
    b.classList.remove('hidden');
    b.innerHTML = `<div class="text-sm flex-1">${d.ajuste ? 'Arraste os cantos para ajustar a cerca. O ponto menor cria um canto novo.' : 'Clique em cada canto da cerca.'} <strong>${U.num(this.area(d.pts), 1)} ha</strong></div>
      ${d.ajuste ? '' : `<button class="btn btn-secondary btn-sm" ${d.pts.length ? '' : 'disabled'} onclick="Pastos.desfazer()">Desfazer ponto</button>`}
      <button class="btn btn-secondary btn-sm" onclick="Pastos.cancelar()">Cancelar</button>
      <button class="btn btn-primary btn-sm" ${d.pts.length >= 3 ? '' : 'disabled'} onclick="Pastos.concluir()">Concluir</button>`;
  },
  desfazer() { this.desenho.pts.pop(); this.redesenhar(); },
  cancelar() {
    if (this.desenho) this.desenho.g.remove();
    this.desenho = null; this.redesenhar(); this.desenharPastos();
    document.getElementById('mapa').style.cursor = '';
    if (this.camadas.vigor) this.camadas.vigor.addTo(this.mapa);
  },
  async concluir() {
    const { id, pts } = this.desenho, ha = Math.round(this.area(pts) * 10) / 10;
    if (id) { DB.pastos.update(id, { poligono: pts, ha }); this.cancelar(); U.toast('Cerca ajustada', 'success'); await this.recalcular(); }
    else Views.pastoForm(null, { poligono: pts, ha });
  },
  // o servidor calcula a partir do que está salvo: espera salvar e pede de novo
  async recalcular() {
    clearTimeout(DB._saveTimer); DB._saveTimer = null;
    try { await DB._sync(); await this.atualizarDados(); } catch (e) { console.error(e); }
  },
};

Views.pastos = function () {
  setTimeout(() => Pastos.montar(), 0);
  const ocup = Manejo.ocupacoes().sort((a, b) => b.de.localeCompare(a.de));
  const ganho = Manejo.ganhoPorPasto(), comPasto = ganho.filter(g => g.pastoId !== 'sem'), custo = Manejo.custoDia();
  return `
    <div id="fogo"></div>
    <div class="flex flex-wrap items-center justify-between gap-3 mb-3">
      <div id="sat-barra" class="flex flex-wrap items-center gap-3"><span class="text-xs text-stone-500">Abrindo o satélite…</span></div>
      <div class="flex gap-2"><button class="btn btn-secondary" onclick="Pastos.iniciarDesenho()">Desenhar pasto</button><button class="btn btn-primary" onclick="Views.movForm()">Mudar gado de pasto</button></div>
    </div>
    <div id="desenho-barra" class="hidden card mb-3 flex flex-wrap items-center gap-2" style="padding:.6rem 1rem;background:#fefce8;border-color:#fde047"></div>
    <div id="mapa" class="card p-0 mb-4" style="height:min(560px,70vh);padding:0;position:relative;z-index:0;overflow:hidden"></div>
    <div class="card mb-4"><div class="card-title">Situação dos pastos</div><div id="pastos-lista" class="text-sm text-stone-500">Carregando…</div></div>
    <div class="card mb-4"><div class="card-title" id="graf-titulo">Vigor ao longo do ano</div><div style="height:280px"><canvas id="graf-vigor"></canvas></div></div>

    <div class="card mb-4"><div class="card-title">Ganho por pasto</div>
      ${comPasto.length ? `<div class="overflow-x-auto"><table class="table"><thead><tr><th>Pasto</th><th class="text-right">Animais</th><th class="text-right">Dias medidos</th><th class="text-right">Ganho por dia</th><th class="text-right">@ produzidas</th><th class="text-right">@ por ha</th><th class="text-right">Custo da @</th><th>Certeza</th></tr></thead><tbody>
        ${ganho.map(g => `<tr ${g.pastoId === 'sem' ? 'class="text-stone-500"' : ''}><td class="font-semibold">${g.pasto ? U.esc(g.pasto.nome) : 'Sem pasto informado'}</td>
          <td class="text-right">${g.animais}</td><td class="text-right">${U.num(g.cabDias / g.animais, 0)}</td><td class="text-right">${U.num(g.gmd, 2)} kg</td><td class="text-right">${U.num(g.arrobas, 1)}</td>
          <td class="text-right">${g.arrobaHa == null ? '—' : U.num(g.arrobaHa, 1)}</td><td class="text-right">${g.custoArroba == null ? '—' : U.money(g.custoArroba)}</td>
          <td>${g.pastoId === 'sem' ? '—' : g.certeza >= 0.8 ? '<span class="badge badge-green">medido</span>' : '<span class="badge badge-amber">rateado</span>'}</td></tr>`).join('')}</tbody></table></div>
        <p class="text-xs text-stone-500 mt-3">"Medido": o gado ficou no mesmo pasto entre duas pesagens. "Rateado": passou por mais de um, e o ganho foi dividido pelos dias e pela época. O custo usa ${U.money(custo.valor)} por cabeça por dia, a média da fazenda nos últimos 12 meses, sem a compra do gado nem juros.</p>`
      : `<p class="text-sm text-stone-600">Aparece quando houver duas pesagens do mesmo animal, com pelo menos 15 dias entre elas, e o pasto registrado nesse período. Registre hoje onde cada lote ou turma está em "Mudar gado de pasto".</p>`}
    </div>

    <div class="card"><div class="card-title">Mudanças de pasto</div>
      ${ocup.length ? `<div class="overflow-x-auto"><table class="table"><thead><tr><th>Lote ou turma</th><th>Pasto</th><th>Entrou</th><th>Saiu</th><th class="text-right">Dias</th></tr></thead><tbody>
        ${ocup.slice(0, 40).map(o => `<tr><td>${U.esc(Manejo.nomeDe(o))}</td><td>${U.esc((DB.pastos.get(o.pastoId) || {}).nome || '?')}</td><td>${U.formatDate(o.de)}</td><td>${o.ate ? U.formatDate(o.ate) : 'está lá'}</td><td class="text-right">${U.daysBetween(o.de, o.ate || U.todayISO())}</td></tr>`).join('')}</tbody></table></div>
        <button class="btn btn-icon mt-3" onclick="Views.movCorrigir()">Corrigir um lançamento</button>` : '<p class="text-sm text-stone-500">Nenhuma mudança registrada.</p>'}
    </div>`;
};

Views.pastoForm = function (id, novo) {
  const p = id ? DB.pastos.get(id) : { nome: '', capim: '', observacoes: '', ...novo };
  U.modal(id ? 'Editar pasto' : 'Novo pasto', `
    <form id="fp" class="space-y-3">
      <div><label class="field-label">Nome do pasto *</label><input class="input" name="nome" value="${U.esc(p.nome)}" required placeholder="Ex.: Pasto do curral" /></div>
      <div><label class="field-label">Capim</label><input class="input" name="capim" value="${U.esc(p.capim)}" placeholder="Ex.: Braquiarão, Mombaça" /></div>
      <div><label class="field-label">Área em hectares</label><input class="input" name="ha" type="number" step="0.1" min="0" value="${p.ha}" /><div class="text-xs text-stone-500 mt-1">Medida pelo desenho. Mude só se tiver a medida certa.</div></div>
      <div><label class="field-label">Observações</label><textarea class="textarea" name="observacoes">${U.esc(p.observacoes || '')}</textarea></div>
      <div class="flex justify-between gap-2">${id ? `<div class="flex gap-2"><button type="button" class="btn btn-secondary" onclick="Pastos.iniciarDesenho('${id}')">${p.poligono.length ? 'Ajustar' : 'Desenhar'} cerca</button><button type="button" class="btn btn-danger" onclick="Views.pastoDelete('${id}')">Excluir</button></div>` : '<span></span>'}
      <button class="btn btn-primary">Salvar</button></div>
    </form>`, el => {
    el.querySelector('#fp').addEventListener('submit', async e => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target)), d = { nome: f.nome.trim(), capim: f.capim.trim(), ha: parseFloat(f.ha) || 0, observacoes: f.observacoes.trim() };
      if (!d.nome) return;
      if (id) DB.pastos.update(id, d); else DB.pastos.add({ ...d, poligono: p.poligono });
      U.closeModal();
      if (Pastos.desenho) Pastos.cancelar();
      U.toast('Pasto salvo', 'success');
      Pastos.desenharPastos();
      await Pastos.recalcular();
    });
  });
};
Views.pastoDelete = function (id) {
  const p = DB.pastos.get(id), n = DB.movs.list().filter(m => m.pastoId === id).length;
  if (!U.confirm(`Excluir o pasto ${p.nome}?${n ? ` As ${n} mudança(s) de gado para ele também serão apagadas.` : ''}`)) return;
  DB.pastos.remove(id); U.closeModal(); Pastos.sel = 'fazenda'; App.render();
};

Views.movForm = function (chave) {
  const pastos = DB.pastos.list(), turmas = Turmas.list();
  // com turmas, o lote só vale para quem ainda não está em nenhuma
  const lotes = DB.lotes.list().map(l => { const bs = DB.bovinos.porLote(l.id), n = bs.filter(b => !Turmas.atual(b)).length; return { l, n, parte: n < bs.length }; }).filter(x => x.n);
  if (!turmas.length && !lotes.length) { U.toast('Nenhum animal ativo', 'error'); return; }
  const op = (k, nome) => { const a = Manejo.pastoDe(k); return `<option value="${k}" ${k === chave ? 'selected' : ''}>${nome}${a ? ' — está em ' + U.esc(a.nome) : ''}</option>`; };
  U.modal('Mudar gado de pasto', `<form id="fm" class="space-y-3">
      <div><label class="field-label" for="fm-quem">Quem mudou *</label><select id="fm-quem" class="select" name="chave" required>
        ${turmas.length ? `<optgroup label="Turmas">${turmas.map(t => op('t:' + t.id, `${U.esc(t.nome)} (${Turmas.animais(t.id).length} cabeças)`)).join('')}</optgroup>` : ''}
        ${lotes.length ? `<optgroup label="Lotes">${lotes.map(x => op('l:' + x.l.id, `${U.esc(x.l.nome)}${x.parte ? ', só os sem turma' : ''} (${x.n} cabeças)`)).join('')}</optgroup>` : ''}</select></div>
      <div><label class="field-label" for="fm-pasto">Entrou no pasto *</label><select id="fm-pasto" class="select" name="pastoId">${pastos.map(p => `<option value="${p.id}">${U.esc(p.nome)}</option>`).join('')}<option value="novo">+ Pasto novo…</option></select></div>
      <div id="fm-novo" class="${pastos.length ? 'hidden' : ''}"><label class="field-label" for="fm-nome">Nome do pasto novo *</label><input id="fm-nome" class="input" name="nome" placeholder="Ex.: Pasto do curral" /><div class="text-xs text-stone-500 mt-1">A cerca pode ser desenhada depois, na aba Pastos.</div></div>
      <div><label class="field-label" for="fm-data">Dia da entrada *</label><input id="fm-data" class="input" type="date" name="data" value="${U.todayISO()}" max="${U.todayISO()}" required /></div>
      <div class="flex justify-end"><button class="btn btn-primary">Salvar</button></div></form>`, el => {
    const sel = el.querySelector('#fm-pasto');
    sel.addEventListener('change', () => el.querySelector('#fm-novo').classList.toggle('hidden', sel.value !== 'novo'));
    el.querySelector('#fm').addEventListener('submit', e => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target)), nome = f.nome.trim(), id = f.chave.slice(2);
      let pastoId = f.pastoId;
      if (pastoId === 'novo') {
        if (!nome) { U.toast('Escreva o nome do pasto', 'error'); return; }
        const igual = pastos.find(p => p.nome.trim().toLowerCase() === nome.toLowerCase());
        pastoId = (igual || DB.pastos.add({ nome })).id;
      }
      DB.movs.add({ loteId: f.chave[0] === 'l' ? id : null, turmaId: f.chave[0] === 't' ? id : null, pastoId, data: f.data });
      U.closeModal(); U.toast('Mudança registrada', 'success'); App.render();
    });
  });
};
Views.movCorrigir = function () {
  const l = [...DB.movs.list()].sort((a, b) => b.data.localeCompare(a.data));
  U.modal('Lançamentos de mudança', `<table class="table"><tbody>${l.map(m => `<tr><td>${U.formatDate(m.data)}</td><td>${U.esc(Manejo.nomeDe(m))} → ${U.esc((DB.pastos.get(m.pastoId) || {}).nome || '?')}</td><td>${m.origem === 'campo' ? '<span class="badge">campo</span>' : ''}</td>
    <td class="text-right"><button class="btn btn-icon" onclick="if (U.confirm('Apagar este lançamento?')) { DB.movs.remove('${U.esc(m.id)}'); U.closeModal(); App.render(); }">Apagar</button></td></tr>`).join('')}</tbody></table>`);
};

// ===== Previsão de abate =====
Views._abate = { lote: 'todos' };
Views.abate = function () {
  const st = Views._abate, prev = Manejo.previsao(st.lote), { cfg, animais, metaKg } = prev, cd = Manejo.custoDia();
  const custoDia = cfg.custoDia != null ? cfg.custoDia : cd.valor;
  const mesNome = iso => { const [a, m] = iso.split('-'); return ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'][m - 1] + '/' + a.slice(2); };
  const campo = (n, rot, val, passo, dica) => `<div><label class="field-label" for="ab-${n}">${rot}</label><input id="ab-${n}" class="input" name="${n}" type="number" step="${passo}" min="0" value="${val}" />${dica ? `<div class="text-xs text-stone-500 mt-1">${dica}</div>` : ''}</div>`;
  const filtro = `<select class="select" style="width:auto" aria-label="Lote" onchange="Views._abate.lote=this.value;App.render()"><option value="todos">Todos os lotes</option>${DB.lotes.list().map(l => `<option value="${l.id}" ${st.lote === l.id ? 'selected' : ''}>${U.esc(l.nome)}</option>`).join('')}</select>`;
  if (!animais.length) return `<div class="mb-4">${filtro}</div><div class="card text-sm text-stone-500">Nenhum animal ativo com peso neste lote.</div>`;

  const ord = [...animais].sort((a, b) => (a.data || '9').localeCompare(b.data || '9') || b.kgHoje - a.kgHoje);
  const prontos = animais.filter(a => a.kgHoje >= metaKg), datas = ord.map(a => a.data).filter(Boolean), meio = datas[Math.floor(datas.length / 2)];
  const meses = Manejo.melhorMes(prev), melhor = meses.reduce((m, x) => x.saldo > m.saldo ? x : m, meses[0]);
  const porMes = {};
  animais.forEach(a => { const k = a.data ? a.data.slice(0, 7) : 'nunca'; (porMes[k] = porMes[k] || []).push(a); });
  const ks = Object.keys(porMes).filter(k => k !== 'nunca').sort();
  const lotes = [...new Set(animais.map(a => a.loteId))], cores = ['#15803d', '#ca8a04', '#0369a1', '#9333ea', '#be123c', '#57534e'];
  const fraca = animais.filter(a => !a.base.startsWith('próprio')).length, velha = Math.max(...animais.map(a => U.daysBetween(a.ultimo.data, prev.hoje)));
  setTimeout(() => {
    const c1 = document.getElementById('g-abate'), c2 = document.getElementById('g-mes');
    if (!c1 || !window.Chart) return;
    new Chart(c1, { type: 'bar', data: { labels: ks.map(mesNome), datasets: lotes.map((l, i) => ({ label: (DB.lotes.get(l) || {}).nome || 'Sem lote', data: ks.map(k => porMes[k].filter(a => a.loteId === l).length), backgroundColor: cores[i % cores.length] })) }, options: { maintainAspectRatio: false, animation: false, scales: { x: { stacked: true, grid: { display: false } }, y: { stacked: true, ticks: { precision: 0 } } }, plugins: { legend: { position: 'bottom' } } } });
    new Chart(c2, { type: 'bar', data: { labels: meses.map((m, i) => i ? mesNome(m.data) : 'hoje'), datasets: [{ data: meses.map(m => Math.round(m.saldo)), backgroundColor: meses.map(m => m === melhor ? '#15803d' : m.saldo < 0 ? '#fca5a5' : '#bbf7d0') }] }, options: { maintainAspectRatio: false, animation: false, scales: { x: { grid: { display: false } }, y: { ticks: { callback: v => 'R$ ' + U.num(v, 0) } } }, plugins: { legend: { display: false }, tooltip: { callbacks: { label: i => { const m = meses[i.dataIndex]; return [`Resultado: ${U.money(m.saldo)} por cabeça`, `Peso médio: ${U.num(m.kg, 0)} kg`, `Custo de manter: ${U.money(m.custo)}`, `Juros: ${U.money(m.juros)}`]; } } } } } });
  }, 0);
  return `
    <div class="flex flex-wrap items-center justify-between gap-3 mb-4">${filtro}<span class="text-xs text-stone-500">Meta: ${U.num(cfg.metaArroba, 1)} @ = ${U.num(metaKg, 0)} kg vivos</span></div>
    <div class="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
      <div class="kpi-card"><div class="kpi-label">Já no peso</div><div class="kpi-value">${prontos.length} de ${animais.length}</div><div class="kpi-sub">peso estimado para hoje</div></div>
      <div class="kpi-card"><div class="kpi-label">Peso médio hoje</div><div class="kpi-value">${U.num(U.sum(animais, 'arrobaHoje') / animais.length, 1)} @</div><div class="kpi-sub">${U.num(U.sum(animais, 'kgHoje') / animais.length, 0)} kg, estimado</div></div>
      <div class="kpi-card"><div class="kpi-label">Metade no peso até</div><div class="kpi-value">${meio ? mesNome(meio) : '—'}</div><div class="kpi-sub">${ks.length ? `primeiro em ${mesNome(ks[0] + '-01')}, último em ${mesNome(ks[ks.length - 1] + '-01')}` : ''}</div></div>
      <div class="kpi-card"><div class="kpi-label">Melhor mês para vender o grupo</div><div class="kpi-value">${melhor === meses[0] ? 'agora' : mesNome(melhor.data)}</div><div class="kpi-sub">${melhor === meses[0] ? 'manter custa mais do que rende' : `${U.money(melhor.saldo)} a mais por cabeça do que hoje`}</div></div>
    </div>
    ${fraca || velha > 60 ? `<div class="card mb-4 text-sm" style="background:#fffbeb;border-color:#fde68a">
      ${fraca ? `<strong>${fraca} de ${animais.length} animais ainda sem ritmo próprio.</strong> Falta uma segunda pesagem individual com 60 dias ou mais de distância; até lá, a previsão deles usa o ritmo médio do lote ou o de referência. ` : ''}
      ${velha > 60 ? `A pesagem mais antiga tem ${velha} dias: o peso de hoje é estimado.` : ''}</div>` : ''}
    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4 mb-4">
      <div class="card"><div class="card-title">Animais que chegam ao peso em cada mês</div><div style="height:260px"><canvas id="g-abate"></canvas></div></div>
      <div class="card"><div class="card-title">Vender o grupo depois, contra vender hoje (R$ por cabeça)</div><div style="height:260px"><canvas id="g-mes"></canvas></div>
        <p class="text-xs text-stone-500 mt-2">Peso a mais × preço da @, menos o custo de manter e os juros. Usa o mesmo preço o ano todo, sem alta de entressafra.</p></div>
    </div>
    <form class="card mb-4" onsubmit="Views.abateSalvar(event)"><div class="card-title">Premissas</div>
      <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
        ${campo('metaArroba', 'Meta (@)', cfg.metaArroba, 0.1, `com ${U.num(Manejo.rendimento() * 100, 0)}% de rendimento`)}
        ${campo('preco', 'Preço da @ (R$)', cfg.preco, 0.01, 'confira com o frigorífico')}
        ${campo('gmdAguas', 'Ganho nas águas (kg/dia)', cfg.gmdAguas, 0.01, 'novembro a abril')}
        ${campo('gmdSeca', 'Ganho na seca (kg/dia)', cfg.gmdSeca, 0.01, 'maio a outubro')}
        ${campo('custoDia', 'Custo por cabeça por dia (R$)', custoDia.toFixed(2), 0.01, `média das despesas: ${U.money(cd.valor)}. Inclui gasto fixo, como salário. Para decidir a venda, ponha só o que deixaria de gastar sem o boi`)}
        ${campo('jurosAA', 'Juros (% ao ano)', cfg.jurosAA, 0.1, 'do dinheiro parado no boi')}
      </div><div class="flex justify-end mt-3"><button class="btn btn-primary">Recalcular</button></div></form>
    <div class="card p-0"><div class="px-4 pt-4 card-title">Animal por animal</div><div class="overflow-x-auto"><table class="table"><thead><tr><th>Brinco</th><th>Lote</th><th class="text-right">Última pesagem</th><th class="text-right">Estimado hoje</th><th class="text-right">Ritmo</th><th>Chega à meta</th><th>Entre</th><th>Base</th></tr></thead><tbody>
      ${ord.map(a => `<tr class="clickable" onclick="location.hash='#/bovinos/${a.b.id}'"><td class="font-mono">${U.esc(a.b.brinco)}</td><td>${U.esc((DB.lotes.get(a.loteId) || {}).nome || '—')}</td>
        <td class="text-right">${U.num(a.ultimo.kg, 0)} kg<div class="text-xs text-stone-500">${U.formatDate(a.ultimo.data)}</div></td><td class="text-right">${U.num(a.kgHoje, 0)} kg<div class="text-xs text-stone-500">${U.num(a.arrobaHoje, 1)} @</div></td>
        <td class="text-right">${U.num(a.ritmo * 100, 0)}%${a.alerta ? ' <span class="badge badge-red">ganhando pouco</span>' : ''}</td>
        <td class="font-semibold">${a.kgHoje >= metaKg ? '<span class="badge badge-green">no peso</span>' : a.data ? mesNome(a.data) : 'mais de 4 anos'}</td><td class="text-stone-500">${a.kgHoje >= metaKg || !a.cedo ? '' : mesNome(a.cedo) + ' e ' + (a.tarde ? mesNome(a.tarde) : 'mais de 4 anos')}</td><td class="text-stone-500">${a.base}</td></tr>`).join('')}
    </tbody></table></div><p class="text-xs text-stone-500 p-4">Ritmo: ganho medido contra o esperado para a época (100% = no esperado). Quanto mais curto o intervalo entre pesagens, mais ele é puxado para 100%. "Entre": 15% mais rápido e 15% mais lento.</p></div>`;
};
Views.abateSalvar = function (e) {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target)), n = {};
  Object.entries(f).forEach(([k, v]) => { n[k] = parseFloat(v); });
  if (!(n.metaArroba > 0) || !(n.preco > 0) || !(n.gmdAguas > 0) || !(n.gmdSeca >= 0)) { U.toast('Confira os números', 'error'); return; }
  // custo igual ao calculado: continua acompanhando as despesas
  if (!(n.custoDia >= 0) || Math.abs(n.custoDia - Manejo.custoDia().valor) < 0.006) n.custoDia = null;
  if (!(n.jurosAA >= 0)) n.jurosAA = 0;
  DB.state.config.abate = n; DB.save(); App.render();
};
