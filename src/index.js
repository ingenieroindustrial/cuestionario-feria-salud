// Cuestionario Feria de la Salud — Cloudflare Worker + D1
// Sirve la API en /api/* y deja que Cloudflare sirva los archivos de /public.

const SESION_COLAB_DIAS = 7;
const SESION_ADMIN_HORAS = 12;

class HttpError extends Error {
  constructor(status, codigo, mensaje) { super(mensaje); this.status = status; this.codigo = codigo; }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const ahora = () => new Date().toISOString();
const masMs = (ms) => new Date(Date.now() + ms).toISOString();

function hex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function aleatorioHex(bytes = 16) {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}
async function hashClave(salt, clave) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}:${clave}`)));
}
function igual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
const limpiar = (v) => (v === undefined || v === null ? '' : String(v).trim());
const limpiarDoc = (v) => limpiar(v).replace(/[.,\s-]/g, '');

async function leerJson(req) {
  try { return await req.json(); } catch { throw new HttpError(400, 'JSON_INVALIDO', 'Solicitud inválida'); }
}

async function sesion(req, env, admin = false) {
  const auth = req.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) throw new HttpError(401, 'SESION_INVALIDA', 'Debes iniciar sesión');
  const s = await env.DB.prepare('SELECT * FROM sesiones WHERE token = ? AND expira > ?').bind(token, ahora()).first();
  if (!s) throw new HttpError(401, 'SESION_INVALIDA', 'Tu sesión expiró, ingresa de nuevo');
  if (admin && !s.es_admin) throw new HttpError(403, 'NO_AUTORIZADO', 'No autorizado');
  if (!admin && !s.colaborador_id) throw new HttpError(403, 'NO_AUTORIZADO', 'No autorizado');
  return s;
}

async function config(env) {
  return env.DB.prepare('SELECT * FROM config WHERE id = 1').first();
}

// ---------------------------------------------------------------- colaborador

// Versión del aviso de privacidad. Si cambia el texto de /privacidad.html, súbela: a todos se les vuelve a pedir la autorización.
const AVISO_VERSION = '2026-12-v3';
const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];

// "pedro ramírez" o "PEDRO RAMÍREZ" → "Pedro Ramírez"; respeta lo que la persona escribió con mayúsculas mixtas
function nombrePropio(v) {
  let t = limpiar(v).replace(/\s+/g, ' ');
  if (t === t.toLowerCase() || t === t.toUpperCase()) {
    t = t.toLowerCase().split(' ').map((w, i) => (i > 0 && ['de', 'del', 'la', 'las', 'los', 'y', 'e'].includes(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(' ');
  }
  return t;
}
// Texto corto de catálogo (cargo, servicio, sede): primera letra en mayúscula para no duplicar "urgencias" / "Urgencias"
function textoCatalogo(v) {
  const t = limpiar(v).replace(/\s+/g, ' ');
  if (!t) return '';
  return t === t.toLowerCase() || t === t.toUpperCase() ? t.charAt(0).toUpperCase() + t.slice(1).toLowerCase() : t;
}
// Lista de servicios ya escritos por otros (no son datos personales), para sugerir y no duplicar "urgencias" / "Urgencias"
async function opcionesServicio(env) {
  const r = await env.DB.prepare(
    'SELECT servicio AS v, COUNT(*) AS n FROM colaboradores WHERE servicio IS NOT NULL GROUP BY servicio ORDER BY 2 DESC LIMIT 300'
  ).all();
  return r.results.map((x) => x.v);
}
async function opciones(req, env) {
  return json({ opciones: { servicio: await opcionesServicio(env) }, aviso_version: AVISO_VERSION });
}

// "María Fernanda López Ruiz" → ["María Fernanda", "López Ruiz"] (supuesto colombiano: dos apellidos al final)
function partirNombre(n) {
  const p = limpiar(n).split(/\s+/).filter(Boolean);
  if (p.length <= 1) return [p[0] || '', ''];
  if (p.length === 2) return [p[0], p[1]];
  if (p.length === 3) return [p[0], p.slice(1).join(' ')];
  return [p.slice(0, -2).join(' '), p.slice(-2).join(' ')];
}

function exigirAutorizacion(autorizo, version) {
  if (autorizo !== true) throw new HttpError(400, 'AUTORIZACION', 'Para registrarte necesitamos tu autorización. Marca la casilla para continuar.');
  if (version !== AVISO_VERSION) throw new HttpError(409, 'AVISO_CAMBIO', 'El aviso de privacidad cambió. Recarga la página para leer la versión vigente.');
}

// Ingreso:
//  - Cédula ya registrada → entra a SU mismo ticket (retoma donde iba; lo enviado no se puede repetir). No se crea otro registro.
//  - Cédula nueva → se registra con nombre completo, servicio y autorización de tratamiento de datos.
async function ingresar(req, env) {
  const { documento, nombre, servicio, boleta, autorizo, version } = await leerJson(req);
  const doc = limpiarDoc(documento);
  if (!doc) throw new HttpError(400, 'DATOS:documento', 'Escribe tu número de identificación.');
  if (!/^[0-9A-Za-z]{3,20}$/.test(doc)) throw new HttpError(400, 'DATOS:documento', 'El número de identificación solo puede tener números o letras, entre 3 y 20 caracteres.');
  let c = await env.DB.prepare('SELECT * FROM colaboradores WHERE documento = ?').bind(doc).first();
  if (c) return iniciarSesion(env, c, true);
  if (!limpiar(nombre) && !limpiar(servicio) && !limpiar(boleta)) return json({ requiere: 'datos' });
  const nom = nombrePropio(nombre);
  if (nom.length > 120 || nom.split(' ').length < 2 || !/^[A-Za-zÁÉÍÓÚÜÑáéíóúüñ' .-]+$/.test(nom)) {
    throw new HttpError(400, 'DATOS:nombre', 'Escribe tu nombre completo (nombres y apellidos), solo con letras.');
  }
  const serv = textoCatalogo(servicio);
  if (serv.length < 2 || serv.length > 80) throw new HttpError(400, 'DATOS:servicio', 'Escribe el servicio al que perteneces.');
  const bol = String(boleta ?? '').replace(/[\s.,-]/g, '').toUpperCase();
  if (!/^[0-9A-Z]{1,20}$/.test(bol)) throw new HttpError(400, 'DATOS:boleta', 'Escribe el número de tu boleta, solo números o letras.');
  const usada = await env.DB.prepare('SELECT 1 FROM colaboradores WHERE boleta = ?').bind(bol).first();
  if (usada) throw new HttpError(400, 'DATOS:boleta', 'Esa boleta ya está registrada por otra persona. Revisa el número.');
  exigirAutorizacion(autorizo, version);
  const [nombres, apellidos] = partirNombre(nom);
  const t = ahora();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO colaboradores (documento, nombre, nombres, apellidos, servicio, area, boleta, pin_salt, pin_hash, autorizacion_version, autorizacion_fecha)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', '', ?, ?)`
  ).bind(doc, nom, nombres, apellidos, serv, serv, bol, AVISO_VERSION, t).run();
  c = await env.DB.prepare('SELECT * FROM colaboradores WHERE documento = ?').bind(doc).first();
  await env.DB.prepare('INSERT INTO autorizaciones (colaborador_id, version, aceptada_en, ip, user_agent) VALUES (?, ?, ?, ?, ?)')
    .bind(c.id, AVISO_VERSION, t, req.headers.get('cf-connecting-ip') || null, (req.headers.get('user-agent') || '').slice(0, 250) || null).run();
  return iniciarSesion(env, c);
}

