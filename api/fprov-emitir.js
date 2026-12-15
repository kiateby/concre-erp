// ══════════════════════════════════════════════════════════════════════════════
// /api/fprov-emitir — Facturas de Proveedores · Etapa C
//
// Convierte una factura de régimen simplificado ya escaneada y revisada en una
// FACTURA DE COMPRA (FEC, TipoDoc 8) y la mete en la cola de Facturación. No hay
// motor nuevo: lo demás (armar el JSON, hablar con GTI, consultar a Hacienda,
// bajar XML y PDF) lo hacen api/_gti_payload.js y api/gti-procesar.js, igual
// que con una FEC hecha a mano desde la pestaña de Facturación.
//
//   POST /api/fprov-emitir  {id: '<fprov_simplificado.id>'}
//
// Quién emite en GTI (decisión de Kia, 30-nov-2026):
//   · si quien escaneó tiene su propio usuario de GTI → emite con ese;
//   · si no lo tiene → emite el usuario por defecto de la empresa (fprov_config:
//     emisor_defecto_id, «Gey»), y en la lista y el reporte aparece «Gey (Ana)»;
//   · si tampoco ese puede → NO se emite con otro: queda en «Por validar» con el
//     motivo, para que se corrija en Vercel y se pulse de nuevo.
//
// La fecha de la FEC es la de la factura del proveedor (decisión de Kia). Si es
// vieja, Hacienda puede rechazarla por extemporánea: el ERP avisa antes.
//
// Sin secretos aquí: las credenciales de GTI se leen en gti-procesar.
// ══════════════════════════════════════════════════════════════════════════════
const G = require('./_gti');
const S = require('./_sesion');

const HACIENDA_TC = 'https://api.hacienda.go.cr/indicadores/tc/dolar';
const ESTADOS_EDITABLES = ['Por validar', 'Rechazada', 'Error'];
const SB_URL = () => process.env.SUPABASE_URL || '';
const SB_KEY = () => process.env.SUPABASE_SERVICE_KEY || '';

// ── Utilidades puras (se prueban solas) ─────────────────────────────────────
const txt = (v, n) => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return n ? s.slice(0, n) : s; };
const solo = (v) => String(v == null ? '' : v).replace(/\D/g, '');
const hoyCR = () => new Date(Date.now() - 6 * 3600000).toISOString().slice(0, 10);
const dmy = (iso) => String(iso || '').slice(0, 10).split('-').reverse().join('/');

// Actividad económica: Hacienda la entrega como «4390.0», «5221.9» o «561001». GTI la
// quiere con el decimal y el motor le agrega «.0» cuando no lo trae. Por eso:
//   · «4390.0» → «4390» (el motor lo devuelve a «4390.0», como siempre);
//   · «5221.9» → «5221.9»: el decimal distinto de cero es parte del código y se conserva.
//     Antes se cortaba y se enviaba «5221.0», que Hacienda no reconoce para ese proveedor
//     («código de actividad económica del receptor inválido»; peajes de Autopistas del Sol, 15-dic-2026).
function actividadLimpia(a) {
  const t = String(a == null ? '' : a).trim();
  const m = t.match(/^(\d+)\.(\d+)$/);
  if (m) return /[1-9]/.test(m[2]) ? m[1] + '.' + m[2] : m[1];
  return solo(t.split('.')[0]);
}

// 9 dígitos = física, 10 = jurídica, 11-12 = DIMEX (el simplificado casi siempre es física)
function tipoIdent(dig) {
  if (dig.length === 9) return 1;
  if (dig.length === 10) return 2;
  if (dig.length === 11 || dig.length === 12) return 3;
  return 0;
}

function cap(s) { s = txt(s); return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

// Todo lo que le falta a la factura para poder emitirse, en palabras.
function faltas(r) {
  const f = [];
  const ced = solo(r.proveedor_cedula);
  if (!tipoIdent(ced)) f.push('la cédula del proveedor (9 a 12 dígitos)');
  if (!txt(r.proveedor_nombre)) f.push('el nombre del proveedor tal como está registrado en Hacienda (consulte la cédula)');
  if (!actividadLimpia(r.actividad_economica)) f.push('la actividad económica del proveedor (Hacienda la exige en la factura de compra)');
  if (!txt(r.consecutivo)) f.push('el número de la factura del proveedor');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.fecha_factura || '').slice(0, 10))) f.push('la fecha de la factura');
  if (!(Number(r.monto_total) > 0)) f.push('el monto');
  if (!/^\d{13}$/.test(txt(r.cabys))) f.push('el CABYS (13 dígitos)');
  if (r.moneda !== 'CRC' && r.moneda !== 'USD') f.push('la moneda');
  return f;
}

