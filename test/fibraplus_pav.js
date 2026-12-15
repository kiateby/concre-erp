// FibraPlus54 — motor de los bloques de pavimento (dic-2026).
// Comprueba el cálculo contra ejemplos publicados y contra una memoria de referencia.
// Uso: node test/fibraplus_pav.js
const fs = require('fs'), path = require('path');
const s = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const i = s.indexOf('// ── TABLA FRC (UNI 14651 / EN 14651)'), j = s.indexOf('// ── PALETA ──');
const i2 = s.indexOf('const PV_DOV_ACI='), j2 = s.indexOf('// ── Piezas HTML ──');
const M = new Function(s.slice(i, j) + '\n' + s.slice(i2, j2) + '\nreturn {calcularCp,pvDefaults,pvLogW18,pvInvNorm,pvKCombinadoPCA,pvPuMulti,pvFribergReparto,pvFribergSigma,pvJuntasACI330,pvFilasResumen,pvDovelasAuto,puInterior,puBordeRaw,puEsquinaRaw};')();
let ok = 0, mal = 0;
const t = (n, c, d) => { if (c) ok++; else { mal++; console.log('  ✘ ' + n + (d !== undefined ? '  →  ' + d : '')); } };
const cerca = (a, b, tol) => Math.abs(a - b) <= tol;
const base = { dosis: 2.5, h_cm: 15, k: 0.098, v: 0.20, borde_pct: 15, esq_pct: 15, Lx_cm: 350, Ly_cm: 350, fck: 25, yc: 1.5, gF_rack: 1.2, gF_din: 1.6, gF_udl: 1.0, gF_ll: 1.0,
  g1_activa: true, g1_P: 45, g1_x: 100, g1_y: 100, g1_interior: true, g1_borde: true, g1_esquina: true, g2_activa: true, g2_Q: 15, g2_d: 500, g3_activa: true, g3_q: 0.010,
  g4_activa: true, g4_W: 20, g4_Ac: 3140, g4_A: 965, g4_interior: true, g4_dual: true, g4_borde: true };

// 1. Con los bloques apagados nada cambia
{ const r = M.calcularCp(Object.assign({}, base, M.pvDefaults()));
  t('bloques apagados: sin vehículo, dovelas, tránsito ni Winkler', !r.veh && !r.dov && !r.tr && !r.wk && r.pav === false);
  t('bloques apagados: la tabla resumen no gana filas', M.pvFilasResumen(r, Object.assign({}, base, M.pvDefaults())).length === 0);
  t('bloques apagados: Pu interior del caso por omisión', cerca(r.Pu_int, 112.45, 0.05), r.Pu_int); }

// 2. AASHTO 93 — ejemplo de la guía (fig. 3.7): k=72, Ec=5e6, S'c=650, J=3.2, Cd=1, So=0.29, R=95 %, ΔPSI=1.7, W18=5.1e6 → D ≈ 10 in
{ const A = { ZR: -M.pvInvNorm(0.95), S0: 0.29, dPSI: 1.7, pt: 2.5, Sc: 650, Cd: 1.0, J: 3.2, Ec: 5e6, k: 72 };
  let lo = 4, hi = 20; for (let n = 0; n < 60; n++) { const m = (lo + hi) / 2; if (M.pvLogW18(m, A) < Math.log10(5.1e6)) lo = m; else hi = m; }
  t('ZR para 95 % = −1.645', cerca(A.ZR, -1.645, 0.001), A.ZR);
  t('AASHTO 93, ejemplo de la guía: D entre 9.5 y 10.0 in', lo > 9.5 && lo <= 10.0, lo.toFixed(3)); }
// 2b. AASHTO 93 — memoria de referencia: W18=723 500, R=75 %, So=0.35, pt=2.0, S'c=642, J=3.8, Cd=0.9, Ec=4 050 325, k=110 → 17.9 cm
{ const A = { ZR: -0.674, S0: 0.35, dPSI: 2.5, pt: 2.0, Sc: 642, Cd: 0.9, J: 3.8, Ec: 4050325, k: 110 };
  let lo = 3, hi = 20; for (let n = 0; n < 60; n++) { const m = (lo + hi) / 2; if (M.pvLogW18(m, A) < Math.log10(723500)) lo = m; else hi = m; }
  t('AASHTO 93, memoria de referencia: 17.9 cm', cerca(lo * 2.54, 17.9, 0.05), (lo * 2.54).toFixed(3));
  t('ZR para 75 % = −0.674', cerca(-M.pvInvNorm(0.75), -0.674, 0.001)); }