async function iniciarSesion(env, c, yaRegistrado = false) {
  const token = aleatorioHex(24);
  await env.DB.batch([
    env.DB.prepare('UPDATE colaboradores SET ultimo_ingreso = ? WHERE id = ?').bind(ahora(), c.id),
    env.DB.prepare('DELETE FROM sesiones WHERE colaborador_id = ? AND expira < ?').bind(c.id, ahora()),
    env.DB.prepare('INSERT INTO sesiones (token, colaborador_id, es_admin, expira) VALUES (?, ?, 0, ?)')
      .bind(token, c.id, masMs(SESION_COLAB_DIAS * 864e5)),
  ]);
  return json({ token, nombre: c.nombre, nombres: c.nombres || c.nombre.split(' ')[0], ya_registrado: yaRegistrado });
}

async function miCuestionario(req, env) {
  const s = await sesion(req, env);
  const [cfg, colab, temas, preguntas, resp, envios] = await Promise.all([
    config(env),
    env.DB.prepare('SELECT nombre, enviado_en FROM colaboradores WHERE id = ?').bind(s.colaborador_id).first(),
    env.DB.prepare('SELECT id, nombre FROM temas t WHERE EXISTS (SELECT 1 FROM preguntas p WHERE p.tema_id = t.id) ORDER BY orden').all(),
    env.DB.prepare('SELECT id, tema_id, enunciado, opciones FROM preguntas ORDER BY tema_id, orden').all(),
    env.DB.prepare('SELECT pregunta_id, opcion FROM respuestas WHERE colaborador_id = ?').bind(s.colaborador_id).all(),
    env.DB.prepare('SELECT tema_id, enviado_en FROM envios_tema WHERE colaborador_id = ?').bind(s.colaborador_id).all(),
  ]);
  const mias = new Map(resp.results.map((r) => [r.pregunta_id, r.opcion]));
  const enviados = new Map(envios.results.map((e) => [e.tema_id, e.enviado_en]));
  const resultado = enviados.size || colab?.enviado_en ? await calcularResultado(env, s.colaborador_id) : null;
  const resTema = new Map((resultado?.por_tema || []).map((t) => [t.id, t]));
  return json({
    nombre: colab?.nombre,
    enviado_en: colab?.enviado_en || null,
    resultado: colab?.enviado_en ? resultado : null,
    titulo: cfg.titulo,
    inicio: cfg.inicio,
    cierre: cfg.cierre,
    ahora: ahora(),
    temas: temas.results.map((t) => ({
      id: t.id,
      nombre: t.nombre,
      enviado_en: enviados.get(t.id) || null,
      resultado: enviados.has(t.id) ? resTema.get(t.id) : null,
      preguntas: preguntas.results
        .filter((p) => p.tema_id === t.id)
        .map((p) => ({ id: p.id, enunciado: p.enunciado, opciones: JSON.parse(p.opciones), respuesta: mias.get(p.id) ?? null })),
    })),
  });
}

// Resultado del colaborador: % de aciertos y preguntas falladas agrupadas por tema
async function calcularResultado(env, colabId) {
  const [temas, preguntas, resp] = await Promise.all([
    env.DB.prepare('SELECT id, nombre FROM temas t WHERE EXISTS (SELECT 1 FROM preguntas p WHERE p.tema_id = t.id) ORDER BY orden').all(),
    env.DB.prepare('SELECT id, tema_id, enunciado, opciones, correcta FROM preguntas ORDER BY tema_id, orden').all(),
    env.DB.prepare('SELECT pregunta_id, opcion, es_correcta FROM respuestas WHERE colaborador_id = ?').bind(colabId).all(),
  ]);
  const mias = new Map(resp.results.map((r) => [r.pregunta_id, r]));
  let correctas = 0;
  const total = preguntas.results.length;
  const por_tema = temas.results.map((t) => {
    const ps = preguntas.results.filter((p) => p.tema_id === t.id);
    const falladas = [];
    let ok = 0;
    for (const p of ps) {
      const r = mias.get(p.id);
      const opciones = JSON.parse(p.opciones);
      if (r && r.es_correcta) { ok++; continue; }
      falladas.push({ enunciado: p.enunciado, tu_respuesta: r ? opciones[r.opcion] ?? null : null, correcta: opciones[p.correcta] });
    }
    correctas += ok;
    return { id: t.id, nombre: t.nombre, correctas: ok, total: ps.length, falladas };
  });
  return { correctas, total, porcentaje: total ? Math.round((100 * correctas) / total) : 0, por_tema };
}

async function enviarCuestionario(req, env) {
  const s = await sesion(req, env);
  const c = await env.DB.prepare('SELECT enviado_en FROM colaboradores WHERE id = ?').bind(s.colaborador_id).first();
  if (!c.enviado_en) {
    const cfg = await config(env);
    const t = ahora();
    if (t < cfg.inicio) throw new HttpError(403, 'NO_HA_INICIADO', 'El cuestionario todavía no ha abierto');
    if (t > cfg.cierre) throw new HttpError(403, 'CERRADO', 'El plazo para responder ya terminó');
    const { total } = await env.DB.prepare('SELECT COUNT(*) AS total FROM preguntas').first();
    const { hechas } = await env.DB.prepare('SELECT COUNT(*) AS hechas FROM respuestas WHERE colaborador_id = ?').bind(s.colaborador_id).first();
    if (!total) throw new HttpError(400, 'TEMA_INVALIDO', 'Este tema todavía no tiene preguntas.');
    if (hechas < total) throw new HttpError(400, 'INCOMPLETO', `Te faltan ${total - hechas} preguntas por responder antes de enviar.`);
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO envios_tema (colaborador_id, tema_id, enviado_en) SELECT ?, id, ? FROM temas').bind(s.colaborador_id, t),
      env.DB.prepare('UPDATE colaboradores SET enviado_en = ? WHERE id = ? AND enviado_en IS NULL').bind(t, s.colaborador_id),
    ]);
  }
  return json({ ok: true, resultado: await calcularResultado(env, s.colaborador_id) });
}

// Envía un solo tema: queda bloqueado y el colaborador ve sus aciertos. Al enviar el último, queda enviado todo el cuestionario.
async function enviarTema(req, env) {
  const s = await sesion(req, env);
  const { tema_id } = await leerJson(req);
  const tid = Number(tema_id);
  const tema = await env.DB.prepare('SELECT id FROM temas WHERE id = ?').bind(tid).first();
  if (!tema) throw new HttpError(400, 'TEMA_INVALIDO', 'Tema inválido');
  const ya = await env.DB.prepare('SELECT 1 FROM envios_tema WHERE colaborador_id = ? AND tema_id = ?').bind(s.colaborador_id, tid).first();
  const t = ahora();
  if (!ya) {
    const cfg = await config(env);
    if (t < cfg.inicio) throw new HttpError(403, 'NO_HA_INICIADO', 'El cuestionario todavía no ha abierto');
    if (t > cfg.cierre) throw new HttpError(403, 'CERRADO', 'El plazo para responder ya terminó');
    const { total, hechas } = await env.DB.prepare(
      `SELECT COUNT(*) AS total, COUNT(r.pregunta_id) AS hechas FROM preguntas p
       LEFT JOIN respuestas r ON r.pregunta_id = p.id AND r.colaborador_id = ? WHERE p.tema_id = ?`
    ).bind(s.colaborador_id, tid).first();
    if (!total) throw new HttpError(400, 'TEMA_INVALIDO', 'Este tema todavía no tiene preguntas.');
    if (hechas < total) throw new HttpError(400, 'INCOMPLETO', `Te faltan ${total - hechas} preguntas de este tema antes de enviarlo.`);
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO envios_tema (colaborador_id, tema_id, enviado_en) VALUES (?, ?, ?)').bind(s.colaborador_id, tid, t),
      // Si con este quedan enviados todos los temas, el cuestionario completo queda enviado
      env.DB.prepare(
        `UPDATE colaboradores SET enviado_en = ? WHERE id = ? AND enviado_en IS NULL
         AND (SELECT COUNT(*) FROM envios_tema WHERE colaborador_id = ?) >= (SELECT COUNT(*) FROM temas t WHERE EXISTS (SELECT 1 FROM preguntas p WHERE p.tema_id = t.id))`
      ).bind(t, s.colaborador_id, s.colaborador_id),
    ]);
  }
  const res = await calcularResultado(env, s.colaborador_id);
  const c = await env.DB.prepare('SELECT enviado_en FROM colaboradores WHERE id = ?').bind(s.colaborador_id).first();
  return json({ ok: true, tema: res.por_tema.find((x) => x.id === tid), completo: !!c.enviado_en, resultado: c.enviado_en ? res : null });
}