// Descripción de la línea: lo que se compró, no el nombre del proveedor.
function descripcionLinea(r, categorias) {
  const g = r.lectura_ia && r.lectura_ia.campos && r.lectura_ia.campos.gasto;
  const d = txt(g && g.descripcion, 150);
  if (d) return cap(d);
  const c = (Array.isArray(categorias) ? categorias : []).filter((x) => x && x.id === r.categoria)[0];
  if (c && txt(c.nombre)) return txt(c.nombre, 150);
  if (txt(r.cabys_descripcion)) return cap(txt(r.cabys_descripcion, 150));
  return 'Compra a ' + txt(r.proveedor_nombre, 100);
}

// Motivo de la referencia (RazonNota, hasta 200): qué documento del proveedor respalda la compra
function razon(r) {
  const com = txt(r.proveedor_nombre_comercial);
  let t = 'Factura N° ' + txt(r.consecutivo, 30) + ' de ' + txt(r.proveedor_nombre, 60)
    + (com && com.toLowerCase() !== txt(r.proveedor_nombre).toLowerCase() ? ' (' + com.slice(0, 40) + ')' : '')
    + ', régimen simplificado, del ' + dmy(r.fecha_factura);
  return t.slice(0, 200);
}

function haySobrePlazo(fecha) {
  const hoy = hoyCR(), f = String(fecha || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f) || f >= hoy) return 0;
  return Math.round((Date.parse(hoy) - Date.parse(f)) / 86400000);
}

// Quién emite. env se pasa para poder probarlo.
function tieneUsuarioGTI(empresaId, usuarioId, env) {
  const v = G.variablesDeUsuario(empresaId, usuarioId);
  return !!(v && env[v.usuario] && env[v.clave]);
}

function elegirEmisor(o) {
  // o: {empresaId, usuarioId, usuarioNombre, defId, defNombre, env, simulador}
  if (o.simulador || tieneUsuarioGTI(o.empresaId, o.usuarioId, o.env)) {
    return { tipo: 'propio', id: o.usuarioId, nombre: o.usuarioNombre || o.usuarioId };
  }
  const def = txt(o.defId);
  if (!def) return { tipo: null, error: 'Esta persona no tiene usuario de GTI y no hay un usuario por defecto configurado para emitir (fprov_config.emisor_defecto_id).' };
  if (tieneUsuarioGTI(o.empresaId, def, o.env)) {
    return { tipo: 'gey', id: def, nombre: txt(o.defNombre) || def };
  }
  const v = G.variablesDeUsuario(o.empresaId, def);
  return { tipo: null, error: (txt(o.defNombre) || def) + ' no tiene usuario de GTI configurado para esta empresa'
    + (v ? ' (faltan en Vercel las variables ' + v.usuario + ' y ' + v.clave + ')' : '') + '. La factura queda en «Por validar»; corrija y vuelva a pulsar «Validar y emitir».' };
}

// ── Acceso a Supabase que no está en _gti.js ────────────────────────────────
async function sbRpc(nombre, args) {
  const r = await fetch(SB_URL() + '/rest/v1/rpc/' + nombre, {
    method: 'POST',
    headers: { apikey: SB_KEY(), Authorization: 'Bearer ' + SB_KEY(), 'Content-Type': 'application/json' },
    body: JSON.stringify(args || {}),
  });
  const t = await r.text();
  if (!r.ok) throw new Error('supabase rpc ' + nombre + ' ' + r.status + ': ' + t.slice(0, 200));
  try { return t ? JSON.parse(t) : null; } catch (e) { return t; }
}

