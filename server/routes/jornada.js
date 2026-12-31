const express = require('express');
const db = require('../db');
const sync = require('../sync');
const premios = require('../premios');
const { requireAuth, USERS } = require('../auth');

const router = express.Router();

// Ya no se puede apostar: los pronosticos quedan como esten
const estaCerrada = (jornada) => !!jornada.cierre && Date.now() >= Number(jornada.cierre);

// Jornadas abiertas (activa = 1): las creadas a mano primero (mas nueva
// arriba) y despues las de la API por fecha, de la mas antigua a la mas nueva,
// para que la que se esta jugando (en juego) quede encima de la siguiente
// aunque se haya creado despues (p. ej. importada a mano).
async function getJornadasAbiertas() {
  return db.all(
    `SELECT * FROM jornadas WHERE activa = 1
     ORDER BY manual DESC, CASE WHEN manual = 1 THEN -id ELSE 0 END, draw_date, id`
  );
}

async function getPartidos(jornadaId) {
  return db.all(
    'SELECT * FROM partidos WHERE jornada_id = ? ORDER BY es_pleno ASC, orden ASC',
    [jornadaId]
  );
}

async function getPrediccionesDeTodos(jornadaId) {
  const filas = await db.all(
    `SELECT pr.partido_id as partido_id, pr.username, pr.pronostico
     FROM predicciones pr
     JOIN partidos p ON p.id = pr.partido_id
     WHERE p.jornada_id = ?`,
    [jornadaId]
  );
  const mapa = {};
  for (const fila of filas) {
    if (!mapa[fila.partido_id]) mapa[fila.partido_id] = {};
    mapa[fila.partido_id][fila.username] = fila.pronostico;
  }
  return mapa;
}

function estadoDeTodos(partidos, prediccionesDeTodos) {
  const total = partidos.length;
  return USERS.map((username) => {
    const rellenados = partidos.filter((p) => {
      const valor = prediccionesDeTodos[p.id] && prediccionesDeTodos[p.id][username];
      return valor && valor !== '';
    }).length;
    return { username, completado: total > 0 && rellenados >= total, rellenados, total };
  });
}

// Todas las jornadas abiertas, cada una con sus partidos, mis pronosticos y
// el estado de todos los usuarios
router.get('/current', requireAuth, async (req, res, next) => {
  try {
    await sync.sincronizarSiToca();

    const jornadas = [];
    for (const jornada of await getJornadasAbiertas()) {
      const partidos = await getPartidos(jornada.id);
      const prediccionesDeTodos = await getPrediccionesDeTodos(jornada.id);
      jornadas.push({
        jornada: { ...jornada, manual: !!jornada.manual, en_juego: !!jornada.en_juego, cerrada: estaCerrada(jornada) },
        partidos: partidos.map((p) => {
          const predicciones = prediccionesDeTodos[p.id] || {};
          // El pronostico de Skynet no se manda: se pide aparte al descubrirlo
          const { skynet, skynet_info: info, ...datos } = p;
          return { ...datos, mi_pronostico: predicciones[req.username] || '', predicciones };
        }),
        hay_skynet: partidos.some((p) => p.skynet),
        estado: estadoDeTodos(partidos, prediccionesDeTodos),
        premios: await premios.getPremios(jornada.id),
        premios_usuario: await premios.getPremiosUsuario(jornada.id),
      });
    }

    res.json({ usuarios: USERS, jornadas });
  } catch (err) {
    next(err);
  }
});

// Jornadas que se pueden ver en la pestaña Skynet, la mas reciente primero
// (solo cuales son: los pronosticos se piden al descubrirlos)
router.get('/skynet', requireAuth, async (req, res, next) => {
  try {
    await sync.sincronizarSiToca();
    const jornadas = await db.all(
      `SELECT id, numero, temporada, draw_date FROM jornadas
       WHERE id IN (SELECT jornada_id FROM partidos WHERE skynet_info IS NOT NULL)
       ORDER BY draw_date DESC, id DESC LIMIT 10`
    );
    res.json({ jornadas });
  } catch (err) {
    next(err);
  }
});