async function guardarRespuesta(req, env) {
  const s = await sesion(req, env);
  const { pregunta_id, opcion } = await leerJson(req);
  const cfg = await config(env);
  const t = ahora();
  if (t < cfg.inicio) throw new HttpError(403, 'NO_HA_INICIADO', 'El cuestionario todavía no ha abierto');
  if (t > cfg.cierre) throw new HttpError(403, 'CERRADO', 'El plazo para responder ya terminó');
  const yo = await env.DB.prepare('SELECT enviado_en FROM colaboradores WHERE id = ?').bind(s.colaborador_id).first();
  if (yo?.enviado_en) throw new HttpError(403, 'ENVIADO', 'Ya enviaste tu cuestionario. Las respuestas no se pueden cambiar.');
  const p = await env.DB.prepare('SELECT id, tema_id, opciones, correcta FROM preguntas WHERE id = ?').bind(Number(pregunta_id)).first();
  if (!p) throw new HttpError(400, 'PREGUNTA_INVALIDA', 'Pregunta inválida');
  const env_t = await env.DB.prepare('SELECT 1 FROM envios_tema WHERE colaborador_id = ? AND tema_id = ?').bind(s.colaborador_id, p.tema_id).first();
  if (env_t) throw new HttpError(403, 'TEMA_ENVIADO', 'Ya enviaste este tema. Sus respuestas no se pueden cambiar.');
  const n = JSON.parse(p.opciones).length;
  const o = Number(opcion);
  if (!Number.isInteger(o) || o < 0 || o >= n) throw new HttpError(400, 'OPCION_INVALIDA', 'Opción inválida');
  await env.DB.prepare(
    `INSERT INTO respuestas (colaborador_id, pregunta_id, opcion, es_correcta, respondida) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (colaborador_id, pregunta_id) DO UPDATE SET opcion = excluded.opcion, es_correcta = excluded.es_correcta, respondida = excluded.respondida`
  ).bind(s.colaborador_id, p.id, o, o === p.correcta ? 1 : 0, t).run();
  return json({ ok: true, guardado: t });
}

async function salir(req, env) {
  const auth = req.headers.get('authorization') || '';
  if (auth.startsWith('Bearer ')) await env.DB.prepare('DELETE FROM sesiones WHERE token = ?').bind(auth.slice(7)).run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- administrador

async function adminIngresar(req, env) {
  const { clave } = await leerJson(req);
  const cfg = await config(env);
  const h = await hashClave(cfg.admin_salt, limpiar(clave));
  if (!igual(h, cfg.admin_hash)) {
    await new Promise((r) => setTimeout(r, 800));
    throw new HttpError(401, 'CREDENCIALES', 'Clave incorrecta');
  }
  const token = aleatorioHex(24);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sesiones WHERE es_admin = 1 AND expira < ?').bind(ahora()),
    env.DB.prepare('INSERT INTO sesiones (token, colaborador_id, es_admin, expira) VALUES (?, NULL, 1, ?)').bind(token, masMs(SESION_ADMIN_HORAS * 36e5)),
  ]);
  return json({ token });
}

async function adminReporte(req, env) {
  await sesion(req, env, true);
  // Una fila por colaborador; el avance por tema viene compactado como "tema:respondidas:correctas,..."
  // para que el Worker haga muy poco trabajo aunque haya miles de personas.
  const [cfg, temas, colabs] = await Promise.all([
    config(env),
    env.DB.prepare('SELECT t.id, t.nombre, COUNT(p.id) AS n FROM temas t LEFT JOIN preguntas p ON p.tema_id = t.id GROUP BY t.id ORDER BY t.orden').all(),
    env.DB.prepare(
      `SELECT c.documento AS d, c.nombre AS n, c.area AS a, c.ultimo_ingreso AS i, c.enviado_en AS e,
              c.nombres AS nn, c.apellidos AS ap, c.celular AS cl, c.cargo AS cg, c.servicio AS sv, c.sede AS sd, c.boleta AS bo,
              c.cumple_mes AS cm, c.cumple_dia AS cd, c.datos_actualizados AS da, c.autorizacion_version AS av, c.autorizacion_fecha AS af,
              (SELECT MAX(respondida) FROM respuestas WHERE colaborador_id = c.id) AS u,
              (SELECT GROUP_CONCAT(x, ',') FROM (
                 SELECT p.tema_id || ':' || COUNT(*) || ':' || SUM(r.es_correcta) AS x
                 FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id
                 WHERE r.colaborador_id = c.id GROUP BY p.tema_id)) AS g,
              (SELECT GROUP_CONCAT(tema_id, ',') FROM envios_tema WHERE colaborador_id = c.id) AS s
       FROM colaboradores c ORDER BY c.nombre`
    ).all(),
  ]);
  return json({
    config: { titulo: cfg.titulo, inicio: cfg.inicio, cierre: cfg.cierre, bi_creada: cfg.bi_creada || null, aviso_version: AVISO_VERSION },
    temas: temas.results,
    colaboradores: colabs.results,
  });
}

async function adminPlazo(req, env) {
  await sesion(req, env, true);
  const { inicio, cierre, titulo } = await leerJson(req);
  const i = new Date(inicio), c = new Date(cierre);
  if (isNaN(i) || isNaN(c) || c <= i) throw new HttpError(400, 'FECHAS', 'La fecha de cierre debe ser posterior a la de inicio');
  await env.DB.prepare('UPDATE config SET inicio = ?, cierre = ?, titulo = COALESCE(NULLIF(?, \'\'), titulo) WHERE id = 1')
    .bind(i.toISOString(), c.toISOString(), limpiar(titulo)).run();
  return json({ ok: true });
}

// Carga masiva: [{documento, nombre, area}]. Crea los nuevos y actualiza nombre/área de los existentes.
async function adminCargarColaboradores(req, env) {
  await sesion(req, env, true);
  const { filas } = await leerJson(req);
  if (!Array.isArray(filas) || filas.length === 0) throw new HttpError(400, 'DATOS', 'No llegaron filas');
  if (filas.length > 500) throw new HttpError(400, 'DATOS', 'Máximo 500 filas por envío');
  const stmts = [];
  const vistos = new Set();
  let validas = 0, omitidos = 0;
  for (const f of filas) {
    const doc = limpiarDoc(f.documento);
    const nombre = limpiar(f.nombre);
    const area = limpiar(f.area) || null;
    if (!doc || !nombre || vistos.has(doc)) { omitidos++; continue; }
    vistos.add(doc);
    validas++;
    stmts.push(env.DB.prepare(
      `INSERT INTO colaboradores (documento, nombre, area, servicio, pin_salt, pin_hash) VALUES (?1, ?2, ?3, ?3, '', '')
       ON CONFLICT (documento) DO UPDATE SET nombre = excluded.nombre, area = excluded.area, servicio = excluded.servicio`
    ).bind(doc, nombre, area));
  }
  const antes = (await env.DB.prepare('SELECT COUNT(*) AS n FROM colaboradores').first()).n;
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  const despues = (await env.DB.prepare('SELECT COUNT(*) AS n FROM colaboradores').first()).n;
  const nuevos = despues - antes;
  return json({ nuevos, actualizados: validas - nuevos, omitidos });
}

