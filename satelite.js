// Satélite: vigor do capim (NDVI) das imagens Sentinel-2.
// Fonte pública e gratuita, sem cadastro: catálogo Earth Search e arquivos COG na AWS.
// Guarda só o recorte da fazenda, numa grade regular de ~10 m em lat/lng. Assim, quando um pasto é
// redesenhado, o histórico dele é recalculado na hora, sem baixar nada de novo.
const zlib = require('zlib');
const { fromUrl } = require('geotiff');

const CATALOGO = 'https://earth-search.aws.element84.com/v1/search';
const M_LAT = 110700; // metros por grau de latitude nesta região
const rad = g => g * Math.PI / 180;

// lat/lng (WGS84) -> UTM sul, metros
function utm(lat, lng, zona) {
  const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996, e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const p = rad(lat), dl = rad(lng - (zona * 6 - 183));
  const N = a / Math.sqrt(1 - e2 * Math.sin(p) ** 2), T = Math.tan(p) ** 2, C = ep2 * Math.cos(p) ** 2, A = Math.cos(p) * dl;
  const M = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * p - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * p)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * p) - (35 * e2 ** 3 / 3072) * Math.sin(6 * p));
  const x = k0 * N * (A + (1 - T + C) * A ** 3 / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5 / 120) + 500000;
  const y = k0 * (M + N * Math.tan(p) * (A * A / 2 + (5 - T + 9 * C + 4 * C * C) * A ** 4 / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6 / 720)) + 10000000;
  return [x, y];
}

// Grade que cobre os contornos com folga
function criarGrade(contornos, folgaM = 200, res = 10) {
  const pts = contornos.flat();
  const lats = pts.map(p => p[0]), lngs = pts.map(p => p[1]);
  const latMed = (Math.min(...lats) + Math.max(...lats)) / 2;
  const mLng = 111320 * Math.cos(rad(latMed));
  const norte = Math.max(...lats) + folgaM / M_LAT, sul = Math.min(...lats) - folgaM / M_LAT;
  const oeste = Math.min(...lngs) - folgaM / mLng, leste = Math.max(...lngs) + folgaM / mLng;
  const w = Math.round((leste - oeste) * mLng / res), h = Math.round((norte - sul) * M_LAT / res);
  return { norte, sul, leste, oeste, w, h, pixelHa: res * res / 1e4 };
}

// Índices da grade dentro de um polígono [[lat,lng],...]
function pixelsDoPoligono(g, pol) {
  const out = [];
  const X = pol.map(p => (p[1] - g.oeste) / (g.leste - g.oeste) * g.w);
  const Y = pol.map(p => (g.norte - p[0]) / (g.norte - g.sul) * g.h);
  for (let r = Math.max(0, Math.floor(Math.min(...Y))); r <= Math.min(g.h - 1, Math.ceil(Math.max(...Y))); r++) {
    const y = r + 0.5, xs = [];
    for (let i = 0, j = pol.length - 1; i < pol.length; j = i++) {
      if ((Y[i] > y) !== (Y[j] > y)) xs.push(X[i] + (y - Y[i]) / (Y[j] - Y[i]) * (X[j] - X[i]));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let c = Math.max(0, Math.ceil(xs[k] - 0.5)); c + 0.5 < xs[k + 1] && c < g.w; c++) out.push(r * g.w + c);
    }
  }
  return out;
}

// Byte guardado: 0 = sem dado (nuvem, sombra, água); 1..255 = NDVI de -0,2 a 1,0
const codificar = v => Math.max(1, Math.min(255, Math.round((v + 0.2) / 1.2 * 254) + 1));
const decodificar = b => (b - 1) / 254 * 1.2 - 0.2;

