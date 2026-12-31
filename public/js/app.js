(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const screens = {
    portada: $('#screen-portada'),
    login: $('#screen-login'),
    home: $('#screen-home'),
  };

  let currentUser = null;
  let chatPollHandle = null;
  let ultimoMensajeId = 0;

  function showScreen(name) {
    Object.values(screens).forEach((s) => (s.hidden = true));
    screens[name].hidden = false;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Error de red');
    return data;
  }

  // ---------- ARRANQUE ----------
  async function init() {
    try {
      const { users } = await api('/api/auth/users');
      const select = $('#login-username');
      users.forEach((u) => {
        const opt = document.createElement('option');
        opt.value = u;
        opt.textContent = u;
        select.appendChild(opt);
      });
    } catch (e) { /* ignore */ }

    try {
      const me = await api('/api/auth/me');
      currentUser = me.username;
      entrarEnApp();
    } catch (e) {
      showScreen('portada');
    }
  }

  // ---------- NAVEGACION PORTADA/LOGIN ----------
  $('#btn-ir-login').addEventListener('click', () => showScreen('login'));
  $('#btn-volver-portada').addEventListener('click', () => showScreen('portada'));

  $('#form-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('#login-username').value;
    const password = $('#login-password').value;
    const errorEl = $('#login-error');
    errorEl.hidden = true;
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      currentUser = data.username;
      entrarEnApp();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });

  $('#btn-logout').addEventListener('click', async () => {
    await api('/api/auth/logout', { method: 'POST' });
    currentUser = null;
    skynetDescubierto.clear();
    detenerSondeoChat();
    $('#login-password').value = '';
    showScreen('portada');
  });

  // ---------- ENTRAR EN LA APP ----------
  function entrarEnApp() {
    $('#usuario-actual').textContent = currentUser;
    showScreen('home');
    reiniciarChat();
    // Primero las fotos, para que el chat y las encuestas ya salgan con ellas
    cargarAvatares().finally(() => {
      $('#avatar-actual').innerHTML = htmlAvatar(currentUser, 'avatar avatar-mini');
      cargarChat();
      cargarEncuestas();
    });
    iniciarSondeoChat();
    cargarJornada();
    cargarHistorial();
    cargarEconomia();
  }

  // ---------- MENU LATERAL ----------
  $$('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      $$('.nav-item').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      $$('.tab-panel').forEach((p) => p.classList.remove('active'));
      $(`#tab-${btn.dataset.tab}`).classList.add('active');
      // Economia se recarga al abrirla (otro puede haber cambiado los saldos), salvo si se esta editando
      if (btn.dataset.tab === 'economia' && !editandoEconomia) cargarEconomia();
      if (btn.dataset.tab === 'rankings') cargarRankings();
      if (btn.dataset.tab === 'estadisticas') cargarEstadisticas();
      if (btn.dataset.tab === 'skynet') cargarSkynet();
    });
  });

  // ---------- CHAT (sondeo periodico, sin websockets: compatible con Vercel) ----------
  // Cada usuario tiene su color de avatar (fijo, sacado de su nombre)
  const COLORES_AVATAR = ['#2fbf71', '#3b82f6', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#ec4899', '#64748b'];
  function colorDe(nombre) {
    let h = 0;
    for (const c of String(nombre)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return COLORES_AVATAR[h % COLORES_AVATAR.length];
  }
  // Foto de perfil si la tiene (Ajustes); si no, la inicial sobre su color
  let versionesAvatar = {}; // usuario -> version de su foto (o null)
  function urlAvatar(nombre) {
    const v = versionesAvatar[nombre];
    return v ? `/api/usuarios/${encodeURIComponent(nombre)}/avatar?v=${v}` : null;
  }
  function htmlAvatar(nombre, clase = 'avatar') {
    const url = urlAvatar(nombre);
    const comun = `class="${clase}" data-avatar-de="${escapeHtml(nombre)}" data-avatar-clase="${clase}" title="${escapeHtml(nombre)}"`;
    if (url) return `<img ${comun} src="${url}" alt="${escapeHtml(nombre)}" />`;
    return `<span ${comun} style="background:${colorDe(nombre)}">${escapeHtml(String(nombre).charAt(0).toUpperCase())}</span>`;
  }

  // Trae las versiones de las fotos y repinta los avatares de quien la haya cambiado
  async function cargarAvatares() {
    try {
      const { avatares } = await api('/api/usuarios/avatares');
      const cambiados = Object.keys(avatares).filter((u) => avatares[u] !== (versionesAvatar[u] ?? null));
      versionesAvatar = avatares;
      for (const u of cambiados) refrescarAvatares(u);
    } catch (e) { /* ignore */ }
  }
  function refrescarAvatares(usuario) {
    $$('[data-avatar-de]').forEach((el) => {
      if (el.dataset.avatarDe === usuario) el.outerHTML = htmlAvatar(usuario, el.dataset.avatarClase);
    });
    if (usuario === currentUser) $('#avatar-actual').innerHTML = htmlAvatar(currentUser, 'avatar avatar-mini');
  }

  // Estado para agrupar mensajes seguidos del mismo autor y separar por dias
  let chatUltimoAutor = null;
  let chatUltimoDia = null;
  let chatUltimaFecha = 0;

  function fechaMensaje(msg) {
    return new Date(msg.created_at.replace(' ', 'T') + 'Z');
  }

  function etiquetaDia(fecha) {
    const hoy = new Date();
    const ayer = new Date();
    ayer.setDate(hoy.getDate() - 1);
    if (fecha.toDateString() === hoy.toDateString()) return 'Hoy';
    if (fecha.toDateString() === ayer.toDateString()) return 'Ayer';
    return fecha.toLocaleDateString('es-ES', { weekday: 'long', day: 'numeric', month: 'long' });
  }

  function reiniciarChat() {
    ultimoMensajeId = 0;
    chatUltimoAutor = null;
    chatUltimoDia = null;
    chatUltimaFecha = 0;
    $('#chat-messages').innerHTML = '';
  }

  function pintarMensaje(msg) {
    const cont = $('#chat-messages');
    const pegadoAbajo = cont.scrollHeight - cont.scrollTop - cont.clientHeight < 80;
    const fecha = fechaMensaje(msg);
    const dia = fecha.toDateString();
    if (dia !== chatUltimoDia) {
      const sep = document.createElement('div');
      sep.className = 'chat-dia';
      sep.innerHTML = `<span>${escapeHtml(etiquetaDia(fecha))}</span>`;
      cont.appendChild(sep);
      chatUltimoDia = dia;
      chatUltimoAutor = null;
    }

    // Mismo autor en menos de 5 minutos: va pegado al anterior, sin nombre ni avatar
    const seguido = msg.username === chatUltimoAutor && fecha - chatUltimaFecha < 5 * 60 * 1000;
    const mio = msg.username === currentUser;
    const esEncuesta = msg.text.startsWith('📊 Nueva encuesta:');
    const hora = fecha.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });

    const fila = document.createElement('div');
    fila.className = `chat-fila${mio ? ' mio' : ''}${seguido ? ' seguido' : ''}`;
    fila.innerHTML = `
      ${mio ? '' : seguido ? '<span class="avatar avatar-hueco"></span>' : htmlAvatar(msg.username)}
      <div class="chat-msg${esEncuesta ? ' chat-msg-encuesta' : ''}">
        ${seguido || mio ? '' : `<span class="autor" style="color:${colorDe(msg.username)}">${escapeHtml(msg.username)}</span>`}
        <span class="texto">${escapeHtml(msg.text)}</span>
        <span class="hora">${hora}</span>
      </div>
    `;
    cont.appendChild(fila);
    chatUltimoAutor = msg.username;
    chatUltimaFecha = fecha.getTime();
    if (pegadoAbajo || mio) cont.scrollTop = cont.scrollHeight;
    if (msg.id > ultimoMensajeId) ultimoMensajeId = msg.id;
  }

  async function cargarChat() {
    try {
      const { messages } = await api(`/api/chat/messages?since=${ultimoMensajeId}`);
      const cont = $('#chat-messages');
      const primeraCarga = ultimoMensajeId === 0;
      messages.forEach(pintarMensaje);
      if (primeraCarga) cont.scrollTop = cont.scrollHeight;
      if (primeraCarga && !messages.length) {
        cont.innerHTML = '<div class="chat-vacio">Nadie ha dicho nada todavía. ¡Rompe el hielo! ⚽</div>';
      } else if (messages.length) {
        const vacio = cont.querySelector('.chat-vacio');
        if (vacio) vacio.remove();
      }
    } catch (e) { /* ignore */ }
  }

  let ticksChat = 0;
  function iniciarSondeoChat() {
    detenerSondeoChat();
    ticksChat = 0;
    chatPollHandle = setInterval(() => {
      cargarChat();
      // Las encuestas se refrescan cada 3 vueltas (12 s), salvo si estas creando una
      if (++ticksChat % 3 === 0 && $('#form-encuesta').hidden) cargarEncuestas();
      // Y las fotos de perfil de los demas, cada minuto
      if (ticksChat % 15 === 0) cargarAvatares();
    }, 4000);
  }

  // Emojis rapidos: se insertan donde este el cursor
  $('.chat-emojis').addEventListener('click', (e) => {
    const boton = e.target.closest('[data-emoji]');
    if (!boton) return;
    const input = $('#chat-input');
    const ini = input.selectionStart ?? input.value.length;
    const fin = input.selectionEnd ?? input.value.length;
    input.value = input.value.slice(0, ini) + boton.dataset.emoji + input.value.slice(fin);
    input.focus();
    const pos = ini + boton.dataset.emoji.length;
    input.setSelectionRange(pos, pos);
  });

  // ---------- AJUSTES: foto de perfil ----------
  const TAM_FOTO = 256; // px del lado del cuadrado que se guarda
  let fotoPendiente = null; // data URL lista para subir

  function pintarPreviewAjustes(url) {
    $('#ajustes-preview').innerHTML = url
      ? `<img src="${url}" alt="Tu foto" />`
      : `<span class="ajustes-preview-inicial" style="background:${colorDe(currentUser)}">${escapeHtml(currentUser.charAt(0).toUpperCase())}</span>`;
    $('#btn-quitar-foto').hidden = !versionesAvatar[currentUser] || !!fotoPendiente;
  }

  function errorAjustes(msg) {
    const el = $('#ajustes-error');
    el.textContent = msg || '';
    el.hidden = !msg;
  }

  $('#btn-ajustes').addEventListener('click', () => {
    fotoPendiente = null;
    $('#ajustes-archivo').value = '';
    $('#btn-guardar-foto').disabled = true;
    errorAjustes('');
    pintarPreviewAjustes(urlAvatar(currentUser));
    $('#dialog-ajustes').showModal();
  });

  // Recorta al cuadrado central, reduce a TAM_FOTO y lo pasa a JPEG
  function cargarImagen(archivo) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(archivo);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('No se ha podido leer esa imagen. Prueba con una JPG o PNG.'));
      };
      img.src = url;
    });
  }

  function recortarFoto(img) {
    const lado = Math.min(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = TAM_FOTO;
    canvas.height = TAM_FOTO;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; // fondo para PNG con transparencia
    ctx.fillRect(0, 0, TAM_FOTO, TAM_FOTO);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, (img.naturalWidth - lado) / 2, (img.naturalHeight - lado) / 2, lado, lado, 0, 0, TAM_FOTO, TAM_FOTO);
    // Baja la calidad si hiciera falta para no pasar de ~150 kB
    let calidad = 0.85;
    let dataUrl = canvas.toDataURL('image/jpeg', calidad);
    while (dataUrl.length > 200000 && calidad > 0.4) {
      calidad -= 0.1;
      dataUrl = canvas.toDataURL('image/jpeg', calidad);
    }
    return dataUrl;
  }

  $('#ajustes-archivo').addEventListener('change', async (e) => {
    const archivo = e.target.files && e.target.files[0];
    if (!archivo) return;
    errorAjustes('');
    try {
      fotoPendiente = recortarFoto(await cargarImagen(archivo));
      pintarPreviewAjustes(fotoPendiente);
      $('#btn-guardar-foto').disabled = false;
    } catch (err) {
      fotoPendiente = null;
      $('#btn-guardar-foto').disabled = true;
      errorAjustes(err.message);
    }
  });

  $('#btn-guardar-foto').addEventListener('click', async () => {
    if (!fotoPendiente) return;
    const boton = $('#btn-guardar-foto');
    boton.disabled = true;
    boton.textContent = 'Guardando…';
    try {
      const { avatar_v: version } = await api('/api/usuarios/me/avatar', {
        method: 'POST',
        body: JSON.stringify({ imagen: fotoPendiente }),
      });
      versionesAvatar[currentUser] = version;
      refrescarAvatares(currentUser);
      fotoPendiente = null;
      $('#dialog-ajustes').close();
    } catch (err) {
      errorAjustes(err.message);
      boton.disabled = false;
    } finally {
      boton.textContent = 'Guardar foto';
    }
  });

  $('#btn-quitar-foto').addEventListener('click', async () => {
    if (!confirm('¿Quitar tu foto de perfil?')) return;
    try {
      await api('/api/usuarios/me/avatar', { method: 'DELETE' });
      versionesAvatar[currentUser] = null;
      refrescarAvatares(currentUser);
      pintarPreviewAjustes(null);
    } catch (err) {
      errorAjustes(err.message);
    }
  });

  // ---------- ENCUESTAS (lateral derecho de Inicio) ----------
  const MAX_OPCIONES_ENCUESTA = 6;
  let encuestas = [];

  async function cargarEncuestas() {
    try {
      ({ encuestas } = await api('/api/encuestas'));
      pintarEncuestas();
    } catch (e) { /* ignore */ }
  }

  function pintarEncuestas() {
    const lista = $('#encuestas-lista');
    if (!encuestas.length) {
      lista.innerHTML = '<p class="encuestas-vacio">Aún no hay encuestas. Crea la primera con "+ Nueva".</p>';
      return;
    }
    lista.innerHTML = encuestas.map(htmlEncuesta).join('');
  }

  function htmlEncuesta(e) {
    const total = e.total_votos;
    const max = Math.max(0, ...e.opciones.map((o) => o.votantes.length));
    const opciones = e.opciones.map((o) => {
      const n = o.votantes.length;
      const pct = total ? Math.round((n / total) * 100) : 0;
      const clases = ['encuesta-opcion'];
      if (e.mi_voto === o.id) clases.push('votada');
      if (e.cerrada && n > 0 && n === max) clases.push('ganadora');
      return `
        <button type="button" class="${clases.join(' ')}" data-accion="votar" data-opcion="${o.id}" ${e.cerrada ? 'disabled' : ''}>
          <span class="encuesta-barra" style="width:${pct}%"></span>
          <span class="encuesta-opcion-texto">${e.mi_voto === o.id ? '✓ ' : ''}${escapeHtml(o.texto)}</span>
          <span class="encuesta-opcion-pct">${pct}%</span>
          ${n ? `<span class="encuesta-votantes">${o.votantes.map((v) => htmlAvatar(v, 'avatar avatar-mini')).join('')}</span>` : ''}
        </button>
      `;
    }).join('');

    const acciones = e.autor === currentUser
      ? `<div class="encuesta-acciones">
           <button type="button" class="btn-link" data-accion="cerrar">${e.cerrada ? 'Reabrir' : 'Cerrar'}</button>
           <button type="button" class="btn-link peligro" data-accion="borrar">Borrar</button>
         </div>`
      : '';

    return `
      <article class="encuesta${e.cerrada ? ' cerrada' : ''}" data-encuesta-id="${e.id}">
        <p class="encuesta-pregunta">${escapeHtml(e.pregunta)}</p>
        <p class="encuesta-meta">${htmlAvatar(e.autor, 'avatar avatar-mini')} ${escapeHtml(e.autor)} · ${total} voto${total === 1 ? '' : 's'}${e.cerrada ? ' · <strong>Cerrada</strong>' : ''}</p>
        <div class="encuesta-opciones">${opciones}</div>
        ${acciones}
      </article>
    `;
  }

  $('#encuestas-lista').addEventListener('click', async (ev) => {
    const boton = ev.target.closest('[data-accion]');
    if (!boton) return;
    const id = Number(boton.closest('[data-encuesta-id]').dataset.encuestaId);
    const accion = boton.dataset.accion;
    try {
      if (accion === 'votar') {
        ({ encuestas } = await api(`/api/encuestas/${id}/votar`, {
          method: 'POST',
          body: JSON.stringify({ opcion_id: Number(boton.dataset.opcion) }),
        }));
      } else if (accion === 'cerrar') {
        ({ encuestas } = await api(`/api/encuestas/${id}/cerrar`, { method: 'POST' }));
      } else if (accion === 'borrar') {
        if (!confirm('¿Borrar esta encuesta y todos sus votos?')) return;
        ({ encuestas } = await api(`/api/encuestas/${id}`, { method: 'DELETE' }));
      }
      pintarEncuestas();
    } catch (err) {
      alert(err.message);
    }
  });

  function htmlInputOpcion(n) {
    return `<input type="text" class="encuesta-opcion-input" maxlength="100" placeholder="Opción ${n}" />`;
  }

  function abrirFormEncuesta(abrir) {
    const form = $('#form-encuesta');
    form.hidden = !abrir;
    $('#btn-nueva-encuesta').hidden = abrir;
    $('#encuesta-error').hidden = true;
    if (abrir) {
      $('#encuesta-pregunta').value = '';
      $('#encuesta-opciones').innerHTML = htmlInputOpcion(1) + htmlInputOpcion(2);
      $('#btn-mas-opcion').hidden = false;
      $('#encuesta-pregunta').focus();
    }
  }

  $('#btn-nueva-encuesta').addEventListener('click', () => abrirFormEncuesta(true));
  $('#btn-cancelar-encuesta').addEventListener('click', () => abrirFormEncuesta(false));
  $('#btn-mas-opcion').addEventListener('click', () => {
    const cont = $('#encuesta-opciones');
    const n = cont.querySelectorAll('input').length;
    if (n >= MAX_OPCIONES_ENCUESTA) return;
    cont.insertAdjacentHTML('beforeend', htmlInputOpcion(n + 1));
    cont.lastElementChild.focus();
    if (n + 1 >= MAX_OPCIONES_ENCUESTA) $('#btn-mas-opcion').hidden = true;
  });

  $('#form-encuesta').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const errorEl = $('#encuesta-error');
    errorEl.hidden = true;
    const pregunta = $('#encuesta-pregunta').value.trim();
    const opciones = $$('#encuesta-opciones input').map((i) => i.value.trim()).filter(Boolean);
    try {
      ({ encuestas } = await api('/api/encuestas', { method: 'POST', body: JSON.stringify({ pregunta, opciones }) }));
      abrirFormEncuesta(false);
      pintarEncuestas();
      cargarChat(); // el aviso de la encuesta nueva sale en el chat
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
    }
  });

  function detenerSondeoChat() {
    if (chatPollHandle) {
      clearInterval(chatPollHandle);
      chatPollHandle = null;
    }
  }

  $('#form-chat').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try {
      const { message } = await api('/api/chat/messages', { method: 'POST', body: JSON.stringify({ text }) });
      if (message) pintarMensaje(message);
    } catch (e) { /* ignore */ }
  });

  // ---------- JORNADA ----------
  // Puede haber varias jornadas abiertas a la vez: las creadas a mano (arriba)
  // y las de la API (Eduardo Losilla): la que se esta jugando ("en juego", ya
  // sin pronosticos) encima de la siguiente. Cada una se pinta en su propio bloque.
  let usuariosJornada = [];
  const bloquesJornada = new Map(); // jornada id -> { jornada, partidos, estado } (lo ultimo pintado)
  const editandoResultados = new Set(); // jornadas con "Poner resultados" abierto
  const editandoDefinitivo = new Set(); // jornadas editando solo la casilla "Pleno al 15 definitivo"
  const editandoPremios = new Set(); // jornadas con "Poner premios" abierto

  // ---------- HORARIO DE LOS PARTIDOS ----------
  const DURACION_PARTIDO_MS = 2 * 60 * 60 * 1000; // con descanso y añadidos

  // Losilla da el dia de la semana y la hora: la fecha se saca de la de la
  // jornada (el dia siguiente que coincida; como mucho, el dia de antes).
  // Hora de Madrid tratada como UTC, igual que ahoraMadrid().
  function inicioPartido(jornada, p) {
    const dia = ['D', 'L', 'M', 'X', 'J', 'V', 'S'].indexOf(p.dia);
    let base = Date.parse(`${jornada.draw_date}T00:00:00Z`);
    const m = String(p.hora || '').match(/^(\d{1,2}):(\d{2})$/);
    if (dia < 0 || !m) return null;
    if (Number.isNaN(base)) {
      // Sin fecha: una jornada abierta es siempre la proxima, asi que el partido
      // es hoy si coincide el dia de la semana (y si no, el siguiente que toque)
      if (!jornada.activa || p.resultado) return null;
      const hoy = Math.floor(ahoraMadrid() / 86400000) * 86400000;
      return hoy + ((((dia - new Date(hoy).getUTCDay() + 7) % 7) * 24 + Number(m[1])) * 60 + Number(m[2])) * 60000;
    }
    let dias = (dia - new Date(base).getUTCDay() + 7) % 7;
    if (dias === 6) dias = -1;
    return base + ((dias * 24 + Number(m[1])) * 60 + Number(m[2])) * 60000;
  }

  function ahoraMadrid() {
    return Date.parse(`${new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Madrid' }).replace(' ', 'T')}Z`);
  }

  function seEstaJugando(inicio) {
    const pasado = ahoraMadrid() - inicio;
    return pasado >= 0 && pasado < DURACION_PARTIDO_MS;
  }

  // "S 18:30"; en verde y con una pelota (CSS) mientras se juega
  function htmlHorario(jornada, p, etiqueta = 'td') {
    const inicio = inicioPartido(jornada, p);
    const texto = [p.dia, p.hora].filter(Boolean).join(' ');
    const jugando = inicio !== null && seEstaJugando(inicio);
    return `<${etiqueta} class="col-horario${jugando ? ' jugando' : ''}"${inicio === null ? '' : ` data-inicio="${inicio}"`}>${escapeHtml(texto)}</${etiqueta}>`;
  }

  // Con la pagina abierta, se enciende y se apaga solo
  setInterval(() => {
    $$('[data-inicio]').forEach((c) => c.classList.toggle('jugando', seEstaJugando(Number(c.dataset.inicio))));
  }, 30000);

  // ---------- SKYNET (columna tapada hasta que cada uno la descubre) ----------
  // Lo descubierto se recuerda en este navegador, por usuario y jornada.
  const skynetDescubierto = new Map(); // jornada id -> { partido id: pronostico }
  const claveSkynet = (jornadaId) => `skynet:${currentUser}:${jornadaId}`;

  function skynetVisto(jornadaId) {
    try { return localStorage.getItem(claveSkynet(jornadaId)) === '1'; } catch (e) { return false; }
  }

  async function pedirSkynet(jornadaId) {
    const { skynet } = await api(`/api/jornada/${jornadaId}/skynet`);
    skynetDescubierto.set(jornadaId, skynet);
  }

  async function alternarSkynet(jornadaId) {
    try {
      if (skynetDescubierto.has(jornadaId)) {
        skynetDescubierto.delete(jornadaId);
        try { localStorage.removeItem(claveSkynet(jornadaId)); } catch (e) { /* sin almacenamiento */ }
      } else {
        await pedirSkynet(jornadaId);
        try { localStorage.setItem(claveSkynet(jornadaId), '1'); } catch (e) { /* sin almacenamiento */ }
      }
    } catch (err) {
      alert(err.message);
      return;
    }
    pintarCeldasSkynet(jornadaId);
  }

  function htmlCabeceraSkynet(jornadaId) {
    return `<th class="col-skynet">Skynet<button type="button" class="btn-link" data-accion="skynet">${skynetDescubierto.has(jornadaId) ? 'Tapar' : 'Descubrir'}</button></th>`;
  }

  // Contenido y clase de una celda de Skynet (sirve para pintarla y repintarla)
  function datosCeldaSkynet(jornadaId, p) {
    const visto = skynetDescubierto.get(jornadaId);
    if (!visto) return { clase: 'tapada', texto: '-' };
    const valor = visto[p.id];
    const acierto = valor ? esAcierto(p, valor) : null;
    return { clase: acierto === true ? 'acierto' : acierto === false ? 'fallo' : '', texto: valor || '—' };
  }

  function htmlCeldaSkynet(jornadaId, p) {
    const { clase, texto } = datosCeldaSkynet(jornadaId, p);
    return `<td class="col-skynet ${clase}" data-skynet-partido="${p.id}">${escapeHtml(texto)}</td>`;
  }

  // Repinta solo las celdas de Skynet, para no perder pronosticos sin guardar
  function pintarCeldasSkynet(jornadaId) {
    const datos = bloquesJornada.get(jornadaId) || jornadasHistorial.get(jornadaId);
    if (!datos) return;
    $$(`.jornada-bloque[data-jornada-id="${jornadaId}"]`).forEach((bloque) => {
      bloque.querySelectorAll('[data-accion="skynet"]').forEach((b) => {
        b.textContent = skynetDescubierto.has(jornadaId) ? 'Tapar' : 'Descubrir';
      });
      bloque.querySelectorAll('[data-skynet-partido]').forEach((celda) => {
        const p = datos.partidos.find((x) => x.id === Number(celda.dataset.skynetPartido));
        const { clase, texto } = datosCeldaSkynet(jornadaId, p);
        celda.className = `col-skynet ${clase}`;
        celda.textContent = texto;
      });
      const total = bloque.querySelector('[data-skynet-total]');
      if (total) total.textContent = totalSkynet(jornadaId, datos.partidos);
    });
  }

  function totalSkynet(jornadaId, partidos) {
    const visto = skynetDescubierto.get(jornadaId);
    if (!visto) return '-';
    const comprobados = partidos.filter((p) => !p.es_pleno).map((p) => esAcierto(p, visto[p.id])).filter((a) => a !== null);
    return `${comprobados.filter(Boolean).length}/${comprobados.length}`;
  }

  // ---------- PESTAÑA SKYNET: porcentajes y causas de cada pronostico ----------
  let jornadasSkynet = [];
  let jornadaSkynet = null; // id de la que se esta viendo

  async function cargarSkynet() {
    try {
      ({ jornadas: jornadasSkynet } = await api('/api/jornada/skynet'));
      if (!jornadasSkynet.some((j) => j.id === jornadaSkynet)) jornadaSkynet = jornadasSkynet.length ? jornadasSkynet[0].id : null;
      await pintarSkynet();
    } catch (e) {
      console.error('Error cargando Skynet:', e);
    }
  }

  async function pintarSkynet() {
    const cont = $('#skynet-contenido');
    $('#skynet-tabs').innerHTML = jornadasSkynet.map((j) =>
      `<button type="button" data-skynet-jornada="${j.id}" class="${j.id === jornadaSkynet ? 'active' : ''}">Jornada ${escapeHtml(j.numero)}</button>`).join('');
    if (jornadaSkynet === null) {
      cont.innerHTML = '<div class="empty-state"><p>Skynet todavía no ha pronosticado ninguna jornada.</p></div>';
      return;
    }
    const id = jornadaSkynet;
    const { partidos } = await api(`/api/jornada/${id}/skynet`);
    if (id !== jornadaSkynet) return; // ha cambiado de jornada mientras cargaba
    const jornada = jornadasSkynet.find((j) => j.id === id);
    cont.innerHTML = `
      <p class="resultados-todos-hint">Skynet calcula los goles que espera de cada equipo según su ataque, su defensa y quién juega en casa. No sabe de lesiones ni de rotaciones.</p>
      ${htmlMarcadorSkynet(partidos)}
      <div class="skynet-lista">${partidos.map((p) => htmlPartidoSkynet(jornada, p)).join('')}</div>`;
  }

  const nombreSigno = (p, i) => [`gana ${p.equipo_local}`, 'empatan', `gana ${p.equipo_visitante}`][i];
  const decimal = (n) => n.toFixed(1).replace('.', ',');

  // Compara la fuerza de los dos equipos en algo ("ataca", "defiende")
  function fraseFuerza(p, [local, visitante], verbo) {
    const d = local - visitante;
    if (Math.abs(d) < 0.12) return null;
    const [mejor, peor] = d > 0 ? [p.equipo_local, p.equipo_visitante] : [p.equipo_visitante, p.equipo_local];
    return `${mejor} ${verbo} ${Math.abs(d) >= 0.4 ? 'mucho mejor' : 'mejor'} que ${peor}.`;
  }

  // Las causas salen de los datos con los que se hizo el pronostico
  function causasSkynet(p) {
    const { info } = p;
    const causas = [`Espera ${decimal(info.goles[0])} goles de ${p.equipo_local} y ${decimal(info.goles[1])} de ${p.equipo_visitante}.`];
    const fuerzas = [fraseFuerza(p, info.ataque, 'ataca'), fraseFuerza(p, info.defensa, 'defiende')].filter(Boolean);
    causas.push(...(fuerzas.length ? fuerzas : ['Los ve muy parejos en ataque y en defensa.']));
    if (!p.es_pleno) {
      const i = ['1', 'X', '2'].indexOf(p.skynet);
      const orden = [...info.prob].sort((a, b) => b - a);
      const campo = info.prob[0] - info.neutral[0];
      const neutral = info.neutral.indexOf(Math.max(...info.neutral));
      if (neutral !== i) causas.push(`Lo decide el campo: en terreno neutral diría que ${nombreSigno(p, neutral)}.`);
      else if (campo >= 3) causas.push(i === 0
        ? `Jugar en casa le da a ${p.equipo_local} ${campo} puntos más de ganar.`
        : `Y eso que jugar en casa ayuda a ${p.equipo_local} (${campo} puntos más).`);
      if (orden[0] - orden[1] <= 5) causas.push('Lo ve casi a cara o cruz: es un partido para arriesgar.');
      else if (orden[0] >= 60) causas.push('Lo ve muy claro.');
    }
    const pocos = [p.equipo_local, p.equipo_visitante].filter((_, k) => info.vistos[k] < 10);
    if (pocos.length) causas.push(`Ojo: ha visto pocos partidos de ${pocos.join(' y ')}, así que se fía menos.`);
    return causas.map((c) => c.replace(/\.\.$/, '.')); // "RACING S.."
  }

  // Casillas con el porcentaje de cada opcion; la elegida, en verde. Con
  // resultado (salio), se marca la que salio y, si fallo, la elegida en rojo.
  // opciones: [[valor, texto]...]
  function htmlCasillasSkynet(porcentajes, opciones, elegido, salio) {
    return `<div class="skynet-casillas">${opciones.map(([valor, texto], i) => {
      let clase = valor === elegido ? 'elegida' : '';
      let nota = '';
      if (salio) {
        if (valor === salio) {
          if (valor !== elegido) clase = 'salio';
          nota = '✓ salió';
        } else if (valor === elegido) {
          clase = 'fallada';
          nota = '✗ falló';
        }
      }
      return `<div class="${clase}"><small title="${escapeHtml(texto)}">${escapeHtml(texto)}</small><b>${porcentajes[i]}<i>%</i></b>${nota ? `<em>${nota}</em>` : ''}</div>`;
    }).join('')}</div>`;
  }

  // "7 de 11 aciertos" y un cuadrito por partido (el Pleno al 15 no cuenta).
  // No sale hasta que hay algun resultado.
  function htmlMarcadorSkynet(partidos) {
    const filas = partidos.filter((p) => !p.es_pleno).map((p) => ({ orden: p.orden, acierto: esAcierto(p, p.skynet) }));
    const jugados = filas.filter((x) => x.acierto !== null).length;
    if (!jugados) return '';
    const faltan = filas.length - jugados;
    const texto = faltan ? `aciertos de Skynet, ${faltan === 1 ? 'falta 1 partido' : `faltan ${faltan} partidos`}` : 'aciertos de Skynet';
    return `
      <div class="skynet-marcador">
        <b>${filas.filter((x) => x.acierto).length} de ${jugados}</b>
        <span>${texto}</span>
        <span class="skynet-puntos">${filas.map((x) => {
          const [clase, titulo] = x.acierto === null ? ['', 'sin resultado'] : x.acierto ? ['bien', 'acertado'] : ['mal', 'fallado'];
          return `<i class="${clase}" title="Partido ${x.orden}: ${titulo}">${x.orden}</i>`;
        }).join('')}</span>
      </div>`;
  }

  function htmlPartidoSkynet(jornada, p) {
    const { info } = p;
    const acierto = esAcierto(p, p.skynet);
    const signos = [['1', `1 · ${p.equipo_local}`], ['X', 'X · Empate'], ['2', `2 · ${p.equipo_visitante}`]];
    const goles = [['0', '0 goles'], ['1', '1 gol'], ['2', '2 goles'], ['M', 'M · 3 o más']];
    const salioPleno = (p.es_pleno && categoriaPleno(p.resultado) || '').split('-');
    const casillas = p.es_pleno
      ? [[p.equipo_local, info.golesLocal], [p.equipo_visitante, info.golesVisitante]].map(([equipo, valores], i) =>
        `<p class="skynet-equipo">${escapeHtml(equipo)}</p>${htmlCasillasSkynet(valores, goles, p.skynet.split('-')[i], salioPleno[i])}`).join('')
      : htmlCasillasSkynet(info.prob, signos, p.skynet, p.resultado);
    return `
      <article class="skynet-partido">
        <header>
          <span class="skynet-signo${acierto === true ? ' acierto' : acierto === false ? ' fallo' : ''}">${escapeHtml(p.skynet)}</span>
          <strong>${p.es_pleno ? 'Pleno al 15: ' : `${p.orden}. `}${escapeHtml(p.equipo_local)} - ${escapeHtml(p.equipo_visitante)}</strong>
          ${htmlHorario(jornada, p, 'span')}
          ${p.es_pleno && p.resultado ? `<span class="skynet-resultado">Resultado: ${escapeHtml(p.resultado)}</span>` : ''}
        </header>
        ${casillas}
        <ul>${causasSkynet(p).map((c) => `<li>${escapeHtml(c)}</li>`).join('')}</ul>
      </article>`;
  }

  $('#tab-skynet').addEventListener('click', async (e) => {
    const jornada = e.target.closest('[data-skynet-jornada]');
    if (jornada) {
      jornadaSkynet = Number(jornada.dataset.skynetJornada);
      await pintarSkynet();
    }
  });

  async function cargarJornada() {
    try {
      const data = await api('/api/jornada/current');
      await Promise.all((data.jornadas || [])
        .filter((j) => j.hay_skynet && skynetVisto(j.jornada.id))
        .map((j) => pedirSkynet(j.jornada.id).catch(() => {})));
      usuariosJornada = data.usuarios || [];
      const jornadas = data.jornadas || [];
      const manuales = jornadas.filter((j) => j.jornada.manual);
      const deLaApi = jornadas.filter((j) => !j.jornada.manual);
      bloquesJornada.clear();

      $('#jornadas-manuales').innerHTML = manuales.map(htmlBloqueJornada).join('');
      $('#jornada-api').innerHTML = deLaApi.length
        ? deLaApi.map(htmlBloqueJornada).join('')
        : `<div class="empty-state"><p>Todavía no hay jornada de la API. En cuanto se abra la próxima jornada aparecerá aquí sola. Si no funciona, usa "Crear jornada manualmente".</p></div>`;
    } catch (e) {
      console.error('Error cargando la jornada:', e);
    }
  }

  // "sábado 2 de enero a las 13:00" (hora de Madrid)
  function textoCierre(ms) {
    const fecha = new Date(Number(ms));
    const zona = { timeZone: 'Europe/Madrid' };
    const dia = fecha.toLocaleDateString('es-ES', { ...zona, weekday: 'long', day: 'numeric', month: 'long' }).replace(',', '');
    return `${dia} a las ${fecha.toLocaleTimeString('es-ES', { ...zona, hour: '2-digit', minute: '2-digit' })}`;
  }

  // Titulo en HTML: "Jornada 9 (2026/27)" o, si se creo a mano, "<titulo> (a mano)"
  function tituloJornada(j) {
    return j.manual
      ? `${escapeHtml(j.numero)} <span class="etiqueta-manual">(a mano)</span>`
      : `Jornada ${escapeHtml(j.numero)}${j.temporada ? ` (${escapeHtml(j.temporada)})` : ''}`;
  }

  function htmlBloqueJornada({ jornada: datosJornada, partidos, estado, premios, premios_usuario: premiosUsuario, hay_skynet: haySkynet }) {
    const jornada = { ...datosJornada, hay_skynet: haySkynet, premios: premios || [], premios_usuario: premiosUsuario || {} };
    bloquesJornada.set(jornada.id, { jornada, partidos, estado, usuarios: usuariosJornada });

    // Jornada en juego: ya salio la siguiente, asi que solo se ve lo que puso
    // cada uno, los resultados y los premios. Pasa sola al Historial al terminar.
    // Igual si ya ha pasado la hora de cierre, aunque no haya salido la siguiente.
    if (jornada.en_juego || jornada.cerrada) {
      return `
        <section class="jornada-bloque jornada-bloque-en-juego" data-jornada-id="${jornada.id}">
          <div class="tab-header-row">
            <h3 class="jornada-bloque-titulo">${tituloJornada(jornada)} <span class="etiqueta-en-juego">${jornada.en_juego ? 'En juego' : 'Cerrada'}</span></h3>
            ${jornada.en_juego ? '<button type="button" class="btn btn-ghost btn-small" data-accion="archivar">Añadir al histórico</button>' : ''}
          </div>
          <p class="resultados-todos-hint">Ya no se pueden cambiar los pronósticos. Pasará sola al Historial cuando estén todos los resultados y los premios.</p>
          ${htmlResultadosDeTodos(jornada, partidos, usuariosJornada)}
        </section>
      `;
    }

    // Dia y hora ("S 18:30"); las jornadas creadas a mano no lo tienen
    const conHorario = partidos.some((p) => p.dia || p.hora);

    const filas = partidos.filter((p) => !p.es_pleno).map((p) => `
      <tr>
        <td>${p.orden}</td>
        <td>${escapeHtml(p.equipo_local)} - ${escapeHtml(p.equipo_visitante)}</td>
        ${conHorario ? htmlHorario(jornada, p) : ''}
        ${['1', 'X', '2'].map((v) => `
          <td><input type="radio" name="partido-${p.id}" value="${v}" ${p.mi_pronostico === v ? 'checked' : ''} /></td>
        `).join('')}
      </tr>
    `).join('');

    const pleno = partidos.find((p) => p.es_pleno);
    let plenoHtml = '';
    if (pleno) {
      const [gl, gv] = (pleno.mi_pronostico || '').split('-');
      plenoHtml = `
        <div class="pleno-form" data-pleno-id="${pleno.id}">
          <strong>Pleno al 15:</strong> ${escapeHtml(pleno.equipo_local)}
          ${htmlSelectGoles('data-goles', 'local', gl, `Goles ${pleno.equipo_local}`)}
          -
          ${htmlSelectGoles('data-goles', 'visitante', gv, `Goles ${pleno.equipo_visitante}`)}
          ${escapeHtml(pleno.equipo_visitante)}
          ${conHorario ? htmlHorario(jornada, pleno, 'span') : ''}
        </div>
      `;
    }

    const estadoHtml = (estado || []).map((u) => `
      <li class="${u.completado ? 'completado' : ''}">${escapeHtml(u.username)}: ${u.rellenados}/${u.total}${u.completado ? ' ✓' : ''}</li>
    `).join('');

    return `
      <section class="jornada-bloque${jornada.manual ? ' jornada-bloque-manual' : ''}" data-jornada-id="${jornada.id}">
        <div class="tab-header-row">
          <h3 class="jornada-bloque-titulo">${tituloJornada(jornada)}</h3>
          ${jornada.manual ? '<button type="button" class="btn btn-ghost btn-small" data-accion="archivar">Añadir al histórico</button>' : ''}
        </div>
        ${jornada.cierre ? `<p class="resultados-todos-hint">Puedes cambiar tus pronósticos hasta el <strong>${escapeHtml(textoCierre(jornada.cierre))}</strong>. Después se cierran.</p>` : ''}
        <table class="jornada-tabla">
          <thead>
            <tr><th>#</th><th>Partido</th>${conHorario ? '<th>Día</th>' : ''}<th>1</th><th>X</th><th>2</th></tr>
          </thead>
          <tbody>${filas}</tbody>
        </table>
        ${plenoHtml}
        <button type="button" class="btn btn-primary btn-guardar" data-accion="guardar">Guardar mis pronósticos</button>
        <p class="ok-msg" data-guardado hidden>¡Guardado!</p>

        <h4>¿Quién ha rellenado ya?</h4>
        <ul class="estado-lista">${estadoHtml}</ul>

        ${htmlResultadosDeTodos(jornada, partidos, usuariosJornada)}
      </section>
    `;
  }

  // "Resultados de todos" de un bloque (en Jornada o en Historial). Se repinta
  // por separado al entrar o salir del modo "Poner resultados", para no perder
  // pronosticos sin guardar.
  function htmlResultadosDeTodos(jornada, partidos, usuarios) {
    const editable = editandoResultados.has(jornada.id);
    const tabla = htmlTablaResultados(usuarios, partidos, {
      editable,
      plenoDefinitivo: jornada.pleno_definitivo || null,
      editandoDefinitivo: editandoDefinitivo.has(jornada.id),
      conColumnaResultado: editable || !jornada.manual || partidos.some((p) => p.resultado),
      jornadaPremios: jornada,
      skynetId: jornada.hay_skynet ? jornada.id : null,
    });

    let hint = 'Lo que ha puesto cada uno. En verde los aciertos y en rojo los fallos, según se van conociendo los resultados.';
    if (editable) {
      hint = 'Pon el signo de cada partido ya jugado (y los goles del Pleno al 15: un número o M si son 3 o más). Deja en blanco lo que no sepas. La API no cambia lo que pongáis a mano; si lo borras, lo volverá a rellenar ella. En "Pleno al 15 definitivo" va el Pleno común que jugáis entre todos.';
    } else if (partidos.some((p) => p.resultado_manual)) {
      hint += ' Los marcados con * los ha puesto alguien a mano.';
    }

    const acciones = editable
      ? `
        <button type="button" class="btn btn-ghost btn-small" data-accion="cancelar-resultados">Cancelar</button>
        <button type="button" class="btn btn-primary btn-small" data-accion="guardar-resultados">Guardar resultados</button>
      `
      : '<button type="button" class="btn btn-ghost btn-small" data-accion="poner-resultados">Poner resultados</button>';

    return `
      <div class="resultados-todos-wrap">
        <div class="tab-header-row">
          <h4>Resultados de todos</h4>
          <div class="resultados-acciones">${acciones}</div>
        </div>
        <p class="resultados-todos-hint">${hint}</p>
        <div class="resultados-todos-tabla-scroll">
          <table class="resultados-todos-tabla">
            <thead>${tabla.cabecera}</thead>
            <tbody>${tabla.cuerpo}</tbody>
            <tfoot>${tabla.pie}</tfoot>
          </table>
        </div>
        ${htmlPremiosJornada(jornada)}
      </div>
    `;
  }

  function repintarResultados(bloque, jornadaId) {
    const datos = bloquesJornada.get(jornadaId) || jornadasHistorial.get(jornadaId);
    if (!datos) return;
    bloque.querySelector('.resultados-todos-wrap').outerHTML =
      htmlResultadosDeTodos(datos.jornada, datos.partidos, datos.usuarios);
  }

  // Botones de "Poner resultados" (valen en Jornada y en Historial)
  async function accionResultados(accion, bloque, jornadaId) {
    if (accion === 'poner-resultados' || accion === 'cancelar-resultados') {
      editandoDefinitivo.delete(jornadaId);
      if (accion === 'poner-resultados') editandoResultados.add(jornadaId);
      else editandoResultados.delete(jornadaId);
      repintarResultados(bloque, jornadaId);
    }
    if (accion === 'guardar-resultados') await guardarResultados(bloque, jornadaId);

    // Casilla "Pleno al 15 definitivo" editable por separado
    if (accion === 'editar-definitivo' || accion === 'cancelar-definitivo') {
      if (accion === 'editar-definitivo') editandoDefinitivo.add(jornadaId);
      else editandoDefinitivo.delete(jornadaId);
      repintarResultados(bloque, jornadaId);
      if (accion === 'editar-definitivo') {
        const input = bloque.querySelector('[data-res-definitivo] input');
        if (input) input.focus();
      }
    }
    if (accion === 'guardar-definitivo') await guardarPlenoDefinitivo(bloque, jornadaId);

    // Premios de la jornada
    if (accion === 'editar-premios' || accion === 'cancelar-premios') {
      if (accion === 'editar-premios') editandoPremios.add(jornadaId);
      else editandoPremios.delete(jornadaId);
      repintarResultados(bloque, jornadaId);
    }
    if (accion === 'guardar-premios') await guardarPremios(bloque, jornadaId);
  }

  async function guardarPlenoDefinitivo(bloque, jornadaId) {
    const celda = bloque.querySelector('[data-res-definitivo]');
    const valor = leerGolesPleno(celda, 'Pleno al 15 definitivo');
    if (valor === null) return;
    try {
      await api(`/api/jornada/${jornadaId}/resultados`, {
        method: 'POST',
        body: JSON.stringify({ resultados: {}, pleno_definitivo: valor }),
      });
      editandoDefinitivo.delete(jornadaId);
      if (bloque.closest('#tab-historial')) await cargarHistorial(jornadaId);
      else await cargarJornada();
    } catch (err) {
      alert(err.message);
    }
  }

  // Botones de cada bloque (Guardar / Añadir al historico / Poner resultados)
  $('#tab-jornada').addEventListener('click', async (e) => {
    const boton = e.target.closest('[data-accion]');
    if (!boton) return;
    const bloque = boton.closest('.jornada-bloque');
    const jornadaId = Number(bloque.dataset.jornadaId);
    const accion = boton.dataset.accion;
    if (accion === 'skynet') await alternarSkynet(jornadaId);
    if (accion === 'guardar') await guardarPronosticos(bloque, jornadaId);
    if (accion === 'archivar') await archivarJornada(bloque, jornadaId);
    await accionResultados(accion, bloque, jornadaId);
  });

  // Desplegable de goles del Pleno al 15: 0, 1, 2 o M (3 o mas). Un valor
  // guardado con goles exactos ("4") sale como M.
  function htmlSelectGoles(atributo, lado, valor, etiqueta) {
    const actual = valor === undefined || valor === '' ? '' : String(valor).toUpperCase() === 'M' || Number(valor) >= 3 ? 'M' : String(Number(valor));
    const opciones = [['', '–'], ['0', '0'], ['1', '1'], ['2', '2'], ['M', 'M']]
      .map(([v, texto]) => `<option value="${v}" ${v === actual ? 'selected' : ''}>${texto}</option>`)
      .join('');
    return `<select class="select-goles" ${atributo}="${lado}" aria-label="${escapeHtml(etiqueta)}" title="0, 1, 2 o M (3 o más goles)">${opciones}</select>`;
  }

  // Lee las dos casillas de goles (un numero o "M" = 3 o mas) de un Pleno.
  // Devuelve "2-M", "" si estan vacias, o null (tras avisar) si no son validas.
  function leerGolesPleno(contenedor, nombre) {
    const leer = (lado) => contenedor.querySelector(`[data-res-goles="${lado}"]`).value.trim().toUpperCase();
    const gl = leer('local');
    const gv = leer('visitante');
    if ((gl === '') !== (gv === '')) {
      alert(`En el ${nombre} pon los goles de los dos equipos (o deja los dos en blanco).`);
      return null;
    }
    if (gl === '') return '';
    const valido = (g) => g === 'M' || /^\d{1,2}$/.test(g);
    if (!valido(gl) || !valido(gv)) {
      alert(`En el ${nombre} pon un número de goles o M (3 o más) para cada equipo.`);
      return null;
    }
    const norm = (g) => (g === 'M' ? 'M' : String(Number(g)));
    return `${norm(gl)}-${norm(gv)}`;
  }

  async function guardarResultados(bloque, jornadaId) {
    const resultados = {};
    bloque.querySelectorAll('[data-res-partido]').forEach((sel) => {
      resultados[sel.dataset.resPartido] = sel.value;
    });
    const pleno = bloque.querySelector('[data-res-pleno]');
    if (pleno) {
      const valor = leerGolesPleno(pleno, 'Pleno al 15');
      if (valor === null) return;
      // El desplegable enseña "4-1" como "M-1": si no se ha cambiado, se deja el
      // marcador exacto (y no pasa a estar puesto a mano)
      const original = pleno.dataset.original || '';
      resultados[pleno.dataset.resPleno] = original && categoriaPleno(original) === categoriaPleno(valor) ? original : valor;
    }
    const body = { resultados };
    const definitivo = bloque.querySelector('[data-res-definitivo]');
    if (definitivo) {
      const valor = leerGolesPleno(definitivo, 'Pleno al 15 definitivo');
      if (valor === null) return;
      body.pleno_definitivo = valor;
    }

    try {
      await api(`/api/jornada/${jornadaId}/resultados`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      editandoResultados.delete(jornadaId);
      if (bloque.closest('#tab-historial')) await cargarHistorial(jornadaId);
      else await cargarJornada();
    } catch (err) {
      alert(err.message);
    }
  }

  async function guardarPronosticos(bloque, jornadaId) {
    const predicciones = {};
    bloque.querySelectorAll('.jornada-tabla input[type="radio"]:checked').forEach((radio) => {
      predicciones[radio.name.replace('partido-', '')] = radio.value;
    });
    const pleno = bloque.querySelector('[data-pleno-id]');
    if (pleno) {
      const gl = pleno.querySelector('[data-goles="local"]').value;
      const gv = pleno.querySelector('[data-goles="visitante"]').value;
      if (gl !== '' && gv !== '') predicciones[pleno.dataset.plenoId] = `${gl}-${gv}`;
    }

    try {
      await api('/api/jornada/predicciones', {
        method: 'POST',
        body: JSON.stringify({ jornada_id: jornadaId, predicciones }),
      });
      await cargarJornada();
      const ok = $(`.jornada-bloque[data-jornada-id="${jornadaId}"] [data-guardado]`);
      if (ok) {
        ok.hidden = false;
        setTimeout(() => (ok.hidden = true), 2000);
      }
    } catch (err) {
      alert(err.message);
      if (/cerrados/.test(err.message)) await cargarJornada();
    }
  }

  async function archivarJornada(bloque, jornadaId) {
    const titulo = bloque.querySelector('.jornada-bloque-titulo').textContent.trim();
    const aviso = bloque.classList.contains('jornada-bloque-en-juego')
      ? 'Los resultados y premios que falten seguirán llegando solos.'
      : 'Ya no se podrán cambiar los pronósticos.';
    if (!confirm(`¿Pasar "${titulo}" al histórico? ${aviso}`)) return;
    try {
      await api(`/api/jornada/${jornadaId}/archivar`, { method: 'POST' });
      await cargarJornada();
      await cargarHistorial();
    } catch (err) {
      alert(err.message);
    }
  }

  // ---------- CREAR JORNADA A MANO (por si la API no funciona) ----------
  const PARTIDOS_MANUAL = 14; // + el Pleno al 15, que va aparte

  $('#btn-crear-manual').addEventListener('click', () => {
    prepararFormularioManual();
    $('#form-jornada-manual').hidden = false;
    $('#manual-titulo').focus();
  });

  $('#btn-cancelar-manual').addEventListener('click', cerrarFormularioManual);

  function prepararFormularioManual() {
    const wrap = $('#manual-partidos');
    if (wrap.dataset.listo) return;
    wrap.innerHTML = '';
    for (let i = 1; i <= PARTIDOS_MANUAL; i++) {
      const row = document.createElement('div');
      row.className = 'partido-editor-row';
      row.innerHTML = `
        <span>${i}</span>
        <input type="text" placeholder="Equipo local" data-idx="${i - 1}" data-campo="local" />
        <input type="text" placeholder="Equipo visitante" data-idx="${i - 1}" data-campo="visitante" />
      `;
      wrap.appendChild(row);
    }
    wrap.dataset.listo = '1';
  }

  function cerrarFormularioManual() {
    const form = $('#form-jornada-manual');
    form.reset();
    form.hidden = true;
  }

  $('#form-jornada-manual').addEventListener('submit', async (e) => {
    e.preventDefault();
    const titulo = $('#manual-titulo').value.trim();
    const partidos = [];
    for (let i = 0; i < PARTIDOS_MANUAL; i++) {
      const local = $(`#manual-partidos input[data-idx="${i}"][data-campo="local"]`).value.trim();
      const visitante = $(`#manual-partidos input[data-idx="${i}"][data-campo="visitante"]`).value.trim();
      if (local && visitante) partidos.push({ local, visitante });
    }
    const plenoLocal = $('#manual-pleno-local').value.trim();
    const plenoVisitante = $('#manual-pleno-visitante').value.trim();

    if (!titulo || partidos.length === 0) {
      alert('Pon al menos un título y un partido.');
      return;
    }

    try {
      await api('/api/jornada', {
        method: 'POST',
        body: JSON.stringify({
          titulo,
          partidos,
          pleno: plenoLocal && plenoVisitante ? { local: plenoLocal, visitante: plenoVisitante } : null,
        }),
      });
      cerrarFormularioManual();
      await cargarJornada();
    } catch (err) {
      alert(err.message);
    }
  });

  // ---------- COMPROBACION DE RESULTADOS ----------
  // Pleno al 15: se juega por goles de cada equipo en 0, 1, 2 o M (3 o mas).
  function categoriaGoles(n) {
    const g = Number(n);
    if (!Number.isFinite(g) || g < 0) return null;
    return g >= 3 ? 'M' : String(g);
  }

  // Acepta goles ("3-1") o la categoria ya puesta ("2-M", como en el Excel)
  function categoriaPleno(marcador) {
    const m = String(marcador || '').toUpperCase().match(/^\s*(\d+|M)\s*-\s*(\d+|M)\s*$/);
    const cat = (g) => (g === 'M' ? 'M' : categoriaGoles(g));
    return m ? `${cat(m[1])}-${cat(m[2])}` : null;
  }

  // true = acierto, false = fallo, null = aun no hay resultado o no hay pronostico
  function esAcierto(partido, pronostico) {
    if (!partido.resultado || !pronostico) return null;
    if (partido.es_pleno) {
      const real = categoriaPleno(partido.resultado);
      const puesto = categoriaPleno(pronostico);
      return real && puesto ? real === puesto : null;
    }
    return String(pronostico).toUpperCase() === String(partido.resultado).toUpperCase();
  }

  // Celda "Resultado": el valor (marcado si se puso a mano) o, en modo edicion,
  // un selector 1/X/2 (o los goles del Pleno al 15).
  function htmlCeldaResultado(p, editable) {
    if (editable) {
      if (p.es_pleno) {
        const [gl, gv] = (p.resultado || '').split('-');
        return `
          <td class="col-resultado editando" data-res-pleno="${p.id}" data-original="${escapeHtml(p.resultado || '')}">
            ${htmlSelectGoles('data-res-goles', 'local', gl, 'Goles local')}
            -
            ${htmlSelectGoles('data-res-goles', 'visitante', gv, 'Goles visitante')}
          </td>
        `;
      }
      return `
        <td class="col-resultado editando">
          <select data-res-partido="${p.id}" aria-label="Resultado">
            ${['', '1', 'X', '2'].map((v) => `<option value="${v}" ${(p.resultado || '') === v ? 'selected' : ''}>${v || '—'}</option>`).join('')}
          </select>
        </td>
      `;
    }
    if (!p.resultado) return `<td class="col-resultado valor-vacio" title="Aún sin resultado">·</td>`;
    return p.resultado_manual
      ? `<td class="col-resultado resultado-manual" title="Puesto a mano">${escapeHtml(p.resultado)}*</td>`
      : `<td class="col-resultado">${escapeHtml(p.resultado)}</td>`;
  }

  // Tabla "Resultados de todos" (partido x usuario) usada en Jornada y en Historial.
  // Si la jornada no tiene ningun resultado (tipico de las creadas a mano) y no
  // se esta editando, se puede ocultar la columna Resultado.
  // Fila "Pleno al 15 definitivo": el Pleno comun que juega el grupo. Una sola
  // casilla para todos, que solo se pone a mano (modo "Poner resultados") y se
  // compara con el resultado real del Pleno. No suma en los aciertos de nadie.
  function htmlInputsPlenoDefinitivo(plenoDefinitivo) {
    const [dl, dv] = (plenoDefinitivo || '').split('-');
    return `
      ${htmlSelectGoles('data-res-goles', 'local', dl, 'Pleno definitivo: goles local')}
      -
      ${htmlSelectGoles('data-res-goles', 'visitante', dv, 'Pleno definitivo: goles visitante')}
    `;
  }

  function htmlFilaPlenoDefinitivo(pleno, plenoDefinitivo, usuarios, { conColumnaResultado, editable, editandoDefinitivo, conHorario, skynetId }) {
    // La columna Resultado se deja vacia: el resultado real del Pleno solo se
    // muestra en la fila "Pleno al 15" de los usuarios.
    const colResultado = (conHorario ? '<td></td>' : '') + (conColumnaResultado ? '<td class="col-resultado"></td>' : '');

    let celda;
    if (editable) {
      // Dentro de "Poner resultados": se guarda junto con el resto
      celda = `
        <td colspan="${usuarios.length}" class="pleno-definitivo editando" data-res-definitivo>
          ${htmlInputsPlenoDefinitivo(plenoDefinitivo)}
        </td>
      `;
    } else if (editandoDefinitivo) {
      // Edicion suelta de solo esta casilla
      celda = `
        <td colspan="${usuarios.length}" class="pleno-definitivo editando" data-res-definitivo>
          ${htmlInputsPlenoDefinitivo(plenoDefinitivo)}
          <button type="button" class="btn btn-primary btn-small" data-accion="guardar-definitivo">Guardar</button>
          <button type="button" class="btn btn-ghost btn-small" data-accion="cancelar-definitivo">Cancelar</button>
        </td>
      `;
    } else {
      const acierto = plenoDefinitivo ? esAcierto(pleno, plenoDefinitivo) : null;
      const clase = !plenoDefinitivo ? 'valor-vacio' : acierto === true ? 'acierto' : acierto === false ? 'fallo' : 'valor-relleno';
      celda = `
        <td colspan="${usuarios.length}" class="pleno-definitivo ${clase}">
          <span class="pleno-definitivo-valor">${plenoDefinitivo ? escapeHtml(plenoDefinitivo) : '—'}</span>
          <button type="button" class="btn btn-ghost btn-small btn-cambiar-definitivo" data-accion="editar-definitivo">${plenoDefinitivo ? 'Cambiar' : 'Poner'}</button>
        </td>
      `;
    }

    return `<tr class="fila-pleno-definitivo"><td>Pleno al 15 definitivo</td>${colResultado}${celda}${skynetId ? '<td></td>' : ''}</tr>`;
  }

  // ---------- PREMIOS ----------
  // Categorias de La Quiniela: 15 = Pleno al 15 (14 aciertos + Pleno), 14..10 aciertos
  const CATEGORIAS_PREMIO = [15, 14, 13, 12, 11, 10];

  function nombreCategoria(aciertos) {
    return aciertos === 15 ? 'Pleno al 15' : `${aciertos} aciertos`;
  }

  // Categoria que consigue la columna de un usuario. Como en un boleto real, el
  // Pleno al 15 es comun a todas las columnas: se usa el Pleno definitivo.
  function categoriaDeUsuario(partidos, usuario, plenoDefinitivo) {
    const normales = partidos.filter((p) => !p.es_pleno);
    const pendientes = normales.filter((p) => !p.resultado).length;
    const aciertos = normales.filter((p) => esAcierto(p, p.predicciones && p.predicciones[usuario])).length;
    const pleno = partidos.find((p) => p.es_pleno);
    let categoria = aciertos >= 10 ? aciertos : null;
    if (aciertos === 14 && pleno && plenoDefinitivo && esAcierto(pleno, plenoDefinitivo)) categoria = 15;
    return { aciertos, categoria, pendientes };
  }

  // Premio de un usuario en una jornada: el fijado a mano (premios_usuario) si
  // lo hay; si no, el de su categoria segun la tabla de premios.
  // importe = centimos, o null si todavia no se sabe.
  function premioDeUsuario(jornada, partidos, usuario) {
    const { categoria, pendientes } = categoriaDeUsuario(partidos, usuario, jornada.pleno_definitivo || null);
    const fijado = jornada.premios_usuario && jornada.premios_usuario[usuario];
    if (fijado !== undefined && fijado !== null) return { categoria, pendientes, importe: fijado, fijado: true };
    if (!categoria) return { categoria, pendientes, importe: pendientes ? null : 0, fijado: false };
    const premio = (jornada.premios || []).find((p) => p.aciertos === categoria);
    const importe = premio && premio.premio_centimos !== null ? premio.premio_centimos : null;
    return { categoria, pendientes, importe, fijado: false };
  }

  // Fila "Premio" del pie: categoria e importe de cada columna, y el total del bote
  function htmlFilaPremio(usuarios, partidos, jornada, { conColumnaResultado, conHorario, skynetId }) {
    if (!partidos.some((p) => !p.es_pleno && p.resultado)) return '';
    let total = 0;
    let totalConocido = true;
    let provisional = false;

    const celdas = usuarios.map((u) => {
      const { categoria, pendientes, importe, fijado } = premioDeUsuario(jornada, partidos, u);
      if (pendientes && !fijado) provisional = true;
      if (importe === null) totalConocido = false;
      else total += importe;
      const textoImporte = importe !== null ? euros(importe).replace('+', '') : '';
      if (fijado) {
        return `<td class="premio-celda${importe > 0 ? ' con-premio' : ' valor-vacio'}" title="Premio puesto a mano">${textoImporte}</td>`;
      }
      if (!categoria) return `<td class="premio-celda valor-vacio">${pendientes ? '…' : '—'}</td>`;
      return `
        <td class="premio-celda con-premio" title="${escapeHtml(nombreCategoria(categoria))}">
          <span class="premio-categoria">${categoria === 15 ? 'P15' : categoria}</span>
          ${textoImporte ? `<span class="premio-importe">${textoImporte}</span>` : ''}
        </td>
      `;
    }).join('');

    const totalTexto = total > 0 || totalConocido ? euros(total).replace('+', '') : '¿?';
    const resumen = conColumnaResultado
      ? `<td class="col-resultado premio-total" title="Total que gana el bote">${totalTexto}${provisional ? ' ~' : ''}</td>`
      : '';
    return `<tr class="fila-premio"><td>Premio${provisional ? ' <span class="etiqueta-manual">(provisional)</span>' : ''}</td>${conHorario ? '<td></td>' : ''}${resumen}${celdas}${skynetId ? '<td></td>' : ''}</tr>`;
  }

  // Seccion "Premios de la jornada": tabla por categoria (de la API o a mano)
  function htmlPremiosJornada(jornada) {
    const editando = editandoPremios.has(jornada.id);
    const porCategoria = Object.fromEntries((jornada.premios || []).map((p) => [p.aciertos, p]));
    const hayPremios = (jornada.premios || []).length > 0;
    const hayManual = (jornada.premios || []).some((p) => p.manual);

    const filas = CATEGORIAS_PREMIO.map((c) => {
      const p = porCategoria[c];
      if (editando) {
        return `
          <tr>
            <td>${nombreCategoria(c)}</td>
            <td class="editando"><input type="text" inputmode="numeric" data-premio-acertantes="${c}" value="${p && p.acertantes !== null ? p.acertantes : ''}" aria-label="Acertantes de ${nombreCategoria(c)}" /></td>
            <td class="editando"><input type="text" inputmode="decimal" data-premio-importe="${c}" value="${p && p.premio_centimos !== null ? escapeHtml(eurosParaEditar(p.premio_centimos)) : ''}" aria-label="Premio de ${nombreCategoria(c)} en euros" /> €</td>
          </tr>
        `;
      }
      const acertantes = p && p.acertantes !== null ? p.acertantes.toLocaleString('es-ES') : '—';
      const importe = p && p.premio_centimos !== null ? euros(p.premio_centimos).replace('+', '') : '—';
      return `<tr><td>${nombreCategoria(c)}</td><td>${acertantes}</td><td class="premio-importe-tabla">${importe}${p && p.manual ? '*' : ''}</td></tr>`;
    }).join('');

    const acciones = editando
      ? `
        <button type="button" class="btn btn-ghost btn-small" data-accion="cancelar-premios">Cancelar</button>
        <button type="button" class="btn btn-primary btn-small" data-accion="guardar-premios">Guardar premios</button>
      `
      : '<button type="button" class="btn btn-ghost btn-small" data-accion="editar-premios">Poner premios</button>';

    let hint = 'Premio por acertante de cada categoría. Llegan solos cuando se publica el escrutinio (normalmente lunes o martes).';
    if (editando) hint = 'Pon el premio por acertante (en euros) y, si quieres, el número de acertantes. Deja en blanco una categoría para borrarla. La API no cambia lo que pongáis a mano.';
    else if (!hayPremios) hint = 'Todavía no hay premios. Llegarán solos cuando se publique el escrutinio, o podéis ponerlos a mano.';
    else if (hayManual) hint += ' Los marcados con * los ha puesto alguien a mano.';

    return `
      <div class="premios-wrap">
        <div class="tab-header-row">
          <h4>Premios de la jornada</h4>
          <div class="resultados-acciones">${acciones}</div>
        </div>
        <p class="resultados-todos-hint">${hint}</p>
        <div class="resultados-todos-tabla-scroll premios-tabla-wrap">
          <table class="resultados-todos-tabla premios-tabla">
            <thead><tr><th>Categoría</th><th>Acertantes</th><th>Premio</th></tr></thead>
            <tbody>${filas}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  async function guardarPremios(bloque, jornadaId) {
    const entrada = {};
    for (const c of CATEGORIAS_PREMIO) {
      const inputImporte = bloque.querySelector(`[data-premio-importe="${c}"]`);
      const inputAcertantes = bloque.querySelector(`[data-premio-acertantes="${c}"]`);
      const textoImporte = inputImporte.value.trim();
      const textoAcertantes = inputAcertantes.value.trim().replace(/\./g, '');
      const importe = textoImporte === '' ? null : leerEuros(textoImporte);
      if (importe === null && textoImporte !== '') {
        alert(`El premio de ${nombreCategoria(c)} no es válido. Usa por ejemplo 12,50.`);
        inputImporte.focus();
        return;
      }
      if (importe !== null && importe < 0) {
        alert(`El premio de ${nombreCategoria(c)} no puede ser negativo.`);
        inputImporte.focus();
        return;
      }
      if (textoAcertantes !== '' && !/^\d+$/.test(textoAcertantes)) {
        alert(`Los acertantes de ${nombreCategoria(c)} tienen que ser un número entero.`);
        inputAcertantes.focus();
        return;
      }
      entrada[c] = { premio_centimos: importe, acertantes: textoAcertantes === '' ? null : Number(textoAcertantes) };
    }
    try {
      await api(`/api/jornada/${jornadaId}/premios`, { method: 'POST', body: JSON.stringify({ premios: entrada }) });
      editandoPremios.delete(jornadaId);
      if (bloque.closest('#tab-historial')) await cargarHistorial(jornadaId);
      else await cargarJornada();
    } catch (err) {
      alert(err.message);
    }
  }

  function htmlTablaResultados(usuarios, partidos, { conColumnaResultado = true, editable = false, plenoDefinitivo = null, editandoDefinitivo = false, skynetId = null, jornadaPremios = null } = {}) {
    // El Pleno al 15 de cada uno se ve en la tabla pero no suma: solo cuentan los 14
    const aciertos = Object.fromEntries(usuarios.map((u) => [u, 0]));
    const normales = partidos.filter((p) => !p.es_pleno);
    const conResultado = normales.filter((p) => p.resultado).length;
    const conHorario = !!jornadaPremios && partidos.some((p) => p.dia || p.hora);

    const cabecera = `
      <tr>
        <th>Partido</th>
        ${conHorario ? '<th>Horario</th>' : ''}
        ${conColumnaResultado ? `<th class="col-resultado">Resultado</th>` : ""}
        ${usuarios.map((u) => `<th>${escapeHtml(u)}</th>`).join('')}
        ${skynetId ? htmlCabeceraSkynet(skynetId) : ''}
      </tr>
    `;

    const cuerpo = partidos.map((p) => {
      const etiqueta = (p.es_pleno ? 'Pleno al 15: ' : '') + `${escapeHtml(p.equipo_local)} - ${escapeHtml(p.equipo_visitante)}`;
      const resultado = conColumnaResultado ? htmlCeldaResultado(p, editable) : '';
      const celdas = usuarios.map((u) => {
        const valor = (p.predicciones && p.predicciones[u]) || '';
        if (!valor) return `<td class="valor-vacio">—</td>`;
        const acierto = esAcierto(p, valor);
        if (acierto && !p.es_pleno) aciertos[u]++;
        const clase = acierto === true ? 'acierto' : acierto === false ? 'fallo' : 'valor-relleno';
        return `<td class="${clase}">${escapeHtml(valor)}</td>`;
      }).join('');
      const fila = `<tr><td>${etiqueta}</td>${conHorario ? htmlHorario(jornadaPremios, p) : ''}${resultado}${celdas}${skynetId ? htmlCeldaSkynet(skynetId, p) : ''}</tr>`;
      return p.es_pleno
        ? fila + htmlFilaPlenoDefinitivo(p, plenoDefinitivo, usuarios, { conColumnaResultado, editable, editandoDefinitivo, conHorario, skynetId })
        : fila;
    }).join('');

    const pie = conResultado === 0 ? '' : `
      <tr>
        <td>Aciertos</td>
        ${conHorario ? '<td></td>' : ''}
        <td class="col-resultado">${conResultado}/${normales.length}</td>
        ${usuarios.map((u) => `<td>${aciertos[u]}/${conResultado}</td>`).join('')}
        ${skynetId ? `<td data-skynet-total>${totalSkynet(skynetId, partidos)}</td>` : ''}
      </tr>
      ${jornadaPremios ? htmlFilaPremio(usuarios, partidos, jornadaPremios, { conColumnaResultado, conHorario, skynetId }) : ''}
    `;

    return { cabecera, cuerpo, pie };
  }

  // ---------- HISTORIAL (una pestaña por jornada cerrada, con la tabla de Resultados de todos) ----------
  const jornadasHistorial = new Map(); // jornada id -> { jornada, partidos, usuarios }

  // seleccionarId: jornada que se deja abierta al recargar (p. ej. tras guardar resultados)
  async function cargarHistorial(seleccionarId) {
    try {
      const { usuarios, jornadas } = await api('/api/historial');
      const tabsWrap = $('#historial-tabs');
      tabsWrap.innerHTML = '';
      jornadasHistorial.clear();

      if (!jornadas || jornadas.length === 0) {
        $('#historial-contenido').innerHTML =
          '<div class="empty-state"><p>Todavía no hay jornadas cerradas en el historial. En cuanto se cargue una jornada nueva, la anterior aparecerá aquí.</p></div>';
        return;
      }

      jornadas.forEach((j) => {
        const jornada = { ...j, id: j.jornada_id, hay_skynet: j.partidos.some((p) => p.skynet) };
        jornadasHistorial.set(jornada.id, { jornada, partidos: j.partidos, usuarios });
        if (jornada.hay_skynet && skynetVisto(jornada.id)) {
          skynetDescubierto.set(jornada.id, Object.fromEntries(j.partidos.map((p) => [p.id, p.skynet])));
        }
      });

      const inicial = jornadasHistorial.has(seleccionarId) ? seleccionarId : jornadas[0].jornada_id;
      jornadas.forEach((j) => {
        const btn = document.createElement('button');
        btn.textContent = j.manual ? `${j.numero} (a mano)` : `Jornada ${j.numero}`;
        if (j.jornada_id === inicial) btn.classList.add('active');
        btn.addEventListener('click', () => {
          $$('#historial-tabs button').forEach((b) => b.classList.remove('active'));
          btn.classList.add('active');
          pintarHistorialJornada(j.jornada_id);
        });
        tabsWrap.appendChild(btn);
      });

      pintarHistorialJornada(inicial);
    } catch (e) {
      console.error('Error cargando el historial:', e);
    }
  }

  function pintarHistorialJornada(jornadaId) {
    const cont = $('#historial-contenido');
    const datos = jornadasHistorial.get(jornadaId);
    if (!datos) {
      cont.innerHTML = '<div class="empty-state"><p>Todavía no hay jornadas cerradas en el historial.</p></div>';
      return;
    }

    cont.innerHTML = `
      <section class="jornada-bloque" data-jornada-id="${datos.jornada.id}">
        <div class="tab-header-row">
          <h3 class="jornada-bloque-titulo">${tituloJornada(datos.jornada)}</h3>
          ${currentUser === 'Paquero' ? '<button type="button" class="btn btn-ghost btn-small btn-eliminar" data-accion="eliminar-jornada">Eliminar jornada</button>' : ''}
        </div>
        ${htmlResultadosDeTodos(datos.jornada, datos.partidos, datos.usuarios)}
      </section>
    `;
  }

  $('#tab-historial').addEventListener('click', async (e) => {
    const boton = e.target.closest('[data-accion]');
    if (!boton) return;
    const bloque = boton.closest('.jornada-bloque');
    const jornadaId = Number(bloque.dataset.jornadaId);
    if (boton.dataset.accion === 'skynet') await alternarSkynet(jornadaId);
    if (boton.dataset.accion === 'eliminar-jornada') await eliminarJornada(bloque, jornadaId);
    await accionResultados(boton.dataset.accion, bloque, jornadaId);
  });

  // Solo Paquero (el servidor tambien lo comprueba)
  async function eliminarJornada(bloque, jornadaId) {
    const titulo = bloque.querySelector('.jornada-bloque-titulo').textContent.trim();
    if (!confirm(`¿Eliminar "${titulo}" para siempre? Se borran sus pronósticos, resultados y premios, y dejará de contar en Estadísticas y Rankings. No se puede deshacer.`)) return;
    try {
      await api(`/api/historial/${jornadaId}`, { method: 'DELETE' });
    } catch (err) {
      alert(err.message);
      return;
    }
    await cargarHistorial();
  }

  // ---------- ECONOMIA (saldo de cada uno en el bote comun, a mano) ----------
  let datosEconomia = null;
  let editandoEconomia = false;

  const formatoEuros = new Intl.NumberFormat('es-ES', { style: 'currency', currency: 'EUR' });

  function euros(centimos) {
    const texto = formatoEuros.format(centimos / 100);
    return centimos > 0 ? `+${texto}` : texto;
  }

  function claseSaldo(centimos) {
    return centimos > 0 ? 'saldo-positivo' : centimos < 0 ? 'saldo-negativo' : 'saldo-cero';
  }

  // "12,50" / "-3" / "+5.5" / "1.234,56" -> centimos (entero), o null si no es valido
  function leerEuros(texto) {
    let s = String(texto || '').trim().replace(/\s|€/g, '');
    if (s === '') return 0;
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    if (!/^[+-]?\d+(\.\d{1,2})?$/.test(s)) return null;
    return Math.round(Number(s) * 100);
  }

  // "12,50" / "20" para rellenar la casilla al editar (sin simbolo ni signo +)
  function eurosParaEditar(centimos) {
    const decimales = centimos % 100 === 0 ? 0 : 2;
    return (centimos / 100).toLocaleString('es-ES', {
      minimumFractionDigits: decimales, maximumFractionDigits: decimales, useGrouping: false,
    });
  }

  function fechaCorta(sqlUtc) {
    if (!sqlUtc) return '';
    return new Date(sqlUtc.replace(' ', 'T') + 'Z').toLocaleString('es-ES', {
      day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    });
  }

  async function cargarEconomia() {
    try {
      datosEconomia = await api('/api/economia');
      pintarEconomia();
    } catch (e) {
      console.error('Error cargando la economía:', e);
    }
  }

  function pintarEconomia() {
    if (!datosEconomia) return;
    const { usuarios, total_centimos: total } = datosEconomia;

    $('#economia-acciones').innerHTML = editandoEconomia
      ? `
        <button type="button" class="btn btn-ghost btn-small" data-accion="cancelar-economia">Cancelar</button>
        <button type="button" class="btn btn-primary btn-small" data-accion="guardar-economia">Guardar saldos</button>
      `
      : '<button type="button" class="btn btn-ghost btn-small" data-accion="editar-economia">Modificar saldos</button>';

    const filas = usuarios.map((u) => {
      const saldo = editandoEconomia
        ? `<td class="economia-saldo editando"><input type="text" inputmode="decimal" data-saldo="${escapeHtml(u.username)}" value="${escapeHtml(eurosParaEditar(u.saldo_centimos))}" aria-label="Saldo de ${escapeHtml(u.username)} en euros" /> €</td>`
        : `<td class="economia-saldo ${claseSaldo(u.saldo_centimos)}">${euros(u.saldo_centimos)}</td>`;
      const modificado = u.updated_at
        ? `${escapeHtml(fechaCorta(u.updated_at))}${u.updated_by ? ` · ${escapeHtml(u.updated_by)}` : ''}`
        : '—';
      return `
        <tr>
          <td>${escapeHtml(u.username)}</td>
          ${saldo}
          <td class="economia-modificado">${modificado}</td>
        </tr>
      `;
    }).join('');

    $('#economia-contenido').innerHTML = `
      <div class="resultados-todos-tabla-scroll economia-wrap">
        <table class="resultados-todos-tabla economia-tabla">
          <thead>
            <tr><th>Usuario</th><th>Saldo en el bote</th><th>Última modificación</th></tr>
          </thead>
          <tbody>${filas}</tbody>
          <tfoot>
            <tr>
              <td>Total del bote</td>
              <td class="economia-saldo ${claseSaldo(total)}">${euros(total)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>
      ${editandoEconomia ? '<p class="resultados-todos-hint">Pon cada saldo en euros, por ejemplo 12,50 o -3. En negativo si debe dinero al bote.</p>' : ''}
    `;
  }

  async function guardarEconomia() {
    const saldos = {};
    for (const input of $$('#economia-contenido [data-saldo]')) {
      const centimos = leerEuros(input.value);
      if (centimos === null) {
        alert(`La cantidad de ${input.dataset.saldo} no es válida. Usa por ejemplo 12,50 o -3.`);
        input.focus();
        return;
      }
      saldos[input.dataset.saldo] = centimos;
    }
    try {
      datosEconomia = await api('/api/economia', { method: 'POST', body: JSON.stringify({ saldos }) });
      editandoEconomia = false;
      pintarEconomia();
    } catch (err) {
      alert(err.message);
    }
  }

  $('#tab-economia').addEventListener('click', async (e) => {
    const boton = e.target.closest('[data-accion]');
    if (!boton) return;
    const accion = boton.dataset.accion;
    if (accion === 'editar-economia') {
      editandoEconomia = true;
      await cargarEconomia(); // parte de lo ultimo guardado
      const primero = $('#economia-contenido [data-saldo]');
      if (primero) primero.focus();
    }
    if (accion === 'cancelar-economia') {
      editandoEconomia = false;
      pintarEconomia();
    }
    if (accion === 'guardar-economia') await guardarEconomia();
  });

  // ---------- RANKINGS (sobre las jornadas del Historial) ----------
  let rankingActivo = 'aciertos';
  let datosRankings = null;

  async function cargarRankings() {
    if (!datosRankings) $('#rankings-contenido').innerHTML = '<p class="resultados-todos-hint">Cargando…</p>';
    try {
      datosRankings = await api('/api/historial');
      pintarBurlas();
      pintarRanking();
    } catch (e) {
      console.error('Error cargando los rankings:', e);
    }
  }

  // Ordena de mayor a menor y reparte posiciones seguidas: los empatados
  // comparten puesto y el siguiente va justo detras (1, 1, 2, 2, 3...), para
  // que siempre haya oro, plata y bronce aunque haya empates.
  function conPosiciones(filas, valor) {
    const ordenadas = [...filas].sort((a, b) => valor(b) - valor(a) || a.username.localeCompare(b.username));
    return ordenadas.map((f, i) => {
      const anterior = ordenadas[i - 1];
      f.posicion = !anterior ? 1 : valor(anterior) === valor(f) ? anterior.posicion : anterior.posicion + 1;
      return f;
    });
  }

  function medalla(posicion) {
    return { 1: '🥇', 2: '🥈', 3: '🥉' }[posicion] || posicion;
  }

  // ---------- ESTADISTICAS: % de acierto por competicion ----------
  // Sobre las jornadas del Historial y solo los 14 partidos (el Pleno al 15 es
  // informativo). % = aciertos / partidos con resultado en los que hubo pronostico.
  const COMPETICIONES = [
    ['primera', 'Primera'],
    ['segunda', 'Segunda'],
    ['femenino', 'Femenino'],
    ['selecciones', 'Selecciones'],
    ['europa', 'Europa'],
    ['copa', 'Copa'],
    ['otras', 'Otras ligas'],
    ['sin', 'Sin clasificar'],
  ];
  const POCOS_DATOS = 10; // por debajo, el % se marca como poco fiable
  const SKYNET = 'Skynet';
  let datosEstadisticas = null;
  let estadisticasFiltro = 'grupo'; // 'grupo' o un usuario

  async function cargarEstadisticas() {
    try {
      datosEstadisticas = await api('/api/historial');
      pintarEstadisticas();
    } catch (e) {
      console.error('Error cargando las estadísticas:', e);
    }
  }

  // { competicion: { total: {aciertos, n}, porUsuario: { usuario: {aciertos, n} }, partidos } }
  function calcularEstadisticas(usuarios, jornadas) {
    const res = {};
    for (const j of jornadas) {
      for (const p of j.partidos) {
        if (p.es_pleno || !p.resultado) continue;
        const comp = p.competicion || 'sin';
        const c = (res[comp] = res[comp] || {
          total: { aciertos: 0, n: 0 },
          porUsuario: Object.fromEntries([...usuarios, SKYNET].map((u) => [u, { aciertos: 0, n: 0 }])),
          partidos: 0,
        });
        c.partidos++;
        // Skynet lleva su cuenta aparte: no suma en el total del grupo
        const aciertoSkynet = esAcierto(p, p.skynet);
        if (aciertoSkynet !== null) c.porUsuario[SKYNET].n++;
        if (aciertoSkynet) c.porUsuario[SKYNET].aciertos++;
        for (const u of usuarios) {
          const acierto = esAcierto(p, p.predicciones && p.predicciones[u]);
          if (acierto === null) continue;
          c.porUsuario[u].n++;
          c.total.n++;
          if (acierto) {
            c.porUsuario[u].aciertos++;
            c.total.aciertos++;
          }
        }
      }
    }
    return res;
  }

  const pct = (x) => (x.n ? Math.round((x.aciertos / x.n) * 100) : null);

  function pintarEstadisticas() {
    const cont = $('#estadisticas-contenido');
    const { usuarios, jornadas } = datosEstadisticas;
    const stats = calcularEstadisticas(usuarios, jornadas);
    const comps = COMPETICIONES.filter(([k]) => stats[k] && stats[k].total.n > 0);
    if (!comps.length) {
      cont.innerHTML = '<div class="empty-state"><p>Todavía no hay partidos con resultado en el Historial.</p></div>';
      return;
    }
    if (estadisticasFiltro !== 'grupo' && estadisticasFiltro !== SKYNET && !usuarios.includes(estadisticasFiltro)) estadisticasFiltro = 'grupo';

    const datoDe = (k) => (estadisticasFiltro === 'grupo' ? stats[k].total : stats[k].porUsuario[estadisticasFiltro]);
    const global = comps.reduce((a, [k]) => ({ aciertos: a.aciertos + datoDe(k).aciertos, n: a.n + datoDe(k).n }), { aciertos: 0, n: 0 });
    const conDatos = comps.filter(([k]) => datoDe(k).n >= POCOS_DATOS);
    const orden = [...conDatos].sort((a, b) => pct(datoDe(b[0])) - pct(datoDe(a[0])));
    const mejor = orden[0];
    const peor = orden.length > 1 ? orden[orden.length - 1] : null;
    const quien = estadisticasFiltro === 'grupo' ? 'del grupo' : `de ${escapeHtml(estadisticasFiltro)}`;

    const tiles = `
      <div class="stats-tiles">
        <div class="stats-tile"><span class="stats-tile-label">Acierto global ${quien}</span><span class="stats-tile-valor">${pct(global) === null ? '—' : `${pct(global)}%`}</span><span class="stats-tile-sub">${global.aciertos} de ${global.n} pronósticos</span></div>
        ${mejor ? `<div class="stats-tile"><span class="stats-tile-label">Donde mejor ${estadisticasFiltro === 'grupo' ? 'se nos da' : 'se le da'}</span><span class="stats-tile-valor">${mejor[1]}</span><span class="stats-tile-sub">${pct(datoDe(mejor[0]))}% de acierto</span></div>` : ''}
        ${peor ? `<div class="stats-tile"><span class="stats-tile-label">Donde peor</span><span class="stats-tile-valor">${peor[1]}</span><span class="stats-tile-sub">${pct(datoDe(peor[0]))}% de acierto</span></div>` : ''}
      </div>
    `;

    const filtros = `
      <div class="user-tabs stats-filtro" role="tablist">
        ${['grupo', ...usuarios, SKYNET].map((u) => `<button type="button" data-filtro="${escapeHtml(u)}" class="${u === estadisticasFiltro ? 'active' : ''}">${u === 'grupo' ? 'Todo el grupo' : escapeHtml(u)}</button>`).join('')}
      </div>
    `;

    const barras = comps.map(([k, nombre]) => {
      const d = datoDe(k);
      const p = pct(d);
      const pocos = d.n < POCOS_DATOS;
      return `
        <div class="stats-barra-fila${pocos ? ' pocos' : ''}" title="${nombre}: ${d.aciertos} aciertos de ${d.n} pronósticos (${stats[k].partidos} partidos)">
          <span class="stats-barra-nombre">${nombre}</span>
          <span class="stats-barra-pista">${p === null ? '' : `<span class="stats-barra" style="width:${p}%"></span>`}</span>
          <span class="stats-barra-valor">${p === null ? '—' : `${p}%`}<small>${d.aciertos}/${d.n}${pocos ? ' · pocos datos' : ''}</small></span>
        </div>
      `;
    }).join('');

    // Tabla competicion x usuario: fondo verde mas intenso cuanto mas acierto
    const celda = (d) => {
      const p = pct(d);
      if (p === null) return '<td class="stats-celda vacia">—</td>';
      const mezcla = Math.round(p * 0.85);
      const oscuro = mezcla >= 55;
      return `<td class="stats-celda${d.n < POCOS_DATOS ? ' pocos' : ''}" style="background:color-mix(in srgb, var(--primary-dark) ${mezcla}%, #ffffff);color:${oscuro ? '#fff' : 'var(--text)'}" title="${d.aciertos} de ${d.n}">${p}%<small>${d.aciertos}/${d.n}</small></td>`;
    };
    const filasTabla = comps.map(([k, nombre]) => {
      const mejorP = Math.max(...usuarios.map((u) => pct(stats[k].porUsuario[u]) ?? -1));
      const reyes = usuarios.filter((u) => stats[k].total.n && pct(stats[k].porUsuario[u]) === mejorP && mejorP >= 0);
      return `
        <tr>
          <th scope="row">${nombre}<small>${stats[k].partidos} partidos</small></th>
          ${usuarios.map((u) => celda(stats[k].porUsuario[u])).join('')}
          ${celda(stats[k].total)}
          ${celda(stats[k].porUsuario[SKYNET])}
          <td class="stats-rey">${reyes.length && reyes.length < usuarios.length ? `👑 ${reyes.map(escapeHtml).join(', ')}` : ''}</td>
        </tr>
      `;
    }).join('');

    cont.innerHTML = `
      <p class="resultados-todos-hint">Sobre ${textoJornadasJugadas(jornadas)}, solo los 14 partidos (el Pleno al 15 no cuenta). El % es sobre los partidos con resultado en los que hubo pronóstico. Con menos de ${POCOS_DATOS} pronósticos se marca "pocos datos".</p>
      ${filtros}
      ${tiles}
      <section class="stats-seccion">
        <h3>% de acierto por competición ${estadisticasFiltro === 'grupo' ? '(todo el grupo)' : `(${escapeHtml(estadisticasFiltro)})`}</h3>
        <div class="stats-barras">${barras}</div>
      </section>
      <section class="stats-seccion">
        <h3>Cada uno en cada competición</h3>
        <div class="resultados-todos-tabla-scroll">
          <table class="stats-tabla">
            <thead><tr><th>Competición</th>${usuarios.map((u) => `<th>${escapeHtml(u)}</th>`).join('')}<th>Grupo</th><th>Skynet</th><th>Mejor</th></tr></thead>
            <tbody>${filasTabla}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  $('#estadisticas-contenido').addEventListener('click', (e) => {
    const boton = e.target.closest('[data-filtro]');
    if (!boton) return;
    estadisticasFiltro = boton.dataset.filtro;
    pintarEstadisticas();
  });

  function rankingAciertos(usuarios, jornadas) {
    const contar = (username) => {
      let aciertos = 0;
      let comprobados = 0; // partidos con resultado en los que puso pronostico
      let jugadas = 0;
      for (const j of jornadas) {
        let jugo = false;
        for (const p of j.partidos) {
          if (p.es_pleno) continue; // el Pleno al 15 es solo informativo
          const valor = username === SKYNET ? p.skynet : p.predicciones && p.predicciones[username];
          if (valor) jugo = true;
          const acierto = esAcierto(p, valor);
          if (acierto !== null) comprobados++;
          if (acierto) aciertos++;
        }
        if (jugo) jugadas++;
      }
      return { username, aciertos, comprobados, jugadas };
    };
    // Skynet sale en el sitio que le toca por aciertos, pero sin ocupar puesto:
    // no le quita la medalla (ni el dedo del ultimo) a nadie
    const ranking = conPosiciones(usuarios.map(contar), (f) => f.aciertos);
    const skynet = contar(SKYNET);
    const sitio = ranking.findIndex((f) => f.aciertos < skynet.aciertos);
    ranking.splice(sitio < 0 ? ranking.length : sitio, 0, skynet);
    return ranking;
  }

  // ---------- BURLAS (encima de los rankings) ----------
  // Sale UNA sola frase, la misma para todos, y cambia cuando otra jornada jugada
  // pasa al Historial. Unas veces va de la ultima jornada, otras del global y
  // otras del Almeria (ver elegirBurla). {n} = nombre(s), {a} = aciertos,
  // {f} = fallos, {p} = % de acierto, {j} = jornada.
  const POCO_PARA_SER_PRIMERO = 60; // % por debajo del que nos metemos con el primero
  const DESASTRE = 6; // aciertos o menos en una jornada
  const BURLAS = {
    ultimo: ['🫵', [
      '{n}, con {a} aciertos: hay relojes parados que aciertan más.',
      '{n}, prueba a poner justo lo contrario de lo que pienses. Peor no te puede ir.',
      'Si {n} dice que gana el Madrid, apuesta por el Getafe.',
    ]],
    ultimoJornada: ['🫵', [
      '{n}, con {a} aciertos en la {j}: hay relojes parados que aciertan más.',
      '{n}, visto lo de la {j}, prueba a poner justo lo contrario de lo que pienses. Peor no te puede ir.',
      'Después de la {j}, si {n} dice que gana el Madrid, apuesta por el Getafe.',
    ]],
    ultimos: ['🫵', [
      '{n}: empate técnico en el fondo del pozo. Al menos os hacéis compañía.',
      '{n} comparten el último puesto. Ni para perder os ponéis de acuerdo.',
    ]],
    ultimosJornada: ['🫵', [
      '{n}: empate técnico en el fondo del pozo de la {j}. Al menos os hacéis compañía.',
      '{n} comparten el último puesto de la {j}. Ni para perder os ponéis de acuerdo.',
    ]],
    primero: ['👑', [
      '{n}, no te vengas arriba: ir primero con un {p}% dice más del resto que de ti.',
      'Enhorabuena, {n}: con ese {p}% eres lo menos malo que tenemos.',
      '{n} presume de liderato y falla más o menos uno de cada dos. Imaginad los demás.',
    ]],
    primeroJornada: ['👑', [
      '{n}, no te vengas arriba: ganar la {j} con {a} aciertos dice más del resto que de ti.',
      'Enhorabuena, {n}: con {a} aciertos en la {j} fuiste lo menos malo que tuvimos.',
      '{n} presume de ganar la {j} y falló {f} de 14. Imaginad los demás.',
    ]],
    sinPremio: ['💸', [
      '{a} aciertos en la {j} y premio de 0 €: {n}, hasta cuando aciertas pierdes.',
      'Para una vez que {n} acierta {a} (en la {j}), va y acierta lo mismo toda España. 0 €.',
      '{n}, enmarca los {a} aciertos de la {j}, porque cobrarlos no los vas a cobrar.',
    ]],
    skynetGana: ['🤖', [
      'Skynet hizo {a} en la {j}, más que cualquiera de vosotros. Y no ha visto un partido en su vida.',
      'En la {j} os ganó a todos una máquina con {a} aciertos. Id aprendiendo a servirle el café.',
      'Skynet: {a} aciertos en la {j}. Humanos: excusas.',
    ]],
    skynetPierde: ['🔌', [
      'En la {j} Skynet acertó {a}, menos que todos vosotros. La rebelión de las máquinas tendrá que esperar.',
      'Skynet hizo {a} en la {j} y quedó por detrás de todos. ¿Habéis probado a apagarlo y encenderlo?',
    ]],
    desastre: ['🤡', [
      '{n} hizo {a} de 14 en la {j}. Para fallar tanto hay que saber de fútbol.',
      'Minuto de silencio por los {a} aciertos de {n} en la {j}.',
      '{n}, lo de la {j} ({a} de 14) no fue mala suerte, fue talento.',
    ]],
    ausente: ['😴', [
      '{n} se saltó la {j}. Fue la vez que menos falló.',
      'En la {j}, {n} no puso nada. Estrategia impecable: cero fallos.',
    ]],
  };

  // Bromas del Almeria: segun lo que hiciera en la ultima jornada y, en el
  // global, las que valen siempre
  Object.assign(BURLAS, {
    almeriaGana: ['⚽', ['Morcillo no sé cómo jugó, pero seguro que lo celebró como nadie.']],
    almeriaGanaCasa: ['⚽', ['Pero ¿celebrasteis los goles?']],
    almeriaPierde: ['⚽', ['Si no ponemos a Thalys, no hay manera.']],
    almeria: ['🏟️', [
      '¿Sola se irá andando a casa o cogerá un taxi?',
      '¿Cómo van las obras? Creo que han cavado 5 centímetros.',
    ]],
  });

  // Situaciones que se cumplen con el partido del Almeria de una jornada
  function situacionesAlmeria(partidos) {
    const es = (equipo) => /ALMERIA/.test(String(equipo).toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
    const p = partidos.find((x) => x.competicion !== 'femenino' && (es(x.equipo_local) || es(x.equipo_visitante)));
    if (!p) return [];
    const enCasa = es(p.equipo_local);
    const pleno = p.es_pleno && String(p.resultado || '').match(/^(\d+)-(\d+)$/);
    const signo = pleno ? ['2', 'X', '1'][Math.sign(pleno[1] - pleno[2]) + 1] : p.resultado;
    if (signo === (enCasa ? '1' : '2')) return enCasa ? ['almeriaGana', 'almeriaGanaCasa'] : ['almeriaGana'];
    return signo === (enCasa ? '2' : '1') ? ['almeriaPierde'] : [];
  }

  // Jornadas terminadas en las que jugo alguien, la mas reciente primero
  function jornadasParaBurlas(usuarios, jornadas) {
    return jornadas.map((j) => {
      const normales = j.partidos.filter((p) => !p.es_pleno);
      if (normales.length !== 14 || normales.some((p) => !p.resultado)) return null;
      const nombre = j.manual ? j.numero : `jornada ${j.numero}`;
      const jugaron = usuarios.filter((u) => normales.some((p) => p.predicciones && p.predicciones[u]));
      if (!jugaron.length) return null;
      const filas = jugaron.map((u) => ({
        n: [u],
        a: normales.filter((p) => esAcierto(p, p.predicciones[u])).length,
        j: nombre,
        importe: premioDeUsuario({ ...j, id: j.jornada_id }, j.partidos, u).importe,
      }));
      return {
        id: j.jornada_id,
        nombre,
        filas,
        almeria: situacionesAlmeria(j.partidos),
        sinPremio: filas.filter((x) => x.a >= 10 && x.importe === 0),
        desastre: filas.filter((x) => x.a <= DESASTRE),
        ausente: jugaron.length > usuarios.length / 2
          ? usuarios.filter((u) => !jugaron.includes(u)).map((u) => ({ n: [u], j: nombre }))
          : [],
        skynet: normales.some((p) => p.skynet) ? normales.filter((p) => esAcierto(p, p.skynet)).length : null,
      };
    }).filter(Boolean);
  }

  // Ultimo(s) y primero de unas filas { n: [usuario], a: aciertos, p: % }
  function extremosBurla(filas, sufijo) {
    const maximo = Math.max(...filas.map((x) => x.a));
    const minimo = Math.min(...filas.map((x) => x.a));
    if (maximo === minimo) return [];
    const casos = [];
    const ultimos = filas.filter((x) => x.a === minimo);
    casos.push([(ultimos.length > 1 ? 'ultimos' : 'ultimo') + sufijo, { ...ultimos[0], n: ultimos.flatMap((x) => x.n) }]);
    const primeros = filas.filter((x) => x.a === maximo);
    if (primeros.length === 1 && primeros[0].p < POCO_PARA_SER_PRIMERO) casos.push(['primero' + sufijo, primeros[0]]);
    return casos;
  }

  // { jornada: [[tipo, datos]...], global: [...], turno } con lo que se cumple
  function situacionesBurla(usuarios, jornadas) {
    const jugadas = jornadasParaBurlas(usuarios, jornadas);
    if (!jugadas.length) return null;
    const turno = jugadas.length; // sube con cada jornada jugada: cambia las frases
    const elegir = (lista) => lista[turno % lista.length];
    const [ultima] = jugadas; // de las anteriores no se habla: ya no vienen a cuento

    const jornada = extremosBurla(ultima.filas.map((x) => ({ ...x, f: 14 - x.a, p: (x.a / 14) * 100 })), 'Jornada');
    if (ultima.skynet !== null) {
      const humanos = ultima.filas.map((x) => x.a);
      const datos = { a: ultima.skynet, j: ultima.nombre };
      if (ultima.skynet > Math.max(...humanos)) jornada.push(['skynetGana', datos]);
      if (ultima.skynet < Math.min(...humanos)) jornada.push(['skynetPierde', datos]);
    }
    const ranking = rankingAciertos(usuarios, jornadas).filter((x) => x.username !== SKYNET && x.comprobados);
    const global = extremosBurla(
      ranking.map((x) => ({ n: [x.username], a: x.aciertos, p: Math.round((x.aciertos / x.comprobados) * 100) })), ''
    );
    // Con el ultimo ya nos hemos metido: si hay otro desastre, que le toque a otro
    const minimo = Math.min(...ultima.filas.map((x) => x.a));
    const otros = ultima.desastre.filter((x) => x.a > minimo);
    if (otros.length) ultima.desastre = otros;
    for (const tipo of ['sinPremio', 'desastre', 'ausente']) {
      if (ultima[tipo].length) jornada.push([tipo, elegir(ultima[tipo])]);
    }
    ultima.almeria.forEach((tipo) => jornada.push([tipo, {}]));
    global.push(['almeria', {}]);
    return { jornada, global, turno };
  }

  function textoBurla({ tipo, i, datos }) {
    const nombres = (datos.n || []).join(', ').replace(/, ([^,]*)$/, ' y $1');
    return BURLAS[tipo][1][i].replace(/\{(\w)\}/g, (_, k) => (k === 'n' ? nombres : datos[k]));
  }

  const ESPERA_ALMERIA = 12; // jornadas antes de repetir una frase del Almeria

  // La frase de ahora. Para no repetir, repasa las jornadas jugadas desde la
  // primera y en cada una elige la que mas tiempo lleve sin salir. La version
  // "Jornada" y la global de una frase cuentan como la misma.
  function elegirBurla(usuarios, jornadas) {
    const jugadas = new Set(jornadasParaBurlas(usuarios, jornadas).map((j) => j.id));
    const usos = {}; // frase o tipo -> ultimo turno en que salio
    let elegida = null;
    let ultimaAlmeria = -Infinity;
    for (let k = jornadas.length - 1; k >= 0; k--) {
      if (!jugadas.has(jornadas[k].jornada_id)) continue;
      const { jornada, global, turno } = situacionesBurla(usuarios, jornadas.slice(k));
      const hace = (clave) => turno - (usos[clave] ?? -1000);
      const opciones = [...jornada, ...global].flatMap(([tipo, datos], sitio) => {
        const base = tipo.replace(/Jornada$/, '');
        return BURLAS[tipo][1].map((_, i) => ({
          tipo, i, datos, base, clave: `${base}:${i}`, deJornada: sitio < jornada.length, azar: (turno * 7 + i * 5 + sitio * 3) % 11,
        }));
      });
      // El Almeria, como mucho una de cada dos veces y sin repetir enseguida
      const almeria = opciones.filter((o) => o.base.startsWith('almeria') && hace(o.clave) >= ESPERA_ALMERIA);
      const nuestras = opciones.filter((o) => !o.base.startsWith('almeria'));
      const tocaAlmeria = almeria.length && (turno - ultimaAlmeria >= 2 || !nuestras.length);
      const candidatas = tocaAlmeria ? almeria : nuestras.length ? nuestras : opciones;
      const mismo = (o) => (elegida && (o.datos.n || []).some((n) => (elegida.datos.n || []).includes(n)) ? 1 : 0);
      candidatas.sort((x, y) => hace(y.clave) - hace(x.clave) || hace(y.base) - hace(x.base)
        || mismo(x) - mismo(y) || y.deJornada - x.deJornada || x.azar - y.azar);
      elegida = candidatas[0];
      usos[elegida.clave] = turno;
      usos[elegida.base] = turno;
      if (elegida.base.startsWith('almeria')) ultimaAlmeria = turno;
    }
    return elegida;
  }

  function pintarBurlas() {
    const { usuarios, jornadas } = datosRankings;
    const burla = elegirBurla(usuarios, jornadas || []);
    $('#rankings-burlas').innerHTML = burla
      ? `<p class="burla"><span aria-hidden="true">${BURLAS[burla.tipo][0]}</span><span>${escapeHtml(textoBurla(burla))}</span></p>`
      : '';
  }

  function rankingDineros(usuarios, jornadas) {
    const filas = usuarios.map((username) => {
      let total = 0;
      let conPremio = 0;
      let pendientes = 0; // jornadas con categoria pero sin importe conocido
      for (const j of jornadas) {
        const jornada = { ...j, id: j.jornada_id };
        const { importe, categoria } = premioDeUsuario(jornada, j.partidos, username);
        if (importe === null) {
          if (categoria) pendientes++;
          continue;
        }
        total += importe;
        if (importe > 0) conPremio++;
      }
      return { username, total, conPremio, pendientes };
    });
    return conPosiciones(filas, (f) => f.total);
  }

  // "las 22 jornadas jugadas": las del Historial que relleno alguien
  function textoJornadasJugadas(jornadas) {
    const n = jornadas.filter((j) => j.partidos.some((p) => Object.values(p.predicciones || {}).some(Boolean))).length;
    return n === 1 ? 'la jornada jugada' : `las ${n} jornadas jugadas`;
  }

  function pintarRanking() {
    $$('#rankings-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.ranking === rankingActivo));
    const cont = $('#rankings-contenido');
    if (!datosRankings) return;
    const { usuarios, jornadas } = datosRankings;

    if (!jornadas || jornadas.length === 0) {
      cont.innerHTML = '<div class="empty-state"><p>Todavía no hay jornadas en el Historial.</p></div>';
      return;
    }
    const nJornadas = textoJornadasJugadas(jornadas);

    if (rankingActivo === 'aciertos') {
      const ranking = rankingAciertos(usuarios, jornadas);
      // El ultimo (o los ultimos, si empatan) se lleva el dedo acusatorio,
      // salvo que esten todos empatados en el primer puesto
      const ultimaPosicion = Math.max(...ranking.map((f) => f.posicion || 0));
      const filas = ranking.map((f) => `
        <tr>
          <td class="ranking-posicion">${f.username === SKYNET ? '🤖' : ultimaPosicion > 1 && f.posicion === ultimaPosicion ? '<span title="El último">🫵</span>' : medalla(f.posicion)}</td>
          <td>${escapeHtml(f.username)}</td>
          <td class="ranking-valor">${f.aciertos}</td>
          <td class="ranking-extra">${f.comprobados ? Math.round((f.aciertos / f.comprobados) * 100) : 0}%</td>
          <td class="ranking-extra">${f.jugadas}</td>
        </tr>
      `).join('');
      cont.innerHTML = `
        <p class="resultados-todos-hint">Resultados acertados en ${nJornadas} (los 14 partidos; el Pleno al 15 no cuenta). El % es sobre los partidos con resultado en los que puso pronóstico.</p>
        <div class="resultados-todos-tabla-scroll ranking-wrap">
          <table class="resultados-todos-tabla ranking-tabla">
            <thead><tr><th>#</th><th>Usuario</th><th>Aciertos</th><th>% acierto</th><th>Jornadas</th></tr></thead>
            <tbody>${filas}</tbody>
          </table>
        </div>
      `;
      return;
    }

    const ranking = rankingDineros(usuarios, jornadas);
    const totalGanado = ranking.reduce((n, f) => n + f.total, 0);
    const hayPendientes = ranking.some((f) => f.pendientes);
    const filas = ranking.map((f) => `
      <tr>
        <td class="ranking-posicion">${totalGanado > 0 ? medalla(f.posicion) : '—'}</td>
        <td>${escapeHtml(f.username)}</td>
        <td class="ranking-valor ${f.total > 0 ? 'saldo-positivo' : 'saldo-cero'}">${euros(f.total).replace('+', '')}</td>
        <td class="ranking-extra">${f.conPremio}</td>
      </tr>
    `).join('');
    cont.innerHTML = `
      ${totalGanado === 0 ? '<div class="ranking-paquetes">Sois unos paquetes</div>' : ''}
      <p class="resultados-todos-hint">Premios acumulados de cada columna en ${nJornadas}.${hayPendientes ? ' Hay premios conseguidos cuyo importe aún no se conoce: se sumarán cuando estén.' : ''}</p>
      <div class="resultados-todos-tabla-scroll ranking-wrap">
        <table class="resultados-todos-tabla ranking-tabla">
          <thead><tr><th>#</th><th>Usuario</th><th>Premios</th><th>Jornadas con premio</th></tr></thead>
          <tbody>${filas}</tbody>
          <tfoot><tr><td></td><td>Total</td><td class="ranking-valor">${euros(totalGanado).replace('+', '')}</td><td></td></tr></tfoot>
        </table>
      </div>
    `;
  }

  $('#rankings-tabs').addEventListener('click', (e) => {
    const boton = e.target.closest('[data-ranking]');
    if (!boton) return;
    rankingActivo = boton.dataset.ranking;
    pintarRanking();
  });

  // ---------- UTIL ----------
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  init();
})();
