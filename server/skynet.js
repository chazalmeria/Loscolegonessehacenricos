// Skynet: el pronosticador propio de la app.
//
// Combina dos cosas:
//   - La fuerza de ataque y de defensa de cada equipo, aprendida de los
//     marcadores (de ahi salen los goles esperados de cada partido).
//   - Las probabilidades y los votos que publica Eduardo Losilla.
// Los pesos se entrenaron con las quinielas de 2018/19 a 2026/27 y estan en
// skynet-modelo.json junto con la fuerza de cada equipo. Sigue aprendiendo solo:
// cuando se escruta una jornada, actualiza la fuerza de sus equipos (en meta).
//
// El pronostico se recalcula mientras se puede apostar y queda congelado al
// cierre (partidos.skynet). Nunca se rellena una jornada ya cerrada.

const db = require('./db');
const modelo = require('./skynet-modelo.json');

const CLAVE_ESTADO = 'skynet_estado';
const { parametros: H, pesos: PESOS } = modelo;
const PESO_LOSILLA_PLENO = 0.5;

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

function golesEsperados(equipos, p) {
  const l = equipo(equipos, p.local, p.competicion);
  const v = equipo(equipos, p.visitante, p.competicion);
  return [Math.exp(H.mu + H.casa + l[0] - v[1]), Math.exp(H.mu - H.casa + v[0] - l[1])];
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

function probabilidadesSigno(equipos, p, real) {
  const [ml, mv] = golesEsperados(equipos, p);
  const gl = poisson(ml);
  const gv = poisson(mv);
  let propio = [0, 0, 0];
  for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) propio[i > j ? 0 : i === j ? 1 : 2] += gl[i] * gv[j];
  propio = normalizar(propio);

  const r = porcentajes(real && [real.porc_1_dec, real.porc_X_dec, real.porc_2_dec]);
  const votos = porcentajes(p.votos);
  const completo = r && votos;
  const x = [1];
  for (const q of completo ? [propio, r, votos] : [propio]) x.push(Math.log(q[0] / q[1]), Math.log(q[2] / q[1]));
  const w = completo ? PESOS.completo : PESOS.propio;
  const punt = (pesos) => suma(pesos.map((v, i) => v * x[i]));
  return normalizar([Math.exp(punt(w[0])), 1, Math.exp(punt(w[1]))]);
}

function pronosticoPleno(equipos, p, real) {
  const lado = (media, letra) => {
    const q = poisson(media);
    const propio = [q[0], q[1], q[2], Math.max(1 - q[0] - q[1] - q[2], 0.001)];
    const losilla = porcentajes(real && ['0', '1', '2', 'M'].map((g) => real[`porc_15${letra}_${g}`]));
    const mezcla = losilla
      ? propio.map((v, i) => v ** (1 - PESO_LOSILLA_PLENO) * losilla[i] ** PESO_LOSILLA_PLENO)
      : propio;
    return ['0', '1', '2', 'M'][mayor(mezcla)];
  };
  const [ml, mv] = golesEsperados(equipos, p);
  return `${lado(ml, 'L')}-${lado(mv, 'V')}`;
}

// { posicion: '1' | 'X' | '2' | '2-M' }
function predecir(equipos, partidos, probabilidades) {
  const real = Object.fromEntries((probabilidades || []).map((r) => [Number(r.numero), r]));
  return Object.fromEntries(
    partidos.map((p) => [
      p.posicion,
      p.posicion === 15
        ? pronosticoPleno(equipos, p, real[15])
        : ['1', 'X', '2'][mayor(probabilidadesSigno(equipos, p, real[p.posicion]))],
    ])
  );
}

// Ajusta la fuerza de los equipos con los marcadores de una jornada
function aprender(equipos, partidos) {
  const cambios = [];
  for (const p of partidos) {
    const m = String(p.marcador || '').match(/^(\d+)-(\d+)$/);
    if (!m) continue;
    const [ml, mv] = golesEsperados(equipos, p);
    cambios.push([p, Math.min(Number(m[1]), 5) - ml, Math.min(Number(m[2]), 5) - mv]);
  }
  for (const [p, el, ev] of cambios) {
    const l = [...equipo(equipos, p.local, p.competicion)];
    const v = [...equipo(equipos, p.visitante, p.competicion)];
    const kl = H.k * (1 + H.nv / (1 + l[2]));
    const kv = H.k * (1 + H.nv / (1 + v[2]));
    l[0] += kl * el;
    v[1] -= kv * el;
    v[0] += kv * ev;
    l[1] -= kl * ev;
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
async function aprenderDe(jornadas) {
  const estado = await cargarEstado();
  const nuevas = jornadas
    .filter((r) => r.escrutada && !estado.hechas.includes(r.drawId))
    .sort((a, b) => String(a.drawDate).localeCompare(String(b.drawDate)));
  if (nuevas.length) {
    for (const r of nuevas) {
      aprender(estado.equipos, r.partidos);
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
  const partidos = await db.all('SELECT id, orden, es_pleno, skynet FROM partidos WHERE jornada_id = ?', [jornadaId]);
  const cambios = [];
  for (const p of partidos) {
    const valor = pronosticos[p.es_pleno ? 15 : Number(p.orden)];
    if (!valor || valor === p.skynet) continue;
    cambios.push({ sql: 'UPDATE partidos SET skynet = ? WHERE id = ?', args: [valor, p.id] });
  }
  await db.lote(cambios);
  return cambios.length;
}

module.exports = { aprenderDe, pronosticar, predecir, aprender };