// Crea o edita un colaborador. Si viene documento_anterior, se edita ese registro (y se puede cambiar el documento).
async function adminGuardarColaborador(req, env) {
  await sesion(req, env, true);
  const { documento_anterior, documento, nombre, area } = await leerJson(req);
  const doc = limpiarDoc(documento);
  const nom = limpiar(nombre);
  const ar = limpiar(area) || null;
  if (!doc) throw new HttpError(400, 'DATOS', 'Escribe el número de documento.');
  if (!/^[0-9A-Za-z]{3,20}$/.test(doc)) throw new HttpError(400, 'DATOS', 'El documento solo puede tener números o letras, entre 3 y 20 caracteres.');
  if (!nom) throw new HttpError(400, 'DATOS', 'Escribe el nombre completo.');
  const anterior = limpiarDoc(documento_anterior);
  const otro = await env.DB.prepare('SELECT documento FROM colaboradores WHERE documento = ?').bind(doc).first();
  if (anterior) {
    if (otro && doc !== anterior) throw new HttpError(409, 'DUPLICADO', `Ya existe otro colaborador con el documento ${doc}.`);
    const r = await env.DB.prepare('UPDATE colaboradores SET documento = ?1, nombre = ?2, area = ?3, servicio = ?3 WHERE documento = ?4').bind(doc, nom, ar, anterior).run();
    if (!r.meta.changes) throw new HttpError(404, 'NO_EXISTE', 'Ese colaborador ya no existe. Actualiza la página.');
    return json({ ok: true, accion: 'editado' });
  }
  if (otro) throw new HttpError(409, 'DUPLICADO', `Ya existe un colaborador con el documento ${doc}.`);
  await env.DB.prepare("INSERT INTO colaboradores (documento, nombre, area, servicio, pin_salt, pin_hash) VALUES (?1, ?2, ?3, ?3, '', '')").bind(doc, nom, ar).run();
  return json({ ok: true, accion: 'creado' });
}

// Todas las respuestas, por páginas, para el Excel: [documento, pregunta_id, opcion, es_correcta]
async function adminRespuestas(req, env) {
  await sesion(req, env, true);
  const desde = Math.max(0, Number(new URL(req.url).searchParams.get('desde')) || 0);
  const LOTE = 4000;
  const r = await env.DB.prepare(
    `SELECT r.rowid AS k, c.documento AS d, r.pregunta_id AS p, r.opcion AS o, r.es_correcta AS ok
     FROM respuestas r JOIN colaboradores c ON c.id = r.colaborador_id WHERE r.rowid > ? ORDER BY r.rowid LIMIT ?`
  ).bind(desde, LOTE).raw();
  const filas = r.map(([k, d, p, o, ok]) => [d, p, o, ok]);
  return json({ filas, siguiente: r.length === LOTE ? r[r.length - 1][0] : null });
}

async function adminReabrir(req, env) {
  await sesion(req, env, true);
  const { documento } = await leerJson(req);
  const doc = limpiarDoc(documento);
  const [r] = await env.DB.batch([
    env.DB.prepare('UPDATE colaboradores SET enviado_en = NULL WHERE documento = ?').bind(doc),
    env.DB.prepare('DELETE FROM envios_tema WHERE colaborador_id = (SELECT id FROM colaboradores WHERE documento = ?)').bind(doc),
  ]);
  if (!r.meta.changes) throw new HttpError(404, 'NO_EXISTE', 'No existe un colaborador con ese documento');
  return json({ ok: true });
}

async function adminEliminarColaborador(req, env) {
  await sesion(req, env, true);
  const { documento } = await leerJson(req);
  const r = await env.DB.prepare('DELETE FROM colaboradores WHERE documento = ?').bind(limpiarDoc(documento)).run();
  if (!r.meta.changes) throw new HttpError(404, 'NO_EXISTE', 'No existe un colaborador con ese documento');
  return json({ ok: true });
}

async function adminCambiarClave(req, env) {
  await sesion(req, env, true);
  const { actual, nueva } = await leerJson(req);
  const cfg = await config(env);
  if (!igual(await hashClave(cfg.admin_salt, limpiar(actual)), cfg.admin_hash)) throw new HttpError(401, 'CREDENCIALES', 'La clave actual no es correcta');
  if (limpiar(nueva).length < 8) throw new HttpError(400, 'DATOS', 'La nueva clave debe tener al menos 8 caracteres');
  const salt = aleatorioHex(16);
  await env.DB.batch([
    env.DB.prepare('UPDATE config SET admin_salt = ?, admin_hash = ? WHERE id = 1').bind(salt, await hashClave(salt, limpiar(nueva))),
    env.DB.prepare('DELETE FROM sesiones WHERE es_admin = 1'),
  ]);
  return json({ ok: true });
}

// Reemplaza todas las preguntas: [{tema, enunciado, opciones:[...], correcta}]
async function adminCargarPreguntas(req, env) {
  await sesion(req, env, true);
  const { preguntas, forzar } = await leerJson(req);
  if (!Array.isArray(preguntas) || preguntas.length === 0) throw new HttpError(400, 'DATOS', 'No llegaron preguntas');
  const nResp = (await env.DB.prepare('SELECT COUNT(*) AS n FROM respuestas').first()).n;
  if (nResp > 0 && !forzar) {
    throw new HttpError(409, 'HAY_RESPUESTAS', `Ya hay ${nResp} respuestas guardadas. Si reemplazas las preguntas se borrarán.`);
  }
  const temas = [];
  const errores = [];
  preguntas.forEach((p, i) => {
    const tema = limpiar(p.tema);
    const opciones = (p.opciones || []).map(limpiar).filter(Boolean);
    const correcta = Number(p.correcta);
    if (!tema || !limpiar(p.enunciado) || opciones.length < 2 || !Number.isInteger(correcta) || correcta < 0 || correcta >= opciones.length) {
      errores.push(i + 2);
    }
    if (tema && !temas.includes(tema)) temas.push(tema);
  });
  if (errores.length) throw new HttpError(400, 'DATOS', `Revisa las filas: ${errores.slice(0, 15).join(', ')}${errores.length > 15 ? '…' : ''}`);
  const stmts = [
    env.DB.prepare('DELETE FROM respuestas'),
    env.DB.prepare('DELETE FROM envios_tema'),
    env.DB.prepare('UPDATE colaboradores SET enviado_en = NULL'),
    env.DB.prepare('DELETE FROM preguntas'),
    env.DB.prepare('DELETE FROM temas'),
  ];
  temas.forEach((t, i) => stmts.push(env.DB.prepare('INSERT INTO temas (id, orden, nombre) VALUES (?, ?, ?)').bind(i + 1, i + 1, t)));
  const orden = new Map();
  for (const p of preguntas) {
    const tid = temas.indexOf(limpiar(p.tema)) + 1;
    const o = (orden.get(tid) || 0) + 1;
    orden.set(tid, o);
    const opciones = p.opciones.map(limpiar).filter(Boolean);
    stmts.push(env.DB.prepare('INSERT INTO preguntas (tema_id, orden, enunciado, opciones, correcta) VALUES (?, ?, ?, ?, ?)')
      .bind(tid, o, limpiar(p.enunciado), JSON.stringify(opciones), Number(p.correcta)));
  }
  await env.DB.batch(stmts);
  return json({ ok: true, temas: temas.length, preguntas: preguntas.length });
}

async function adminPreguntas(req, env) {
  await sesion(req, env, true);
  const [temas, r] = await Promise.all([
    env.DB.prepare(
      `SELECT t.id, t.nombre, (SELECT COUNT(*) FROM envios_tema e WHERE e.tema_id = t.id) AS envios
       FROM temas t ORDER BY t.orden`
    ).all(),
    env.DB.prepare(
      `SELECT p.id, p.tema_id, t.nombre AS tema, p.enunciado, p.opciones, p.correcta,
              (SELECT COUNT(*) FROM respuestas r WHERE r.pregunta_id = p.id) AS respuestas
       FROM preguntas p JOIN temas t ON t.id = p.tema_id ORDER BY t.orden, p.orden`
    ).all(),
  ]);
  return json({ temas: temas.results, preguntas: r.results.map((p) => ({ ...p, opciones: JSON.parse(p.opciones) })) });
}