// Pronosticos de Skynet de una jornada ({ partido_id: pronostico }) y, para su
// pestaña, los partidos con las causas
router.get('/:id/skynet', requireAuth, async (req, res, next) => {
  try {
    const partidos = await getPartidos(Number(req.params.id));
    res.json({ skynet: Object.fromEntries(partidos.filter((p) => p.skynet).map((p) => [p.id, p.skynet])),
      partidos: partidos.filter((p) => p.skynet_info).map((p) => ({
        id: p.id, orden: p.orden, es_pleno: !!p.es_pleno, equipo_local: p.equipo_local, equipo_visitante: p.equipo_visitante,
        dia: p.dia, hora: p.hora, resultado: p.resultado || null, skynet: p.skynet, info: JSON.parse(p.skynet_info),
      })),
    });
  } catch (err) {
    next(err);
  }
});

// Crear una jornada a mano (por si la API no funciona). Convive con la de la
// API, que no se toca.
router.post('/', requireAuth, async (req, res, next) => {
  try {
    const { titulo, partidos, pleno } = req.body || {};

    if (!titulo || !String(titulo).trim() || !Array.isArray(partidos) || partidos.length === 0) {
      return res.status(400).json({ error: 'Faltan datos: el título y al menos un partido son obligatorios' });
    }
    for (const p of partidos) {
      if (!p || !p.local || !p.visitante) {
        return res.status(400).json({ error: 'Cada partido necesita equipo local y visitante' });
      }
    }

    const jornadaId = await db.tx(async (t) => {
      const info = await t.run('INSERT INTO jornadas (numero, activa, manual) VALUES (?, 1, 1)', [
        String(titulo).trim(),
      ]);
      const id = info.lastInsertRowid;

      for (let idx = 0; idx < partidos.length; idx++) {
        const p = partidos[idx];
        await t.run(
          'INSERT INTO partidos (jornada_id, orden, equipo_local, equipo_visitante, es_pleno) VALUES (?, ?, ?, ?, 0)',
          [id, idx + 1, p.local.trim(), p.visitante.trim()]
        );
      }

      if (pleno && pleno.local && pleno.visitante) {
        await t.run(
          'INSERT INTO partidos (jornada_id, orden, equipo_local, equipo_visitante, es_pleno) VALUES (?, 99, ?, ?, 1)',
          [id, pleno.local.trim(), pleno.visitante.trim()]
        );
      }

      return id;
    });

    res.json({ ok: true, jornadaId });
  } catch (err) {
    next(err);
  }
});

