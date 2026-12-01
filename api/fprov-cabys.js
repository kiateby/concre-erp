// ══════════════════════════════════════════════════════════════════════════════
// /api/fprov-cabys — buscador del catálogo CABYS de Hacienda
//
//   GET /api/fprov-cabys?q=peaje            → { ok:true, items:[{codigo,descripcion,impuesto}] }
//   GET /api/fprov-cabys?codigo=6742000000100 → { ok:true, items:[{...}] }  (valida un código de 13 dígitos)
//
// Sirve a Facturas de Proveedores para que el CABYS de cada compra se elija solo según lo
// que dice la factura (la IA propone palabras, aquí se buscan en el catálogo REAL, y la IA
// escoge entre códigos que existen: nunca inventa uno). Quien escanea solo lo cambia si se
// equivocó, con el mismo buscador. La API de Hacienda es pública y no usa claves.
// ══════════════════════════════════════════════════════════════════════════════
const S = require('./_sesion');
const URL_CABYS = 'https://api.hacienda.go.cr/fe/cabys';
const ESPERA_MS = 8000;
const MAX_ITEMS = 25;

function limpiar(j) {
  const lista = j && Array.isArray(j.cabys) ? j.cabys : [];
  const out = [];
  for (const x of lista) {
    const codigo = String(x && x.codigo != null ? x.codigo : '').replace(/\D/g, '');
    if (codigo.length !== 13) continue;
    out.push({ codigo, descripcion: String(x.descripcion || '').trim().slice(0, 300), impuesto: x.impuesto == null ? null : Number(x.impuesto) });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

async function consultar(param, valor) {
  const r = await fetch(URL_CABYS + '?' + param + '=' + encodeURIComponent(valor), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(ESPERA_MS) });
  if (r.status === 404 || r.status === 400) return { ok: true, items: [] };
  if (!r.ok) return { ok: false, error: 'Hacienda respondió con error ' + r.status + '.' };
  let j; try { j = await r.json(); } catch (e) { return { ok: false, error: 'Hacienda respondió algo que no se pudo leer.' }; }
  // ?codigo= puede devolver un solo objeto o la misma lista
  if (j && !Array.isArray(j.cabys) && j.codigo) j = { cabys: [j] };
  return { ok: true, items: limpiar(j) };
}

async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const ses = S.sesionDe(req);
  if (!ses) return res.status(401).json({ ok: false, error: 'Falta iniciar sesión.' });
  const q = String((req.query && req.query.q) || '').trim().slice(0, 80);
  const codigo = String((req.query && req.query.codigo) || '').replace(/\D/g, '');
  try {
    if (codigo) {
      if (codigo.length !== 13) return res.status(400).json({ ok: false, error: 'El CABYS tiene 13 dígitos.' });
      return res.status(200).json(await consultar('codigo', codigo));
    }
    if (q.length < 2) return res.status(400).json({ ok: false, error: 'Escriba al menos 2 letras.' });
    return res.status(200).json(await consultar('q', q));
  } catch (e) {
    return res.status(200).json({ ok: false, error: 'No se pudo consultar el catálogo de Hacienda en este momento.' });
  }
}
module.exports = handler;
module.exports.consultar = consultar;
module.exports.limpiar = limpiar;