// 3. Dovelas — Huang, Pavement Analysis and Design, ejemplo de dovelas: h=8 in, k=100 pci, K=1.5e6 pci, z=0.2 in,
//    dovela ¾ in a 12 in, carga de 9 000 lb sobre la dovela extrema, 50 % transferido → ℓ=36.35 in, 3.27 dovelas, 1 376 lb, 3 556 psi
{ const ell = Math.pow(4e6 * 512 / (12 * (1 - 0.15 * 0.15) * 100), 0.25);
  const rp = M.pvFribergReparto(13, 12, 66, 0, 4500);
  const sg = M.pvFribergSigma(1.5e6, 0.75, 29e6, rp.Fmax, 0.2);
  t('Huang: ℓ = 36.35 in', cerca(ell, 36.35, 0.02), ell);
  t('Huang: 3.27 dovelas efectivas', cerca(rp.sumA, 3.27, 0.01), rp.sumA);
  t('Huang: 1 376 lb en la dovela extrema', cerca(rp.Fmax, 1376, 2), rp.Fmax);
  t('Huang: β = 0.889 in⁻¹', cerca(sg.beta, 0.889, 0.001), sg.beta);
  t('Huang: esfuerzo de aplastamiento ≈ 3 556 psi', cerca(sg.sigma, 3556, 15), sg.sigma); }
// 3b. Dovelas — memoria de referencia: #8, K=1.5e6, z=0.2 in, 2 197.6 lb → 3 374 psi; β = 0.7164
{ const sg = M.pvFribergSigma(1.5e6, 1.0, 29e6, 2197.6, 0.2);
  t('referencia: β = 0.7164', cerca(sg.beta, 0.7164, 0.0002), sg.beta);
  t('referencia: σb = 3 374 psi', cerca(sg.sigma, 3374.3, 1), sg.sigma); }

// 4. Carga doble — memoria de referencia: Mp+Me = 3.83+16.39 kN·m/m, ℓ = 809.44, z = 350, a = 155.02 → 142.83 / 288.39 / 282.22 kN
{ const Mt = (3.83 + 16.39) * 1000;
  t('carga doble a/ℓ=0: 142.8 kN', cerca(M.pvPuMulti(Mt, 0.0001, 350, 809.44), 142.83, 0.15), M.pvPuMulti(Mt, 0.0001, 350, 809.44));
  t('carga doble interpolada: 282.2 kN', cerca(M.pvPuMulti(Mt, 155.02, 350, 809.44), 282.22, 0.6), M.pvPuMulti(Mt, 155.02, 350, 809.44));
  t('centro, a=109.02: 220.7 kN', cerca(M.puInterior(3830, 16390, 109.02, 809.44), 220.72, 0.2), M.puInterior(3830, 16390, 109.02, 809.44));
  t('borde, a=109.02: 116.6 kN', cerca(M.puBordeRaw(3830, 16390, 109.02, 809.44), 116.61, 0.2), M.puBordeRaw(3830, 16390, 109.02, 809.44)); }

// 5. Winkler: Bowles y tabla PCA
{ t('PCA: k=100 pci con 6 in de base → 140', M.pvKCombinadoPCA(100, 6) === 140);
  t('PCA: k=200 pci con 9 in de base → 270', M.pvKCombinadoPCA(200, 9) === 270);
  t('PCA: sin base no mejora', M.pvKCombinadoPCA(150, 0) === 150);
  t('ACI 330.2R: 18 cm → 450 cm; 12.5 cm → 380 cm; 10 cm → 300 cm', M.pvJuntasACI330(18) === 450 && M.pvJuntasACI330(12.5) === 380 && M.pvJuntasACI330(10) === 300); }