// Pasar al Historial una jornada creada a mano, o una de la API en juego que
// se haya quedado atascada (p. ej. si el escrutinio no llega)
router.post('/:id/archivar', requireAuth, async (req, res, next) => {
  try {
    const info = await db.run(
      'UPDATE jornadas SET activa = 0, en_juego = 0 WHERE id = ? AND activa = 1 AND (manual = 1 OR en_juego = 1)',
      [Number(req.params.id)]
    );
    if (!info.changes) return res.status(404).json({ error: 'No hay ninguna jornada que se pueda archivar con ese id' });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// Poner (o corregir) a mano el resultado real de los partidos de una jornada
// (abierta o ya en el Historial), por si la API va con retraso. Body: { resultados: { partidoId: valor } }
// con valor "1"/"X"/"2" (o "2-1" en el Pleno al 15). Un valor vacio borra el
// resultado y deja que lo vuelva a rellenar la API. Opcional: pleno_definitivo
// ("2-1", "M-0"... o "" para borrarlo), el Pleno al 15 comun del grupo.
router.post('/:id/resultados', requireAuth, async (req, res, next) => {
  try {
    const { resultados, pleno_definitivo: plenoDefinitivo } = req.body || {};
    if (!resultados || typeof resultados !== 'object') {
      return res.status(400).json({ error: 'Formato invalido' });
    }

    const jornada = await db.get('SELECT id FROM jornadas WHERE id = ?', [Number(req.params.id)]);
    if (!jornada) return res.status(404).json({ error: 'Esa jornada no existe' });

    const partidos = new Map((await getPartidos(jornada.id)).map((p) => [p.id, p]));
    const cambios = [];
    for (const [partidoId, bruto] of Object.entries(resultados)) {
      const p = partidos.get(Number(partidoId));
      if (!p) continue;
      const valor = String(bruto || '').trim().toUpperCase();
      const valido = valor === '' || (p.es_pleno ? /^(\d{1,2}|M)-(\d{1,2}|M)$/.test(valor) : ['1', 'X', '2'].includes(valor));
      if (!valido) {
        return res.status(400).json({ error: `Resultado no válido en ${p.equipo_local} - ${p.equipo_visitante}` });
      }
      // Solo lo que cambia: reenviar un resultado que ya vino de la API no lo convierte en "a mano"
      if (valor === (p.resultado || '')) continue;
      cambios.push([valor || null, valor ? 1 : 0, p.id]);
    }

    let definitivo;
    if (plenoDefinitivo !== undefined) {
      definitivo = String(plenoDefinitivo || '').trim().toUpperCase();
      if (definitivo !== '' && !/^(\d{1,2}|M)-(\d{1,2}|M)$/.test(definitivo)) {
        return res.status(400).json({ error: 'Pleno al 15 definitivo no válido' });
      }
    }

    await db.tx(async (t) => {
      for (const args of cambios) {
        await t.run('UPDATE partidos SET resultado = ?, resultado_manual = ? WHERE id = ?', args);
      }
      if (definitivo !== undefined) {
        await t.run('UPDATE jornadas SET pleno_definitivo = ? WHERE id = ?', [definitivo || null, jornada.id]);
      }
    });

    res.json({ ok: true, cambiados: cambios.length });
  } catch (err) {
    next(err);
  }
});

// Poner (o corregir) a mano los premios de una jornada (abierta o en el
// Historial). Body: { premios: { "15": { premio_centimos, acertantes }, "14": ... } }.
// Si premio_centimos y acertantes vienen vacios (null), se borra esa categoria
// y la API la puede volver a rellenar.
router.post('/:id/premios', requireAuth, async (req, res, next) => {
  try {
    const { premios: entrada } = req.body || {};
    if (!entrada || typeof entrada !== 'object') return res.status(400).json({ error: 'Formato invalido' });

    const jornada = await db.get('SELECT id FROM jornadas WHERE id = ?', [Number(req.params.id)]);
    if (!jornada) return res.status(404).json({ error: 'Esa jornada no existe' });

    const actuales = Object.fromEntries((await premios.getPremios(jornada.id)).map((p) => [p.aciertos, p]));
    const entero = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
    const ops = [];
    for (const [clave, valor] of Object.entries(entrada)) {
      const aciertos = Number(clave);
      if (!premios.CATEGORIAS.includes(aciertos)) return res.status(400).json({ error: `Categoría no válida: ${clave}` });
      const premio = entero(valor && valor.premio_centimos);
      const acertantes = entero(valor && valor.acertantes);
      if ((premio !== null && (!Number.isSafeInteger(premio) || premio < 0))
        || (acertantes !== null && (!Number.isSafeInteger(acertantes) || acertantes < 0))) {
        return res.status(400).json({ error: `Premio no válido en la categoría de ${aciertos === 15 ? 'Pleno al 15' : `${aciertos} aciertos`}` });
      }
      const actual = actuales[aciertos];
      // Solo lo que cambia: reenviar lo que ya vino de la API no lo convierte en "a mano"
      if (actual && actual.premio_centimos === premio && actual.acertantes === acertantes) continue;
      if (!actual && premio === null && acertantes === null) continue;
      ops.push(premio === null && acertantes === null
        ? ['DELETE FROM premios WHERE jornada_id = ? AND aciertos = ?', [jornada.id, aciertos]]
        : [`INSERT INTO premios (jornada_id, aciertos, acertantes, premio_centimos, manual) VALUES (?, ?, ?, ?, 1)
           ON CONFLICT(jornada_id, aciertos) DO UPDATE SET
             acertantes = excluded.acertantes, premio_centimos = excluded.premio_centimos, manual = 1`,
          [jornada.id, aciertos, acertantes, premio]]);
    }

    await db.tx(async (t) => {
      for (const [sql, args] of ops) await t.run(sql, args);
    });
    res.json({ ok: true, cambiados: ops.length, premios: await premios.getPremios(jornada.id) });
  } catch (err) {
    next(err);
  }
});

// Fijar a mano el premio de uno o varios usuarios en una jornada (manda sobre
// el calculado por categorias). Body: { premios: { Burgos: 0, Pepe: 1250 } } en
// centimos; null quita el premio fijado y vuelve al calculado.
router.post('/:id/premios-usuarios', requireAuth, async (req, res, next) => {
  try {
    const { premios: entrada } = req.body || {};
    if (!entrada || typeof entrada !== 'object') return res.status(400).json({ error: 'Formato invalido' });

    const jornada = await db.get('SELECT id FROM jornadas WHERE id = ?', [Number(req.params.id)]);
    if (!jornada) return res.status(404).json({ error: 'Esa jornada no existe' });

    const ops = [];
    for (const [username, valor] of Object.entries(entrada)) {
      if (!USERS.includes(username)) return res.status(400).json({ error: `Usuario desconocido: ${username}` });
      if (valor === null) {
        ops.push(['DELETE FROM premios_usuario WHERE jornada_id = ? AND username = ?', [jornada.id, username]]);
        continue;
      }
      const centimos = Number(valor);
      if (!Number.isSafeInteger(centimos) || centimos < 0) {
        return res.status(400).json({ error: `Premio no válido para ${username}` });
      }
      ops.push([
        `INSERT INTO premios_usuario (jornada_id, username, premio_centimos) VALUES (?, ?, ?)
         ON CONFLICT(jornada_id, username) DO UPDATE SET premio_centimos = excluded.premio_centimos`,
        [jornada.id, username, centimos],
      ]);
    }

    await db.tx(async (t) => {
      for (const [sql, args] of ops) await t.run(sql, args);
    });
    res.json({ ok: true, premios_usuario: await premios.getPremiosUsuario(jornada.id) });
  } catch (err) {
    next(err);
  }
});

// Guardar mis pronosticos de una jornada abierta
router.post('/predicciones', requireAuth, async (req, res, next) => {
  try {
    const { jornada_id: jornadaId, predicciones } = req.body || {};
    if (!predicciones || typeof predicciones !== 'object') {
      return res.status(400).json({ error: 'Formato invalido' });
    }

    // Una jornada en juego ya no admite pronosticos (salio la siguiente)
    const jornada = await db.get('SELECT id, cierre FROM jornadas WHERE id = ? AND activa = 1 AND en_juego = 0', [
      Number(jornadaId),
    ]);
    if (!jornada) return res.status(400).json({ error: 'Esa jornada ya no está abierta' });
    if (estaCerrada(jornada)) {
      return res.status(400).json({ error: 'Los pronósticos de esta jornada ya están cerrados. No se han guardado los cambios.' });
    }

    const partidos = await getPartidos(jornada.id);
    const partidoIds = new Set(partidos.map((p) => p.id));

    await db.tx(async (t) => {
      for (const [partidoId, valor] of Object.entries(predicciones)) {
        const id = Number(partidoId);
        if (!partidoIds.has(id)) continue;
        await t.run(
          `INSERT INTO predicciones (partido_id, username, pronostico, updated_at)
           VALUES (?, ?, ?, datetime('now'))
           ON CONFLICT(partido_id, username)
           DO UPDATE SET pronostico = excluded.pronostico, updated_at = datetime('now')`,
          [id, req.username, String(valor || '').trim()]
        );
      }
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = { router };