// Crear o editar una pregunta desde el panel, sin archivos.
// Si cambia la respuesta correcta, se recalifican las respuestas que ya existan.
async function adminGuardarPregunta(req, env) {
  await sesion(req, env, true);
  const { id, tema_id, enunciado, opciones, correcta } = await leerJson(req);
  const enun = limpiar(enunciado);
  const ops = (Array.isArray(opciones) ? opciones : []).map(limpiar).filter(Boolean);
  const ok = Number(correcta);
  if (enun.length < 5 || enun.length > 600) throw new HttpError(400, 'DATOS', 'Escribe la pregunta.');
  if (ops.length < 2 || ops.length > 6) throw new HttpError(400, 'DATOS', 'La pregunta necesita entre 2 y 6 opciones con texto.');
  if (ops.some((o) => o.length > 400)) throw new HttpError(400, 'DATOS', 'Alguna opción es demasiado larga.');
  if (new Set(ops.map((o) => o.toLowerCase())).size !== ops.length) throw new HttpError(400, 'DATOS', 'Hay dos opciones iguales.');
  if (!Number.isInteger(ok) || ok < 0 || ok >= ops.length) throw new HttpError(400, 'DATOS', 'Marca cuál es la respuesta correcta.');
  if (id) {
    const r = await env.DB.batch([
      env.DB.prepare('UPDATE preguntas SET enunciado = ?, opciones = ?, correcta = ? WHERE id = ?').bind(enun, JSON.stringify(ops), ok, Number(id)),
      env.DB.prepare('DELETE FROM respuestas WHERE pregunta_id = ? AND opcion >= ?').bind(Number(id), ops.length),
      env.DB.prepare('UPDATE respuestas SET es_correcta = (opcion = ?) WHERE pregunta_id = ?').bind(ok, Number(id)),
    ]);
    if (!r[0].meta.changes) throw new HttpError(404, 'NO_EXISTE', 'Esa pregunta ya no existe. Recarga la página.');
    return json({ ok: true, accion: 'editada' });
  }
  const t = await env.DB.prepare('SELECT id FROM temas WHERE id = ?').bind(Number(tema_id)).first();
  if (!t) throw new HttpError(404, 'NO_EXISTE', 'Ese tema ya no existe. Recarga la página.');
  await env.DB.prepare(
    'INSERT INTO preguntas (tema_id, orden, enunciado, opciones, correcta) VALUES (?1, (SELECT COALESCE(MAX(orden), 0) + 1 FROM preguntas WHERE tema_id = ?1), ?2, ?3, ?4)'
  ).bind(t.id, enun, JSON.stringify(ops), ok).run();
  return json({ ok: true, accion: 'creada' });
}

async function adminEliminarPregunta(req, env) {
  await sesion(req, env, true);
  const { id } = await leerJson(req);
  const r = await env.DB.batch([
    env.DB.prepare('DELETE FROM respuestas WHERE pregunta_id = ?').bind(Number(id)),
    env.DB.prepare('DELETE FROM preguntas WHERE id = ?').bind(Number(id)),
  ]);
  if (!r[1].meta.changes) throw new HttpError(404, 'NO_EXISTE', 'Esa pregunta ya no existe. Recarga la página.');
  return json({ ok: true });
}

// Crear un tema nuevo o cambiarle el nombre
async function adminGuardarTema(req, env) {
  await sesion(req, env, true);
  const { id, nombre } = await leerJson(req);
  const nom = limpiar(nombre).replace(/\s+/g, ' ');
  if (nom.length < 2 || nom.length > 80) throw new HttpError(400, 'DATOS', 'Escribe el nombre del tema.');
  const igual = await env.DB.prepare('SELECT id FROM temas WHERE lower(nombre) = lower(?) AND id <> ?').bind(nom, Number(id) || 0).first();
  if (igual) throw new HttpError(409, 'DUPLICADO', 'Ya hay un tema con ese nombre.');
  if (id) {
    const r = await env.DB.prepare('UPDATE temas SET nombre = ? WHERE id = ?').bind(nom, Number(id)).run();
    if (!r.meta.changes) throw new HttpError(404, 'NO_EXISTE', 'Ese tema ya no existe. Recarga la página.');
    return json({ ok: true, accion: 'editado' });
  }
  await env.DB.prepare('INSERT INTO temas (orden, nombre) VALUES ((SELECT COALESCE(MAX(orden), 0) + 1 FROM temas), ?)').bind(nom).run();
  return json({ ok: true, accion: 'creado' });
}

// Borra el tema con sus preguntas, respuestas y envíos
async function adminEliminarTema(req, env) {
  await sesion(req, env, true);
  const { id } = await leerJson(req);
  const tid = Number(id);
  const r = await env.DB.batch([
    env.DB.prepare('DELETE FROM respuestas WHERE pregunta_id IN (SELECT id FROM preguntas WHERE tema_id = ?)').bind(tid),
    env.DB.prepare('DELETE FROM envios_tema WHERE tema_id = ?').bind(tid),
    env.DB.prepare('DELETE FROM preguntas WHERE tema_id = ?').bind(tid),
    env.DB.prepare('DELETE FROM temas WHERE id = ?').bind(tid),
  ]);
  if (!r[3].meta.changes) throw new HttpError(404, 'NO_EXISTE', 'Ese tema ya no existe. Recarga la página.');
  return json({ ok: true });
}

// ---------------------------------------------------------------- Power BI (solo lectura)
// GET /api/bi/<tabla>?desde=N  con encabezado  x-clave: <clave de Power BI>
// Respuesta: { tabla, filas: [...], siguiente }  — si "siguiente" no es null, pedir de nuevo con desde=siguiente.
// Nunca expone la configuración, las sesiones ni los hashes.

const BI_LOTE = 5000;
const LETRA = 'ABCDEFGH';
// Fechas en hora de Colombia (UTC-5, sin horario de verano), formato que Power BI reconoce
const horaCol = (iso) => (iso ? new Date(new Date(iso).getTime() - 5 * 36e5).toISOString().slice(0, 19).replace('T', ' ') : null);
const pctBI = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);

// Vista datos_colaboradores (igual a sql/10_vista_datos_colaboradores.sql)
const VISTA_DATOS_SQL = `CREATE VIEW IF NOT EXISTS datos_colaboradores AS
SELECT
  c.documento AS identificacion,
  c.nombres,
  c.apellidos,
  c.celular,
  CASE WHEN c.cumple_mes IS NULL THEN NULL ELSE c.cumple_dia || ' de ' || CASE c.cumple_mes
    WHEN 1 THEN 'enero' WHEN 2 THEN 'febrero' WHEN 3 THEN 'marzo' WHEN 4 THEN 'abril' WHEN 5 THEN 'mayo' WHEN 6 THEN 'junio'
    WHEN 7 THEN 'julio' WHEN 8 THEN 'agosto' WHEN 9 THEN 'septiembre' WHEN 10 THEN 'octubre' WHEN 11 THEN 'noviembre' ELSE 'diciembre' END END AS cumpleanos,
  c.cumple_mes,
  c.cumple_dia,
  c.cargo,
  c.servicio,
  c.sede,
  CASE WHEN c.autorizacion_fecha IS NOT NULL THEN 'Sí' ELSE 'No' END AS autorizo_tratamiento,
  c.autorizacion_version AS version_aviso,
  strftime('%Y-%m-%d %H:%M', c.autorizacion_fecha, '-5 hours') AS fecha_autorizacion,
  strftime('%Y-%m-%d %H:%M', c.datos_actualizados, '-5 hours') AS datos_actualizados
FROM colaboradores c`;