// Procura as passagens. Pede pelo quadrante inteiro (110 x 110 km), não pela localização da fazenda.
async function buscarCenas({ zona, faixa, quadrante }, desde, ate) {
  let corpo = {
    collections: ['sentinel-2-l2a'], limit: 100, datetime: `${desde}T00:00:00Z/${ate}T23:59:59Z`,
    query: { 'mgrs:utm_zone': { eq: zona }, 'mgrs:latitude_band': { eq: faixa }, 'mgrs:grid_square': { eq: quadrante } },
  };
  const porDia = {};
  for (let pag = 0; corpo && pag < 30; pag++) {
    const r = await fetch(CATALOGO, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(corpo), signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error('catálogo de satélite respondeu ' + r.status);
    const j = await r.json();
    (j.features || []).forEach(f => {
      const p = f.properties, data = p.datetime.slice(0, 10);
      const c = {
        id: f.id, data, nuvemCena: p['eo:cloud_cover'],
        red: f.assets.red.href, nir: f.assets.nir.href, scl: f.assets.scl.href,
        // desde 2022 o original vem somado de 1000. O catálogo diz se já corrigiu, mas erra em algumas datas
        // (fev–mar/2025): aqui só levanta a suspeita, e quem decide é o valor da imagem, em lerCena
        suspeita: !p['earthsearch:boa_offset_applied'] && parseFloat(p['s2:processing_baseline'] || '0') >= 4,
      };
      if (!porDia[data] || c.id > porDia[data].id) porDia[data] = c; // reprocessamento mais novo do mesmo dia
    });
    const prox = (j.links || []).find(l => l.rel === 'next');
    corpo = prox && prox.body ? { ...corpo, ...prox.body } : null;
  }
  return Object.values(porDia).sort((a, b) => a.data.localeCompare(b.data));
}

async function lerJanela(url, coords) {
  const img = await (await fromUrl(url)).getImage();
  const [ox, oy] = img.getOrigin(), [rx, ry] = img.getResolution();
  const xs = coords.x.map(x => Math.floor((x - ox) / rx)), ys = coords.y.map(y => Math.floor((y - oy) / ry));
  const min = a => a.reduce((m, v) => v < m ? v : m, Infinity), max = a => a.reduce((m, v) => v > m ? v : m, -Infinity);
  const x0 = min(xs) - 2, x1 = max(xs) + 3, y0 = min(ys) - 2, y1 = max(ys) + 3;
  if (x0 < 0 || y0 < 0 || x1 > img.getWidth() || y1 > img.getHeight()) throw new Error('a fazenda está fora do quadrante');
  const [dados] = await img.readRasters({ window: [x0, y0, x1, y1] });
  return { dados, larg: x1 - x0, alt: y1 - y0, idx: xs.map((x, i) => (ys[i] - y0) * (x1 - x0) + (x - x0)) };
}

function coordsDaGrade(g, zona) {
  const x = new Array(g.w * g.h), y = new Array(g.w * g.h);
  for (let r = 0; r < g.h; r++) for (let c = 0; c < g.w; c++) {
    const [e, n] = utm(g.norte - (r + 0.5) / g.h * (g.norte - g.sul), g.oeste + (c + 0.5) / g.w * (g.leste - g.oeste), zona);
    x[r * g.w + c] = e; y[r * g.w + c] = n;
  }
  return { x, y };
}

const RUIM = new Set([0, 1, 3, 8, 9, 10, 11]); // sem dado, defeito, sombra, nuvens, neve
// Lê uma passagem e devolve a grade de NDVI
async function lerCena(cena, g, coords) {
  const scl = await lerJanela(cena.scl, coords);
  const n = g.w * g.h, out = new Uint8Array(n);
  // margem de 20 m em volta de nuvem e sombra, onde o valor já vem contaminado
  const ruim = new Uint8Array(scl.dados.length);
  scl.dados.forEach((v, i) => {
    if (!RUIM.has(v)) return;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const X = i % scl.larg + dx, Y = Math.floor(i / scl.larg) + dy;
      if (X >= 0 && Y >= 0 && X < scl.larg && Y < scl.alt) ruim[Y * scl.larg + X] = 1;
    }
  });
  const usavel = scl.idx.map(k => !ruim[k] && scl.dados[k] !== 6);
  if (usavel.filter(Boolean).length < n * 0.03) return out; // tudo nublado: nem baixa o resto
  const [red, nir] = await Promise.all([lerJanela(cena.red, coords), lerJanela(cena.nir, coords)]);
  // sem correção, nenhum ponto do vermelho fica abaixo de ~1000; se os mais escuros ficam, já veio corrigida
  const escuros = red.idx.filter((k, i) => usavel[i] && red.dados[k]).map(k => red.dados[k]).sort((a, b) => a - b);
  const desconto = cena.suspeita && escuros[Math.floor(escuros.length / 100)] >= 1000 ? 1000 : 0;
  for (let i = 0; i < n; i++) {
    if (!usavel[i]) continue;
    const r0 = red.dados[red.idx[i]], n0 = nir.dados[nir.idx[i]];
    if (!r0 || !n0) continue;
    const r = Math.max(1, r0 - desconto), v = Math.max(1, n0 - desconto);
    out[i] = codificar((v - r) / (v + r));
  }
  return out;
}

const media = (dados, px) => {
  let s = 0, k = 0;
  px.forEach(i => { if (dados[i]) { s += decodificar(dados[i]); k++; } });
  return { media: k ? s / k : null, valido: px.length ? k / px.length : 0 };
};

const compactar = u8 => zlib.gzipSync(Buffer.from(u8));
const descompactar = b => new Uint8Array(zlib.gunzipSync(Buffer.from(b)));

module.exports = { criarGrade, pixelsDoPoligono, buscarCenas, coordsDaGrade, lerCena, media, compactar, descompactar, decodificar, utm };