async function tipoCambioVenta() {
  const r = await fetch(HACIENDA_TC, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error('Hacienda no entregó el tipo de cambio (' + r.status + ')');
  const j = await r.json();
  const v = Number(j && j.venta && j.venta.valor);
  if (!(v > 0)) throw new Error('Hacienda no entregó un tipo de cambio válido');
  return v;
}

const evento = (empresa, id, tipo, detalle, uid, nombre) => G.sbInsert('fprov_eventos', [{
  empresa_id: empresa, tabla: 'fprov_simplificado', registro_id: id, tipo, detalle: String(detalle || '').slice(0, 400),
  usuario_id: uid || 'sistema', usuario_nombre: nombre || 'Sistema',
}]).catch(() => {});

// ── Emitir ──────────────────────────────────────────────────────────────────
async function emitir(ses, id, o) {
  o = o || {};
  const env = o.env || process.env;
  const uid = ses.erp_uid, esSuper = ses.erp_rol === 'superadmin';
  const aviso = (error, extra) => Object.assign({ ok: false, error }, extra || {});

  if (!/^[\w\-]{6,80}$/.test(String(id || ''))) return aviso('Factura no válida.');
  const r = (await G.sbGet('fprov_simplificado', 'id=eq.' + encodeURIComponent(id) + '&limit=1'))[0];
  if (!r) return aviso('No se encontró la factura.');
  if (r.usuario_id !== uid && !esSuper) return aviso('Solo quien subió la factura, o el superadmin, puede emitirla.');

  if (r.en_papelera) return aviso('Esta factura está en la papelera: se borró como borrador.', { enPapelera: true });
  if (ESTADOS_EDITABLES.indexOf(r.estado) < 0) {
    return aviso(r.estado === 'Aceptada' ? 'Esta factura ya fue aceptada por Hacienda.' : 'Esta factura ya se envió (estado: ' + r.estado + ').', { estado: r.estado, yaEmitida: true });
  }

  const emp = (await G.sbGet('fact_empresas', 'id=eq.' + encodeURIComponent(r.empresa_id) + '&limit=1'))[0];
  if (!emp) return aviso('No se encontró la empresa.');
  if (!emp.activa) return aviso('La empresa ' + (emp.nombre_comercial || emp.id) + ' todavía no está activa en GTI.');

  const falta = faltas(r);
  if (falta.length) return aviso('Falta ' + falta[0] + (falta.length > 1 ? ' y ' + (falta.length - 1) + ' dato(s) más' : '') + '.', { faltas: falta });

  // Quién emite
  const cfg = (await G.sbGet('fprov_config', 'empresa_id=eq.' + encodeURIComponent(r.empresa_id) + '&limit=1'))[0] || {};
  const yo = (await G.sbGet('usuarios', 'id=eq.' + encodeURIComponent(uid) + '&select=id,nombre&limit=1').catch(() => []))[0] || {};
  const nombreSube = r.usuario_nombre || yo.nombre || uid;
  const emisor = elegirEmisor({
    empresaId: r.empresa_id, usuarioId: r.usuario_id || uid, usuarioNombre: nombreSube,
    defId: cfg.emisor_defecto_id, defNombre: cfg.emisor_defecto_nombre, env, simulador: G.SIMULADOR,
  });
  if (!emisor.tipo) {
    await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(id), { emision_error: emisor.error }).catch(() => {});
    return aviso(emisor.error);
  }

  // Dólares: tipo de cambio de venta que publica Hacienda
  let tc = null;
  if (r.moneda === 'USD') {
    try { tc = await (o.tipoCambio || tipoCambioVenta)(); }
    catch (e) { return aviso('No se pudo obtener el tipo de cambio del dólar: ' + e.message + '. Intente de nuevo en unos minutos.'); }
  }

  // Se reserva la factura: solo una persona a la vez puede pasarla a «Pendiente»
  const ahora = new Date().toISOString();
  const reserva = await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(id) + '&estado=eq.' + encodeURIComponent(r.estado), {
    estado: 'Pendiente', emision_error: null, emisor_tipo: emisor.tipo, emitido_por_id: emisor.id, emitido_por: emisor.nombre,
    emitido_en: ahora, validado_por_id: uid, validado_por: yo.nombre || ses.nombre || uid, tipo_cambio: tc,
  });
  if (!reserva || !reserva.length) return aviso('Otra persona acaba de emitir esta factura.', { yaEmitida: true });

  const volver = async (msg, docId) => {
    if (docId) await G.sbPatch('fact_docs', 'id=eq.' + docId, { en_papelera: true, estado_hacienda: 'error', estado_hacienda_msg: String(msg).slice(0, 400), actualizado_en: new Date().toISOString() }).catch(() => {});
    await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(id), {
      estado: r.estado, fact_doc_id: null, emision_error: String(msg).slice(0, 600), emisor_tipo: null, emitido_por_id: null, emitido_por: null, emitido_en: null,
    }).catch(() => {});
  };

  let docId = null;
  try {
    const ced = solo(r.proveedor_cedula), total = Math.round(Number(r.monto_total) * 100) / 100;
    let cons = '';
    try { const n = await sbRpc('fact_next_consecutivo', { p_empresa: r.empresa_id, p_tipo: 'FEC' }); if (n) cons = 'FEC-' + String(n); } catch (e) { /* se usa el respaldo */ }
    if (!cons) cons = 'FEC-' + String(Date.now()).slice(-6);

    docId = 'fec-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const doc = {
      id: docId, empresa_id: r.empresa_id, tipo_doc: 'FEC', consecutivo: cons, estado: 'aceptada',
      fecha: String(r.fecha_factura).slice(0, 10), fecha_vence: null,
      cliente_id: null, fact_cliente_id: null,
      cliente_nombre: txt(r.proveedor_nombre, 100), cliente_tipo_ident: tipoIdent(ced), cliente_identificacion: ced,
      cliente_actividad: actividadLimpia(r.actividad_economica), cliente_correo: '', cliente_telefono: '',
      cliente_direccion: '', contacto_nombre: '', cliente_cod_pais: '506', cliente_correos_copia: [],
      proyecto: '', tipo_proyecto: [],
      moneda: r.moneda, tipo_cambio: tc || 0, iva_pct: 0,
      cond_venta: '01', plazo_credito: null, medio_pago: '01',
      condiciones: '', notas: 'Factura del proveedor N° ' + txt(r.consecutivo, 30) + ' (régimen simplificado)', texto_legal: '',
      ref_razon: razon(r), ref_numero_externo: txt(r.consecutivo, 50),
      subtotal: total, descuento_total: 0, impuesto_total: 0, total: total,
      usuario_id: emisor.id, usuario_nombre: emisor.nombre,
      exportada_ventas: true, en_papelera: false,
      estado_hacienda: 'en_cola', estado_hacienda_msg: null, clave: null, consecutivo_fiscal: null, gti_id: null,
      creado_en: ahora, actualizado_en: ahora,
    };
    await G.sbInsert('fact_docs', [doc]);

    await G.sbInsert('fact_lineas', [{
      id: 'fl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8), doc_id: docId, orden: 0, catalogo_id: null, codigo: '',
      descripcion: descripcionLinea(r, cfg.categorias), detalle: '', unidad: 'Unid', cabys: txt(r.cabys),
      cantidad: 1, precio_unitario: total, descuento_pct: 0, descuento_monto: 0,
      // Régimen simplificado: NO SUJETO (así lo declara GTI en estas compras): nodo de IVA con tarifa 11
      // y el monto en «Total No Sujeto». Aceptado por GTI y Hacienda en pruebas el 30-nov-2026.
      no_sujeto: true, iva_pct: 0, subtotal: total, impuesto: 0, total: total,
      venta_categoria: null, venta_grupo: null, venta_id: null, exportada: true, creado_en: ahora,
    }]);

    // El enlace va ANTES de encolar: así los cambios que haga el puente ya encuentran la fila
    await G.sbPatch('fprov_simplificado', 'id=eq.' + encodeURIComponent(id), { fact_doc_id: docId });

    // Quien figura en GTI y en la cola es el emisor (propio o Gey)
    await G.sbInsert('fact_emisiones', [{
      empresa_id: r.empresa_id, doc_id: docId, accion: 'emitir', estado: 'pendiente', correr_en: ahora,
      usuario_id: emisor.id, usuario_nombre: emisor.nombre,
    }]);
  } catch (e) {
    await volver(e.message || e, docId);
    return aviso('No se pudo preparar la factura de compra: ' + (e.message || e));
  }

  await evento(r.empresa_id, id, 'validada', 'Validada y enviada a la cola de Hacienda por ' + (yo.nombre || uid), uid, yo.nombre || '');
  await evento(r.empresa_id, id, 'emitida', 'FEC ' + docId + ' en cola · emite ' + emisor.nombre + (emisor.tipo === 'gey' ? ' (por defecto, ' + nombreSube + ' no tiene usuario de GTI)' : ''), uid, yo.nombre || '');

  return {
    ok: true, docId, estado: 'Pendiente', emisor: { tipo: emisor.tipo, id: emisor.id, nombre: emisor.nombre },
    subio: nombreSube, aviso: haySobrePlazo(r.fecha_factura) || 0,
  };
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const ses = S.sesionDe(req);
  if (!ses) return res.status(401).json({ ok: false, error: 'Falta iniciar sesión.' });
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Use POST.' });
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    return res.status(500).json({ ok: false, error: 'Faltan SUPABASE_URL o SUPABASE_SERVICE_KEY en Vercel.' });
  }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  try {
    const out = await emitir(ses, body && body.id);
    return res.status(200).json(out);
  } catch (e) {
    return res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
}

module.exports = handler;
module.exports.emitir = emitir;
module.exports.faltas = faltas;
module.exports.elegirEmisor = elegirEmisor;
module.exports.descripcionLinea = descripcionLinea;
module.exports.actividadLimpia = actividadLimpia;
module.exports.tipoIdent = tipoIdent;
module.exports.razon = razon;
module.exports.haySobrePlazo = haySobrePlazo;