// 6. Caso Iconic completo: factor de norma 1.6, k calculado (4.46 kg/cm³), fR del fabricante a 3.0 kg/m³
{ const inp = Object.assign({}, base, M.pvDefaults(), { dosis: 3, h_cm: 18, k: 0.04375, borde_pct: 0, esq_pct: 0, Lx_cm: 350, Ly_cm: 400, fck: 35, MR_esp: 45,
    g1_activa: false, g2_activa: false, g3_activa: false, g4_activa: false, g5_activa: true, g6_activa: true, g7_activa: true, g8_activa: true,
    g7_anios_const: 5, g7_anio: 2025, g7_W18_manual: 723322, g6_auto: false });
  inp.g7_veh[5].nc = 85; inp.g7_veh[1].no = 102; inp.g7_veh[6].no = 32; inp.g6_alts[1].on = true;
  const r = M.calcularCp(inp), v = r.veh, f = id => v.filas.filter(x => x.id === id)[0];
  t('fabricante a 3.0 kg/m³: fR1 1.10, fR3 0.98, fR4 0.99', r.fR1 === 1.10 && r.fR3 === 0.98 && r.fR4 === 0.99, [r.fR1, r.fR3, r.fR4].join());
  t('Iconic: 2 625 kg por llanta y 375 cm² de contacto', v.Pll === 2625 && cerca(v.Ac, 375, 0.01));
  t('Iconic: el par actúa como una sola carga (35 ≤ 36 cm)', v.combinada === true);
  t('Iconic: Pd = 82.40 kN con el factor de norma 1.6', cerca(v.Pd, 82.40, 0.01) && v.gama === 1.6, v.Pd);
  t('Iconic: la columna de comparación usa 1.4 más de carga', cerca(f('borde').rat_c, f('borde').rat / 1.4, 1e-9) && f('grupo').rat_c === null);
  t('Iconic: todas las ubicaciones cumplen, incluida la esquina libre', v.filas.every(x => x.rat >= 1), v.filas.map(x => x.id + ' ' + x.rat.toFixed(2)).join(' '));
  t('Iconic: junta aserrada = borde / 0.85', cerca(f('jctrl').Pu, f('borde').Pu / 0.85, 0.01));
  t('Iconic: esquina libre no depende de la dosis', cerca(M.calcularCp(Object.assign({}, inp, { dosis: 6 })).veh.Pu_esq, v.Pu_esq, 1e-9));
  t('Iconic: esquina libre < borde < centro', v.Pu_esq < v.Pu_borde && v.Pu_borde < v.Pu_int);
  t('Iconic: la capacidad en junta nunca supera la del centro ni transfiere más del 50 %', r.dov.alts.every(o => o.Pu_jconst <= v.Pu_int + 1e-9 && o.Pu_jconst <= 2 * v.Pu_borde + 1e-9));
  t('Iconic: dos alternativas de dovela, lisa #8 a 30 y placa a 45', r.dov.alts.length === 2 && r.dov.alts[0].sep === 300 && r.dov.alts[1].sep === 450 && r.dov.alts[1].solapa === false);
  t('Iconic: tránsito de la tabla = 751 145 ejes', cerca(r.tr.W18_calc, 751145.36, 0.5), r.tr.W18_calc);
  t('Iconic: se usa el valor del diseñador, 723 322', r.tr.W18 === 723322 && r.tr.manual === true);
  t('Iconic: AASHTO pide menos de 18 cm', r.tr.aashto.h_req < 18 && r.tr.aashto.h_req > 17, r.tr.aashto.h_req);
  t('Iconic: Winkler 3.00 (subrasante) y 4.46 kg/cm³ (con base); el diseño usa el calculado', cerca(r.wk.ks, 3.0, 0.001) && cerca(r.wk.kc, 4.46, 0.01) && r.wk.calculado === true, r.wk.ks + ' / ' + r.wk.kc);
  const filas = M.pvFilasResumen(r, inp);
  t('Iconic: todas las filas del resumen cumplen', filas.every(x => (x.is_cap ? x.ratio >= 1 : x.ratio <= 1)), filas.filter(x => !(x.is_cap ? x.ratio >= 1 : x.ratio <= 1)).map(x => x.label).join());
}
// 7. Dovelas automáticas según el espesor
{ const a15 = M.pvDovelasAuto(15), a18 = M.pvDovelasAuto(18), a25 = M.pvDovelasAuto(25);
  t('auto 15 cm: Ø19 a 30 y placa 6.4 a 45', a15[0].d_mm === 19.1 && a15[0].sep_cm === 30 && a15[1].t_mm === 6.4 && a15[1].sep_cm === 45);
  t('auto 18 cm: Ø25.4 a 30 y placa 9.5 a 45', a18[0].d_mm === 25.4 && a18[1].t_mm === 9.5 && a18[1].sep_cm === 45);
  t('auto 25 cm: Ø31.8 a 30 y placa 19 a 50', a25[0].d_mm === 31.8 && a25[1].t_mm === 19 && a25[1].sep_cm === 50);
  const r = M.calcularCp(Object.assign({}, base, M.pvDefaults(), { h_cm: 18, fck: 35, g5_activa: true, g6_activa: true }));
  t('con «auto» encendido se verifican las dos dovelas de la tabla', r.dov.auto === true && r.dov.alts.length === 2); }
console.log((mal ? '✘ ' : '✔ ') + ok + ' correctas' + (mal ? ', ' + mal + ' con error' : ''));
process.exit(mal ? 1 : 0);
