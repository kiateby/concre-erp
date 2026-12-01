// ═════════════════════════════════════════════════════════════════════
// Generador mínimo de archivos Excel (.xlsx) SIN librerías: un .xlsx es un zip de XML.
// Una hoja, encabezado con color, columnas con ancho, fila de títulos fija, filtro,
// fechas y montos con formato, y una fila de totales opcional (con fórmula SUM).
//
//   crearXlsx({ hoja:'Mayo 2026', columnas:[{t:'Fecha', ancho:12, tipo:'fecha'}, …], filas:[[…], …], totales:{ columna:8, etiqueta:'Total' } })
//   tipos de columna: 'texto' (por defecto) · 'numero' · 'monto' (#,##0.00) · 'fecha' (dd/mm/aaaa, acepta 'AAAA-MM-DD')
// Devuelve un Buffer listo para guardar o enviar.
// ═════════════════════════════════════════════════════════════════════
const zlib = require('zlib');

// CRC-32 (el zip lo exige)
const TABLA = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i++) c = TABLA[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }

function zip(archivos) {
  const locales = [], centrales = []; let pos = 0;
  const ahora = new Date(), dosHora = (ahora.getHours() << 11) | (ahora.getMinutes() << 5) | (ahora.getSeconds() >> 1);
  const dosFecha = ((ahora.getFullYear() - 1980) << 9) | ((ahora.getMonth() + 1) << 5) | ahora.getDate();
  for (const a of archivos) {
    const nombre = Buffer.from(a.nombre, 'utf8'), datos = Buffer.from(a.datos, 'utf8'), comp = zlib.deflateRawSync(datos), crc = crc32(datos);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(dosHora, 10); lh.writeUInt16LE(dosFecha, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(datos.length, 22); lh.writeUInt16LE(nombre.length, 26); lh.writeUInt16LE(0, 28);
    locales.push(lh, nombre, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(dosHora, 12); ch.writeUInt16LE(dosFecha, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(datos.length, 24); ch.writeUInt16LE(nombre.length, 28);
    ch.writeUInt32LE(pos, 42);
    centrales.push(ch, nombre);
    pos += 30 + nombre.length + comp.length;
  }
  const cd = Buffer.concat(centrales), fin = Buffer.alloc(22);
  fin.writeUInt32LE(0x06054b50, 0); fin.writeUInt16LE(archivos.length, 8); fin.writeUInt16LE(archivos.length, 10);
  fin.writeUInt32LE(cd.length, 12); fin.writeUInt32LE(pos, 16);
  return Buffer.concat([...locales, cd, fin]);
}

const esc = (t) => String(t == null ? '' : t).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function letra(i) { let s = ''; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; }
function serialFecha(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || '')); if (!m) return null;
  return Math.round((Date.UTC(+m[1], +m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000);
}
// Estilos (índices en cellXfs): 0 normal · 1 encabezado · 2 monto · 3 fecha · 4 total (negrita) · 5 total monto · 6 número entero
const ESTILOS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts>' +
  '<fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFC8102E"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="7"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
  '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="4" fontId="2" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>' +
  '<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function crearXlsx(o) {
  const cols = o.columnas || [], filas = o.filas || [], nombreHoja = esc(String(o.hoja || 'Hoja1').replace(/[\\/*?:\[\]]/g, ' ').slice(0, 31));
  let xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">';
  const ultima = letra(cols.length - 1), nFilas = filas.length + 1 + (o.totales ? 1 : 0);
  xml += '<dimension ref="A1:' + ultima + nFilas + '"/>';
  xml += '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
  xml += '<sheetFormatPr defaultRowHeight="15"/><cols>' + cols.map((c, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + (c.ancho || 14) + '" customWidth="1"/>').join('') + '</cols><sheetData>';
  xml += '<row r="1" ht="32" customHeight="1">' + cols.map((c, i) => '<c r="' + letra(i) + '1" s="1" t="inlineStr"><is><t xml:space="preserve">' + esc(c.t) + '</t></is></c>').join('') + '</row>';
  filas.forEach((f, r) => {
    const n = r + 2;
    xml += '<row r="' + n + '">' + cols.map((c, i) => {
      const v = f[i], ref = letra(i) + n;
      if (v == null || v === '') return '';
      if (c.tipo === 'fecha') { const s = serialFecha(v); return s == null ? '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + esc(v) + '</t></is></c>' : '<c r="' + ref + '" s="3"><v>' + s + '</v></c>'; }
      if (c.tipo === 'monto' || c.tipo === 'numero') { const x = Number(v); return isFinite(x) ? '<c r="' + ref + '" s="' + (c.tipo === 'monto' ? 2 : 6) + '"><v>' + x + '</v></c>' : '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + esc(v) + '</t></is></c>'; }
      return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + esc(v) + '</t></is></c>';
    }).join('') + '</row>';
  });
  if (o.totales) {
    // totales: { etiqueta, columnas:[i,…] (o columna:i), si:{ columna:j, valor:'Aceptada' } }  → SUM, o SUMIF si se pide filtrar
    const n = filas.length + 2, lista = o.totales.columnas || [o.totales.columna], si = o.totales.si;
    xml += '<row r="' + n + '"><c r="A' + n + '" s="4" t="inlineStr"><is><t xml:space="preserve">' + esc(o.totales.etiqueta || 'Total') + '</t></is></c>';
    for (const ci of lista) {
      const L = letra(ci);
      const suma = filas.reduce((a, f) => (si && String(f[si.columna]) !== String(si.valor)) ? a : a + (isFinite(Number(f[ci])) && f[ci] !== '' && f[ci] != null ? Number(f[ci]) : 0), 0);
      const formula = si
        ? 'SUMIF(' + letra(si.columna) + '2:' + letra(si.columna) + (n - 1) + ',"' + esc(si.valor) + '",' + L + '2:' + L + (n - 1) + ')'
        : 'SUM(' + L + '2:' + L + (n - 1) + ')';
      xml += '<c r="' + L + n + '" s="5"><f>' + formula + '</f><v>' + Math.round(suma * 100) / 100 + '</v></c>';
    }
    xml += '</row>';
  }
  xml += '</sheetData>' + (filas.length ? '<autoFilter ref="A1:' + ultima + (filas.length + 1) + '"/>' : '') + '<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/><pageSetup orientation="landscape" fitToHeight="0"/></worksheet>';
  const arch = [
    { nombre: '[Content_Types].xml', datos: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>' },
    { nombre: '_rels/.rels', datos: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { nombre: 'xl/workbook.xml', datos: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="' + nombreHoja + '" sheetId="1" r:id="rId1"/></sheets></workbook>' },
    { nombre: 'xl/_rels/workbook.xml.rels', datos: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
    { nombre: 'xl/styles.xml', datos: ESTILOS },
    { nombre: 'xl/worksheets/sheet1.xml', datos: xml },
  ];
  return zip(arch);
}
module.exports = { crearXlsx, crc32, serialFecha, letra };