async function resumenPor(env, col, vacio) {
  const r = await env.DB.prepare(
    `SELECT COALESCE(NULLIF(c.${col}, ''), '${vacio}') AS ${col}, COUNT(*) AS colaboradores,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM respuestas WHERE colaborador_id = c.id) THEN 1 ELSE 0 END) AS participaron,
            SUM(CASE WHEN EXISTS (SELECT 1 FROM envios_tema WHERE colaborador_id = c.id) THEN 1 ELSE 0 END) AS enviaron_algun_tema,
            SUM(CASE WHEN c.enviado_en IS NOT NULL THEN 1 ELSE 0 END) AS enviaron_los_10,
            SUM((SELECT COUNT(*) FROM envios_tema WHERE colaborador_id = c.id)) AS temas_enviados,
            SUM((SELECT COUNT(*) FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id JOIN envios_tema e ON e.colaborador_id = r.colaborador_id AND e.tema_id = p.tema_id WHERE r.colaborador_id = c.id)) AS respuestas_enviadas,
            SUM((SELECT COUNT(*) FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id JOIN envios_tema e ON e.colaborador_id = r.colaborador_id AND e.tema_id = p.tema_id WHERE r.colaborador_id = c.id AND r.es_correcta = 1)) AS correctas
     FROM colaboradores c GROUP BY 1 ORDER BY 1`
  ).all();
  return {
    filas: r.results.map((x) => ({
      ...x, porcentaje_participacion: pctBI(x.participaron, x.colaboradores), porcentaje_completaron: pctBI(x.enviaron_los_10, x.colaboradores),
      promedio_temas_enviados: x.colaboradores ? Math.round((10 * x.temas_enviados) / x.colaboradores) / 10 : 0,
      porcentaje_aprobacion: pctBI(x.correctas, x.respuestas_enviadas),
    })),
  };
}

