// Skynet: el pronosticador propio de la app.
//
// Sabe la fuerza de ataque y de defensa de cada equipo; de ahi salen los goles
// esperados de cada partido y, de ellos, las probabilidades de 1, X y 2. NO mira
// lo que dice Losilla del partido que pronostica (solo se guarda al lado para
// comparar) ni lo que vota la gente.
//
// La fuerza se aprendio con las quinielas de 2017/18 a 2026/27: de los
// marcadores y de los goles que daban a entender las probabilidades de Losilla.
// Sigue aprendiendo igual cada vez que se escruta una jornada (en meta).
//
// El pronostico y sus causas se recalculan mientras se puede apostar y quedan
// congelados al cierre (partidos.skynet y partidos.skynet_info). Nunca se
// rellena una jornada ya cerrada.

const db = require('./db');
const modelo = require('./skynet-modelo.json');

const CLAVE_ESTADO = 'skynet_estado_v2';
const { parametros: H, pesos: PESOS } = modelo;

const suma = (a) => a.reduce((x, y) => x + y, 0);
const normalizar = (a) => a.map((x) => x / suma(a));
const mayor = (a) => a.indexOf(Math.max(...a));

function claveEquipo(nombre, competicion) {
  const limpio = String(nombre || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '');
  return (competicion === 'femenino' ? 'F:' : '') + limpio;
}

// Equipo = [ataque, defensa, partidos vistos]
function equipo(equipos, nombre, competicion) {
  const inicial = H.ini[competicion] || 0;
  return equipos[claveEquipo(nombre, competicion)] || [inicial, inicial, 0];
}

function golesEsperados(equipos, p, casa = H.casa) {
  const l = equipo(equipos, p.local, p.competicion);
  const v = equipo(equipos, p.visitante, p.competicion);
  return [Math.exp(H.mu + casa + l[0] - v[1]), Math.exp(H.mu - casa + v[0] - l[1])];
}

function poisson(media) {
  const p = [Math.exp(-media)];
  for (let i = 1; i < 9; i++) p[i] = (p[i - 1] * media) / i;
  return p;
}

// Tres (o cuatro) porcentajes validos -> probabilidades; si falta algo, null
function porcentajes(valores) {
  const a = (valores || []).map((x) => (x === null || x === undefined || x === '' ? NaN : Number(x)));
  if (!a.length || a.some((x) => !(x >= 0)) || suma(a) < 90) return null;
  return normalizar(a.map((x) => Math.max(x, 0.5)));
}

// Goles esperados de cada equipo -> [1, X, 2]
function signosPorGoles(ml, mv) {
  const gl = poisson(ml);
  const gv = poisson(mv);
  const q = [0, 0, 0];
  for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) q[i > j ? 0 : i === j ? 1 : 2] += gl[i] * gv[j];
  return normalizar(q);
}

function probabilidadesSigno(goles) {
  const q = signosPorGoles(...goles);
  const x = [1, Math.log(q[0] / q[1]), Math.log(q[2] / q[1])];
  const punt = (pesos) => Math.exp(suma(pesos.map((v, i) => v * x[i])));
  return normalizar([punt(PESOS[0]), 1, punt(PESOS[1])]);
}

// Probabilidades de que un equipo meta 0, 1, 2 o M (3 o mas)
function golesPleno(media) {
  const q = poisson(media);
  return [q[0], q[1], q[2], Math.max(1 - q[0] - q[1] - q[2], 0)];
}

// Porcentajes enteros que suman 100
function enteros(probabilidades) {
  const r = probabilidades.map((x) => Math.floor(x * 100));
  const orden = probabilidades.map((x, i) => [x * 100 - r[i], i]).sort((a, b) => b[0] - a[0]);
  for (let i = 0, falta = 100 - suma(r); i < falta; i++) r[orden[i][1]]++;
  return r;
}

const losillaDe = (r) => porcentajes(r && [r.porc_1_dec, r.porc_X_dec, r.porc_2_dec]);

// { posicion: { valor: '1' | 'X' | '2' | '2-M', info } }. info son los datos con
// los que la pestaña Skynet explica el porque de cada pronostico.
function predecir(equipos, partidos, probabilidades) {
  const deLosilla = Object.fromEntries((probabilidades || []).map((r) => [Number(r.numero), r]));
  const dos = (a) => a.map((x) => Number(x.toFixed(2)));
  return Object.fromEntries(partidos.map((p) => {
    const goles = golesEsperados(equipos, p);
    const l = equipo(equipos, p.local, p.competicion);
    const v = equipo(equipos, p.visitante, p.competicion);
    const info = { goles: dos(goles), ataque: dos([l[0], v[0]]), defensa: dos([l[1], v[1]]), vistos: [l[2], v[2]] };
    if (p.posicion === 15) {
      const [pl, pv] = goles.map(golesPleno);
      const g = ['0', '1', '2', 'M'];
      return [15, { valor: `${g[mayor(pl)]}-${g[mayor(pv)]}`, info: { ...info, golesLocal: enteros(pl), golesVisitante: enteros(pv) } }];
    }
    const prob = probabilidadesSigno(goles);
    const losilla = losillaDe(deLosilla[p.posicion]);
    return [p.posicion, {
      valor: ['1', 'X', '2'][mayor(prob)],
      info: {
        ...info,
        prob: enteros(prob),
        neutral: enteros(probabilidadesSigno(golesEsperados(equipos, p, 0))), // sin factor campo
        losilla: losilla && enteros(losilla),
      },
    }];
  }));
}

