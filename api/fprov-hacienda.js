// ══════════════════════════════════════════════════════════════════════════════
// /api/fprov-hacienda — consulta pública de Hacienda por cédula
//
//   GET /api/fprov-hacienda?identificacion=3101846556
//     → { ok:true, nombre, tipoIdentificacion, situacion, actividades:[{codigo,descripcion,estado}] }
//
// Sirve para dos cosas en Facturas de Proveedores:
//   · confirmar el nombre del proveedor que se leyó de la foto, y
//   · traer su actividad económica (la factura de compra la exige: 4 a 6 dígitos con
//     decimal, por ejemplo «4390.0»).
// La API de Hacienda es pública y no usa claves. Si no responde, se avisa y el usuario
// digita la actividad a mano (esto nunca bloquea el escaneo).
// ══════════════════════════════════════════════════════════════════════════════
const S = require('./_sesion');
const URL_HACIENDA = 'https://api.hacienda.go.cr/fe/ae';
const ESPERA_MS = 8000;

async function consultar(ident) {
  const r = await fetch(URL_HACIENDA + '?identificacion=' + encodeURIComponent(ident), {
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(ESPERA_MS),
  });
  if (r.status === 404 || r.status === 400) return { ok: false, noExiste: true, error: 'Hacienda no encontró esa cédula.' };
  if (!r.ok) return { ok: false, error: 'Hacienda respondió con error ' + r.status + '.' };
  let j;
  try { j = await r.json(); } catch (e) { return { ok: false, error: 'Hacienda respondió algo que no se pudo leer.' }; }
  if (!j || (!j.nombre && !j.actividades)) return { ok: false, noExiste: true, error: 'Hacienda no encontró esa cédula.' };
  const acts = (Array.isArray(j.actividades) ? j.actividades : []).map((a) => ({
    codigo: String(a.codigo == null ? '' : a.codigo).trim(),
    descripcion: String(a.descripcion || '').trim(),
    estado: String(a.estado || '').trim(),
  })).filter((a) => a.codigo);
  return {
    ok: true, nombre: String(j.nombre || '').trim(), tipoIdentificacion: String(j.tipoIdentificacion || ''),
    situacion: j.situacion || null, actividades: acts,
  };
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const ses = S.sesionDe(req);
  if (!ses) return res.status(401).json({ ok: false, error: 'Falta iniciar sesión.' });
  const q = (req.query && req.query.identificacion) || '';
  const ident = String(q).replace(/\D/g, '');
  if (ident.length < 9 || ident.length > 12) return res.status(400).json({ ok: false, error: 'La cédula debe tener entre 9 y 12 dígitos.' });
  try {
    return res.status(200).json(await consultar(ident));
  } catch (e) {
    return res.status(200).json({ ok: false, error: 'No se pudo consultar a Hacienda en este momento. Digite la actividad económica a mano.' });
  }
}
module.exports = handler;
module.exports.consultar = consultar;