const TABLAS_BI = {
  temas: {
    desc: 'Los temas de la feria',
    async leer(env) {
      const r = await env.DB.prepare(
        'SELECT t.id AS tema_id, t.orden, t.nombre AS tema, (SELECT COUNT(*) FROM preguntas p WHERE p.tema_id = t.id) AS preguntas FROM temas t ORDER BY t.orden'
      ).all();
      return { filas: r.results };
    },
  },
  preguntas: {
    desc: 'Preguntas con sus opciones y la respuesta correcta',
    async leer(env) {
      const r = await env.DB.prepare(
        'SELECT p.id AS pregunta_id, p.tema_id, t.nombre AS tema, t.orden AS tema_orden, p.orden, p.enunciado, p.opciones, p.correcta FROM preguntas p JOIN temas t ON t.id = p.tema_id ORDER BY t.orden, p.orden'
      ).all();
      return {
        filas: r.results.map((p) => {
          const o = JSON.parse(p.opciones);
          return {
            pregunta_id: p.pregunta_id, codigo: `T${p.tema_orden}-P${p.orden}`, tema_id: p.tema_id, tema: p.tema, orden: p.orden, enunciado: p.enunciado,
            opcion_a: o[0] ?? null, opcion_b: o[1] ?? null, opcion_c: o[2] ?? null, opcion_d: o[3] ?? null,
            correcta: LETRA[p.correcta], respuesta_correcta: o[p.correcta] ?? null,
          };
        }),
      };
    },
  },
  colaboradores: {
    desc: 'Colaboradores registrados',
    async leer(env, desde) {
      const r = await env.DB.prepare(
        `SELECT id, documento, nombre, nombres, apellidos, celular, cargo, servicio, sede, boleta, cumple_mes, cumple_dia, area, creado, ultimo_ingreso, enviado_en,
                datos_actualizados, autorizacion_version, autorizacion_fecha FROM colaboradores WHERE id > ? ORDER BY id LIMIT ?`
      ).bind(desde, BI_LOTE).all();
      return {
        filas: r.results.map((c) => ({
          documento: c.documento, nombre: c.nombre, nombres: c.nombres, apellidos: c.apellidos, celular: c.celular,
          cargo: c.cargo, servicio: c.servicio, sede: c.sede, area: c.area, boleta: c.boleta,
          cumpleanos: c.cumple_mes ? `${c.cumple_dia} de ${MESES[c.cumple_mes - 1]}` : null, cumple_mes: c.cumple_mes, cumple_dia: c.cumple_dia,
          datos_al_dia: c.autorizacion_version === AVISO_VERSION && c.datos_actualizados ? 1 : 0,
          datos_actualizados: horaCol(c.datos_actualizados), autorizacion_version: c.autorizacion_version, autorizacion_fecha: horaCol(c.autorizacion_fecha),
          registrado: horaCol(c.creado), ultimo_ingreso: horaCol(c.ultimo_ingreso), envio_todos_los_temas: horaCol(c.enviado_en),
        })),
        siguiente: r.results.length === BI_LOTE ? r.results[r.results.length - 1].id : null,
      };
    },
  },
  respuestas: {
    desc: 'Cada respuesta marcada: una fila por colaborador y pregunta',
    async leer(env, desde) {
      const r = await env.DB.prepare(
        `SELECT r.rowid AS k, c.documento, p.tema_id, r.pregunta_id, r.opcion, r.es_correcta, r.respondida,
                CASE WHEN e.tema_id IS NULL THEN 0 ELSE 1 END AS enviado
         FROM respuestas r JOIN colaboradores c ON c.id = r.colaborador_id JOIN preguntas p ON p.id = r.pregunta_id
         LEFT JOIN envios_tema e ON e.colaborador_id = r.colaborador_id AND e.tema_id = p.tema_id
         WHERE r.rowid > ? ORDER BY r.rowid LIMIT ?`
      ).bind(desde, BI_LOTE).all();
      return {
        filas: r.results.map((x) => ({ documento: x.documento, tema_id: x.tema_id, pregunta_id: x.pregunta_id, opcion: LETRA[x.opcion], es_correcta: x.es_correcta, tema_enviado: x.enviado, respondida: horaCol(x.respondida) })),
        siguiente: r.results.length === BI_LOTE ? r.results[r.results.length - 1].k : null,
      };
    },
  },
  envios_tema: {
    desc: 'Temas enviados: una fila por colaborador y tema enviado',
    async leer(env, desde) {
      const r = await env.DB.prepare(
        `SELECT e.rowid AS k, c.documento, e.tema_id, e.enviado_en FROM envios_tema e JOIN colaboradores c ON c.id = e.colaborador_id
         WHERE e.rowid > ? ORDER BY e.rowid LIMIT ?`
      ).bind(desde, BI_LOTE).all();
      return {
        filas: r.results.map((x) => ({ documento: x.documento, tema_id: x.tema_id, enviado_en: horaCol(x.enviado_en) })),
        siguiente: r.results.length === BI_LOTE ? r.results[r.results.length - 1].k : null,
      };
    },
  },
  resultado_tema: {
    desc: 'Resultado por colaborador y tema (una fila por persona y tema)',
    async leer(env, desde) {
      const COLABS = 500;
      const r = await env.DB.prepare(
        `SELECT c.id AS k, c.documento, c.nombre, c.area, t.id AS tema_id, t.nombre AS tema,
                COUNT(p.id) AS preguntas, COUNT(r.pregunta_id) AS respondidas, COALESCE(SUM(r.es_correcta), 0) AS correctas, e.enviado_en
         FROM (SELECT id, documento, nombre, area FROM colaboradores WHERE id > ? ORDER BY id LIMIT ?) c
         CROSS JOIN temas t
         LEFT JOIN preguntas p ON p.tema_id = t.id
         LEFT JOIN respuestas r ON r.pregunta_id = p.id AND r.colaborador_id = c.id
         LEFT JOIN envios_tema e ON e.colaborador_id = c.id AND e.tema_id = t.id
         GROUP BY c.id, t.id ORDER BY c.id, t.orden`
      ).bind(desde, COLABS).all();
      const ids = new Set(r.results.map((x) => x.k));
      return {
        filas: r.results.map((x) => ({
          documento: x.documento, nombre: x.nombre, area: x.area, tema_id: x.tema_id, tema: x.tema,
          preguntas: x.preguntas, respondidas: x.respondidas, correctas: x.correctas,
          estado: x.enviado_en ? 'Enviado' : x.respondidas === 0 ? 'Sin empezar' : x.respondidas < x.preguntas ? 'Incompleto' : 'Respondido sin enviar',
          enviado: x.enviado_en ? 1 : 0, enviado_en: horaCol(x.enviado_en),
          porcentaje: x.enviado_en ? pctBI(x.correctas, x.preguntas) : null,
        })),
        siguiente: ids.size === COLABS ? r.results[r.results.length - 1].k : null,
      };
    },
  },
  resultado_colaborador: {
    desc: 'Resumen por colaborador con su % de aprobación',
    async leer(env, desde) {
      const LOTE = 2000;
      const [tot, r] = await Promise.all([
        env.DB.prepare('SELECT (SELECT COUNT(*) FROM temas) AS temas, (SELECT COUNT(*) FROM preguntas) AS preguntas').first(),
        env.DB.prepare(
          `SELECT c.id AS k, c.documento, c.nombre, c.area, c.ultimo_ingreso, c.enviado_en,
                  (SELECT COUNT(*) FROM respuestas WHERE colaborador_id = c.id) AS respondidas,
                  (SELECT COUNT(*) FROM envios_tema WHERE colaborador_id = c.id) AS temas_enviados,
                  (SELECT COUNT(*) FROM envios_tema e JOIN preguntas p ON p.tema_id = e.tema_id WHERE e.colaborador_id = c.id) AS preguntas_enviadas,
                  (SELECT COUNT(*) FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id
                     JOIN envios_tema e ON e.colaborador_id = r.colaborador_id AND e.tema_id = p.tema_id
                   WHERE r.colaborador_id = c.id AND r.es_correcta = 1) AS correctas_enviadas,
                  (SELECT MAX(respondida) FROM respuestas WHERE colaborador_id = c.id) AS ultima_respuesta
           FROM colaboradores c WHERE c.id > ? ORDER BY c.id LIMIT ?`
        ).bind(desde, LOTE).all(),
      ]);
      return {
        filas: r.results.map((x) => ({
          documento: x.documento, nombre: x.nombre, area: x.area,
          estado: x.temas_enviados >= tot.temas && tot.temas ? 'Envió todos los temas' : x.temas_enviados > 0 ? 'Envió algunos temas' : x.respondidas === 0 ? 'No ha iniciado' : 'En progreso',
          temas_enviados: x.temas_enviados, temas_total: tot.temas,
          preguntas_respondidas: x.respondidas, preguntas_total: tot.preguntas,
          preguntas_enviadas: x.preguntas_enviadas, correctas_enviadas: x.correctas_enviadas,
          porcentaje_aprobacion: pctBI(x.correctas_enviadas, x.preguntas_enviadas),
          porcentaje_sobre_total: pctBI(x.correctas_enviadas, tot.preguntas) ?? 0,
          ultimo_ingreso: horaCol(x.ultimo_ingreso), ultima_respuesta: horaCol(x.ultima_respuesta), envio_todos_los_temas: horaCol(x.enviado_en),
        })),
        siguiente: r.results.length === LOTE ? r.results[r.results.length - 1].k : null,
      };
    },
  },
  // ----- Estadísticas listas para el tablero final
  resumen_tema: {
    desc: 'Por tema: cuántos lo vieron, lo enviaron, % de aciertos y ranking de más visto',
    async leer(env) {
      const [tot, r] = await Promise.all([
        env.DB.prepare('SELECT COUNT(*) AS n FROM colaboradores').first(),
        env.DB.prepare(
          `SELECT t.id AS tema_id, t.orden, t.nombre AS tema,
                  (SELECT COUNT(*) FROM preguntas WHERE tema_id = t.id) AS preguntas,
                  (SELECT COUNT(DISTINCT r.colaborador_id) FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id WHERE p.tema_id = t.id) AS lo_empezaron,
                  (SELECT COUNT(*) FROM envios_tema WHERE tema_id = t.id) AS lo_enviaron,
                  (SELECT COUNT(*) FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id JOIN envios_tema e ON e.colaborador_id = r.colaborador_id AND e.tema_id = p.tema_id WHERE p.tema_id = t.id) AS respuestas_enviadas,
                  (SELECT COUNT(*) FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id JOIN envios_tema e ON e.colaborador_id = r.colaborador_id AND e.tema_id = p.tema_id WHERE p.tema_id = t.id AND r.es_correcta = 1) AS correctas,
                  (SELECT COUNT(*) FROM (SELECT e.colaborador_id FROM envios_tema e JOIN preguntas p ON p.tema_id = e.tema_id
                      LEFT JOIN respuestas r ON r.colaborador_id = e.colaborador_id AND r.pregunta_id = p.id
                    WHERE e.tema_id = t.id GROUP BY e.colaborador_id HAVING SUM(COALESCE(r.es_correcta, 0)) = COUNT(p.id))) AS perfectos
           FROM temas t ORDER BY t.orden`
        ).all(),
      ]);
      const orden = [...r.results].sort((a, b) => b.lo_enviaron - a.lo_enviaron);
      return {
        filas: r.results.map((x) => ({
          tema_id: x.tema_id, orden: x.orden, tema: x.tema, preguntas: x.preguntas, colaboradores_total: tot.n,
          lo_empezaron: x.lo_empezaron, lo_enviaron: x.lo_enviaron, no_lo_enviaron: tot.n - x.lo_enviaron,
          porcentaje_cobertura: pctBI(x.lo_enviaron, tot.n),
          respuestas_enviadas: x.respuestas_enviadas, correctas: x.correctas, incorrectas: x.respuestas_enviadas - x.correctas,
          porcentaje_aprobacion: pctBI(x.correctas, x.respuestas_enviadas),
          colaboradores_con_todo_correcto: x.perfectos,
          ranking_mas_visto: orden.findIndex((o) => o.tema_id === x.tema_id) + 1,
        })),
      };
    },
  },
  resumen_pregunta: {
    desc: 'Por pregunta: correctas, incorrectas, % de acierto y cuántos eligieron cada opción',
    async leer(env) {
      const [ps, r] = await Promise.all([
        TABLAS_BI.preguntas.leer(env),
        env.DB.prepare(
          `SELECT r.pregunta_id, r.opcion, COUNT(*) AS n,
                  SUM(CASE WHEN e.tema_id IS NULL THEN 0 ELSE 1 END) AS n_env
           FROM respuestas r JOIN preguntas p ON p.id = r.pregunta_id
           LEFT JOIN envios_tema e ON e.colaborador_id = r.colaborador_id AND e.tema_id = p.tema_id
           GROUP BY r.pregunta_id, r.opcion`
        ).all(),
      ]);
      const m = new Map();
      for (const x of r.results) { if (!m.has(x.pregunta_id)) m.set(x.pregunta_id, []); m.get(x.pregunta_id)[x.opcion] = x.n_env; }
      return {
        filas: ps.filas.map((p) => {
          const cnt = m.get(p.pregunta_id) || [];
          const ci = LETRA.indexOf(p.correcta);
          const total = cnt.reduce((a, b) => a + (b || 0), 0), ok = cnt[ci] || 0;
          let peor = null, max = 0;
          cnt.forEach((n, i) => { if (i !== ci && (n || 0) > max) { max = n; peor = LETRA[i]; } });
          return {
            pregunta_id: p.pregunta_id, codigo: p.codigo, tema_id: p.tema_id, tema: p.tema, enunciado: p.enunciado,
            correcta: p.correcta, respuesta_correcta: p.respuesta_correcta,
            respondieron: total, correctas: ok, incorrectas: total - ok, porcentaje_acierto: pctBI(ok, total),
            eligieron_a: cnt[0] || 0, eligieron_b: cnt[1] || 0, eligieron_c: cnt[2] || 0, eligieron_d: cnt[3] || 0,
            error_mas_comun: peor, error_mas_comun_texto: peor ? p['opcion_' + peor.toLowerCase()] : null,
          };
        }),
      };
    },
  },
  resumen_area: {
    desc: 'Por área o servicio: participación y % de aprobación',
    async leer(env) { return resumenPor(env, 'area', 'Sin área'); },
  },
  resumen_sede: {
    desc: 'Por sede: participación y % de aprobación',
    async leer(env) { return resumenPor(env, 'sede', 'Sin sede'); },
  },
  datos_colaboradores: {
    desc: 'Datos actualizados de cada colaborador (la misma tabla datos_colaboradores de D1)',
    async leer(env, desde) {
      const ids = await env.DB.prepare('SELECT id, documento FROM colaboradores WHERE id > ? ORDER BY id LIMIT ?').bind(desde, BI_LOTE).all();
      if (!ids.results.length) return { filas: [], siguiente: null };
      const ultimo = ids.results[ids.results.length - 1].id;
      const consulta = () => env.DB.prepare(
        'SELECT d.* FROM datos_colaboradores d JOIN colaboradores c ON c.documento = d.identificacion WHERE c.id > ? AND c.id <= ? ORDER BY c.id'
      ).bind(desde, ultimo).all();
      let r;
      try { r = await consulta(); } catch (e) {
        if (!/no such table/i.test(String(e.message))) throw e;
        await env.DB.prepare(VISTA_DATOS_SQL).run(); // la vista se crea sola la primera vez si la migración 10 no se corrió
        r = await consulta();
      }
      return { filas: r.results, siguiente: ids.results.length === BI_LOTE ? ultimo : null };
    },
  },
  autorizaciones: {
    desc: 'Autorizaciones de tratamiento de datos otorgadas (prueba)',
    async leer(env, desde) {
      const r = await env.DB.prepare(
        `SELECT a.id, c.documento, a.version, a.aceptada_en FROM autorizaciones a JOIN colaboradores c ON c.id = a.colaborador_id WHERE a.id > ? ORDER BY a.id LIMIT ?`
      ).bind(desde, BI_LOTE).all();
      return {
        filas: r.results.map((x) => ({ documento: x.documento, version_aviso: x.version, aceptada_en: horaCol(x.aceptada_en) })),
        siguiente: r.results.length === BI_LOTE ? r.results[r.results.length - 1].id : null,
      };
    },
  },
  avance_diario: {
    desc: 'Por día (hora Colombia): respuestas, temas enviados y personas activas',
    async leer(env) {
      const dia = (col) => `date(${col}, '-5 hours')`;
      const [a, b] = await Promise.all([
        env.DB.prepare(`SELECT ${dia('respondida')} AS dia, COUNT(*) AS respuestas, COUNT(DISTINCT colaborador_id) AS personas_activas FROM respuestas GROUP BY 1`).all(),
        env.DB.prepare(`SELECT ${dia('enviado_en')} AS dia, COUNT(*) AS temas_enviados, COUNT(DISTINCT colaborador_id) AS personas_que_enviaron FROM envios_tema GROUP BY 1`).all(),
      ]);
      const m = new Map();
      for (const x of a.results) m.set(x.dia, { dia: x.dia, respuestas: x.respuestas, personas_activas: x.personas_activas, temas_enviados: 0, personas_que_enviaron: 0 });
      for (const x of b.results) Object.assign(m.get(x.dia) || m.set(x.dia, { dia: x.dia, respuestas: 0, personas_activas: 0 }).get(x.dia), { temas_enviados: x.temas_enviados, personas_que_enviaron: x.personas_que_enviaron });
      return { filas: [...m.values()].sort((x, y) => (x.dia < y.dia ? -1 : 1)) };
    },
  },
};