// Que goles esperados (en logaritmo) explican unas probabilidades: se busca en
// una rejilla, que se calcula una sola vez
let rejilla = null;
function golesDeProbabilidades(q) {
  if (!rejilla) {
    rejilla = [];
    for (let a = -1.8; a <= 1.5; a += 0.06) {
      for (let b = -1.8; b <= 1.5; b += 0.06) {
        if (a + b >= -1.6 && a + b <= 1.6) rejilla.push([a, b, signosPorGoles(Math.exp(a), Math.exp(b))]);
      }
    }
  }
  let mejor = null;
  let minimo = Infinity;
  for (const g of rejilla) {
    const d = (g[2][0] - q[0]) ** 2 + (g[2][1] - q[1]) ** 2 + (g[2][2] - q[2]) ** 2;
    if (d < minimo) [minimo, mejor] = [d, g];
  }
  return mejor;
}

// Ajusta la fuerza de los equipos con una jornada ya jugada: sus marcadores y
// las probabilidades que le daba Losilla
function aprender(equipos, partidos, probabilidades) {
  const deLosilla = Object.fromEntries((probabilidades || []).map((r) => [Number(r.numero), r]));
  const cambios = [];
  for (const p of partidos) {
    const m = String(p.marcador || '').match(/^(\d+)-(\d+)$/);
    const q = p.posicion === 15 ? null : losillaDe(deLosilla[p.posicion]);
    if (!m && !q) continue;
    const goles = golesEsperados(equipos, p);
    const errores = [];
    if (q) {
      const g = golesDeProbabilidades(q);
      errores.push([(n) => Math.min(H.kp * n, 0.5), g[0] - Math.log(goles[0]), g[1] - Math.log(goles[1])]);
    }
    if (m) errores.push([(n) => H.k * n, Math.min(Number(m[1]), 5) - goles[0], Math.min(Number(m[2]), 5) - goles[1]]);
    cambios.push([p, errores]);
  }
  for (const [p, errores] of cambios) {
    const l = [...equipo(equipos, p.local, p.competicion)];
    const v = [...equipo(equipos, p.visitante, p.competicion)];
    const [nl, nv] = [1 + H.nv / (1 + l[2]), 1 + H.nv / (1 + v[2])];
    for (const [paso, el, ev] of errores) {
      l[0] += paso(nl) * el;
      v[1] -= paso(nv) * el;
      v[0] += paso(nv) * ev;
      l[1] -= paso(nl) * ev;
    }
    l[2]++;
    v[2]++;
    equipos[claveEquipo(p.local, p.competicion)] = l;
    equipos[claveEquipo(p.visitante, p.competicion)] = v;
  }
}

async function cargarEstado() {
  const fila = await db.get('SELECT valor FROM meta WHERE clave = ?', [CLAVE_ESTADO]);
  if (fila && fila.valor) return JSON.parse(fila.valor);
  return JSON.parse(JSON.stringify({ hechas: modelo.hechas, equipos: modelo.equipos }));
}

// Aprende de las jornadas escrutadas que aun no habia visto (la mas antigua primero)
async function aprenderDe(jornadas, pedirProbabilidades) {
  const estado = await cargarEstado();
  const nuevas = jornadas
    .filter((r) => r.escrutada && !estado.hechas.includes(r.drawId))
    .sort((a, b) => String(a.drawDate).localeCompare(String(b.drawDate)));
  if (nuevas.length) {
    for (const r of nuevas) {
      aprender(estado.equipos, r.partidos, await pedirProbabilidades(r));
      estado.hechas.push(r.drawId);
    }
    estado.hechas = estado.hechas.slice(-100);
    await db.run(
      `INSERT INTO meta (clave, valor) VALUES (?, ?)
       ON CONFLICT(clave) DO UPDATE SET valor = excluded.valor`,
      [CLAVE_ESTADO, JSON.stringify(estado)]
    );
  }
  return estado;
}

async function pronosticar(jornadaId, r, probabilidades, estado) {
  const pronosticos = predecir(estado.equipos, r.partidos, probabilidades);
  const partidos = await db.all('SELECT id, orden, es_pleno, skynet, skynet_info FROM partidos WHERE jornada_id = ?', [jornadaId]);
  const cambios = [];
  for (const p of partidos) {
    const nuevo = pronosticos[p.es_pleno ? 15 : Number(p.orden)];
    if (!nuevo) continue;
    const info = JSON.stringify(nuevo.info);
    if (nuevo.valor === p.skynet && info === p.skynet_info) continue;
    cambios.push({ sql: 'UPDATE partidos SET skynet = ?, skynet_info = ? WHERE id = ?', args: [nuevo.valor, info, p.id] });
  }
  await db.lote(cambios);
  return cambios.length;
}

module.exports = { aprenderDe, pronosticar, predecir, aprender };