async function claveBI(req, env) {
  const url = new URL(req.url);
  const clave = req.headers.get('x-clave') || url.searchParams.get('clave') || '';
  const cfg = await env.DB.prepare('SELECT bi_salt, bi_hash FROM config WHERE id = 1').first();
  if (!cfg?.bi_hash) throw new HttpError(403, 'BI_SIN_CLAVE', 'Primero genera la clave de Power BI en el panel (Configuración).');
  if (!clave || !igual(await hashClave(cfg.bi_salt, clave), cfg.bi_hash)) {
    await new Promise((r) => setTimeout(r, 500));
    throw new HttpError(401, 'BI_CLAVE', 'Clave de Power BI incorrecta');
  }
}

async function biTabla(req, env, nombre) {
  await claveBI(req, env);
  const t = TABLAS_BI[nombre];
  if (!t) throw new HttpError(404, 'NO_ENCONTRADO', `No existe la tabla ${nombre}`);
  const desde = Math.max(0, Number(new URL(req.url).searchParams.get('desde')) || 0);
  const { filas, siguiente = null } = await t.leer(env, desde);
  return json({ tabla: nombre, filas, siguiente });
}

async function biIndice(req, env) {
  await claveBI(req, env);
  return json({ tablas: Object.entries(TABLAS_BI).map(([nombre, t]) => ({ nombre, descripcion: t.desc, ruta: `/api/bi/${nombre}` })) });
}

async function adminGenerarClaveBI(req, env) {
  await sesion(req, env, true);
  const clave = 'bi_' + aleatorioHex(20);
  const salt = aleatorioHex(16);
  const t = ahora();
  await env.DB.prepare('UPDATE config SET bi_salt = ?, bi_hash = ?, bi_creada = ? WHERE id = 1').bind(salt, await hashClave(salt, clave), t).run();
  return json({ clave, creada: t });
}

async function adminQuitarClaveBI(req, env) {
  await sesion(req, env, true);
  await env.DB.prepare('UPDATE config SET bi_salt = NULL, bi_hash = NULL, bi_creada = NULL WHERE id = 1').run();
  return json({ ok: true });
}

// ---------------------------------------------------------------- router

const rutas = {
  'POST /api/ingresar': ingresar,
  'GET /api/opciones': opciones,
  'GET /api/cuestionario': miCuestionario,
  'POST /api/respuesta': guardarRespuesta,
  'POST /api/salir': salir,
  'POST /api/enviar': enviarCuestionario,
  'POST /api/enviar-tema': enviarTema,
  'POST /api/admin/ingresar': adminIngresar,
  'GET /api/admin/reporte': adminReporte,
  'POST /api/admin/plazo': adminPlazo,
  'POST /api/admin/colaboradores': adminCargarColaboradores,
  'POST /api/admin/eliminar-colaborador': adminEliminarColaborador,
  'POST /api/admin/colaborador': adminGuardarColaborador,
  'POST /api/admin/reabrir': adminReabrir,
  'GET /api/admin/respuestas': adminRespuestas,
  'POST /api/admin/clave': adminCambiarClave,
  'GET /api/admin/preguntas': adminPreguntas,
  'POST /api/admin/preguntas': adminCargarPreguntas,
  'POST /api/admin/pregunta': adminGuardarPregunta,
  'POST /api/admin/eliminar-pregunta': adminEliminarPregunta,
  'POST /api/admin/tema': adminGuardarTema,
  'POST /api/admin/eliminar-tema': adminEliminarTema,
  'POST /api/admin/clave-bi': adminGenerarClaveBI,
  'POST /api/admin/quitar-clave-bi': adminQuitarClaveBI,
  'GET /api/bi': biIndice,
};

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    let h = rutas[`${req.method} ${url.pathname}`];
    const bi = req.method === 'GET' && url.pathname.match(/^\/api\/bi\/([a-z_]+)$/);
    if (!h && bi) h = (r, e) => biTabla(r, e, bi[1]);
    if (!h) return json({ error: 'NO_ENCONTRADO', mensaje: 'Ruta no encontrada' }, 404);
    try {
      return await h(req, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.codigo, mensaje: e.message }, e.status);
      console.error(e);
      return json({ error: 'ERROR', mensaje: 'Ocurrió un error, intenta de nuevo' }, 500);
    }
  },
};
