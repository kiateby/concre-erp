// FibraPlus54 — motor de los bloques de pavimento (dic-2026).
// Comprueba el cálculo contra ejemplos publicados y contra una memoria de referencia.
// Uso: node test/fibraplus_pav.js
const fs = require('fs'), path = require('path');
const s = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const i = s.indexOf('// ── TABLA FRC (UNI 14651 / EN 14651)'), j = s.indexOf('// ── PALETA ──');
const i2 = s.indexOf('const PV_DOV_ACI='), j2 = s.indexOf('// ── Piezas HTML ──');
const M = new Function(s.slice(i, j) + '\n' + s.slice(i2, j2) + '\nreturn {calcularCp,pvDefaults,pvLogW18,pvInvNorm,pvKCombinadoPCA,pvPuMulti,pvFribergReparto,pvFribergSigma,pvJuntasACI330,pvFilasResumen,pvDovelasAuto,puInterior,puBordeRaw,puEsquinaRaw,pvVeredicto,pvOkFila,pvPunzBorde,punzonamiento,puInterior,puBordeRaw,puEsquinaRaw};')();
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
    g7_anios_const: 5, g7_anio: 2025, g7_W18_manual: 723322, g6_auto: false, g5_ext: true });
  inp.g7_veh[5].nc = 85; inp.g7_veh[1].no = 102; inp.g7_veh[6].no = 32; inp.g6_alts[1].on = true;
  const r = M.calcularCp(inp), v = r.veh, f = id => v.filas.filter(x => x.id === id)[0];
  t('fabricante a 3.0 kg/m³: fR1 1.10, fR3 0.98, fR4 0.99', r.fR1 === 1.10 && r.fR3 === 0.98 && r.fR4 === 0.99, [r.fR1, r.fR3, r.fR4].join());
  t('Iconic: 2 625 kg por llanta y 375 cm² de contacto', v.Pll === 2625 && cerca(v.Ac, 375, 0.01));
  t('Iconic: el par actúa como una sola carga (35 ≤ 36 cm)', v.combinada === true);
  t('Iconic: Pd = 82.40 kN con el factor de norma 1.6', cerca(v.Pd, 82.40, 0.01) && v.gama === 1.6, v.Pd);
  t('Iconic: sin columna de comparación por omisión', v.gcomp === 1 && f('eje').rat_c === null);
  { const vc = M.calcularCp(Object.assign({}, inp, { g5_gcomp: 1.4 })).veh.filas, g = id => vc.filter(x => x.id === id)[0];
    t('columna de comparación (si se enciende): 1.4 a un eje y no a varios ejes a la vez', cerca(g('borde').rat_c, g('borde').rat / 1.4, 1e-9) && cerca(g('grupo').rat_c, g('grupo').rat, 1e-9)); }
  t('Iconic: todas las ubicaciones con expresión de norma cumplen, incluida la esquina libre', v.filas.filter(x => !x.ext).every(x => x.rat >= 1), v.filas.map(x => x.id + ' ' + x.rat.toFixed(2)).join(' '));
  // varias ruedas en borde y junta (TR-34 Ec. 27–28 con la regla de la sec. 7.8.4); valores de la revisión independiente
  t('Iconic: eje completo en borde libre 1.26 y en junta aserrada 1.48', cerca(f('eje_b').rat, 1.257, 0.002) && cerca(f('eje_j').rat, 1.478, 0.002), f('eje_b').rat + ' ' + f('eje_j').rat);
  t('Iconic: dos ejes a lo largo de borde libre 1.16 y de junta aserrada 1.36', cerca(f('tan_b').rat, 1.159, 0.002) && cerca(f('tan_j').rat, 1.364, 0.002), f('tan_b').rat + ' ' + f('tan_j').rat);
  t('Iconic: estimación de tres ejes: borde 0.92, junta 1.08, centro 1.02', cerca(f('tri_b').rat, 0.920, 0.002) && cerca(f('tri_j').rat, 1.083, 0.002) && cerca(f('seis').rat, 1.022, 0.002) && f('tri_b').ext === true);
  t('Iconic: el grupo nunca resiste más que la suma de sus partes', v.Pu_eje <= 2 * v.Pu_int + 1e-9 && v.Pu_grupo <= 2 * v.Pu_eje + 1e-9 && v.Pu_grupo <= 2 * v.Pu_tan + 1e-9 && v.Pu_seis <= 1.5 * v.Pu_grupo + 1e-9 && v.Pu_tri <= 1.5 * v.Pu_tan + 1e-9);
  // punzonamiento en borde y esquina: perímetros cortados contra el borde, calculados aparte
  { const d = 135, x = v.hx, y = v.hy, P = v.Pd * 1000, kd = Math.min(2, 1 + Math.sqrt(200 / d)), vR = 0.035 * Math.pow(kd, 1.5) * Math.sqrt(35);
    t('Iconic: punzonamiento en borde libre 0.59 y en esquina libre 0.90', cerca(v.pz_b.uso_perim, P / ((Math.max(x, y) + 2 * Math.min(x, y) + 2 * Math.PI * d) * d) / vR, 1e-9) && cerca(v.pz_e.uso_perim, P / ((x + y + Math.PI * d) * d) / vR, 1e-9) && cerca(v.pz_b.uso_perim, 0.586, 0.002) && cerca(v.pz_e.uso_perim, 0.897, 0.002), v.pz_b.uso_perim + ' ' + v.pz_e.uso_perim); }
  t('Iconic: esquina libre con margen estrecho: 1.05 con el par como una carga, 0.82 como cargas separadas', v.esq_justa === true && cerca(v.rat_esq_rob, 0.818, 0.002) && v.h_esq === 210, v.rat_esq_rob + ' ' + v.h_esq);
  // estallido: rige el menor entre el perímetro propio y la parte del perímetro del grupo (sin escalón entre separaciones)
  t('Iconic: capacidad por dovela 13.7 kN la lisa y 19.0 kN la placa (perímetro del grupo)', cerca(r.dov.alts[0].Pdow, 13.70, 0.05) && cerca(r.dov.alts[1].Pdow, 18.97, 0.05) && cerca(r.dov.alts[1].u1_ef, (630.0 + (r.dov.alts[1].nef - 1) * 450) / r.dov.alts[1].nef, 1.0), r.dov.alts[0].Pdow + ' ' + r.dov.alts[1].Pdow);
  t('Iconic: junta con dovelas 2.67 la lisa y 2.61 la placa', cerca(r.dov.alts[0].rat_j, 2.667, 0.005) && cerca(r.dov.alts[1].rat_j, 2.605, 0.005));
  t('Iconic: la dovela más cargada es dato informativo (0.97) y no entra al resumen', cerca(r.dov.alts[0].rat_F, 0.97, 0.01) && cerca(r.dov.alts[1].rat_F, 0.97, 0.01) && cerca(r.dov.alts[0].F_ult, r.dov.alts[0].Fmax * 1.6 / 1.2, 1e-6) && !M.pvFilasResumen(r, inp).some(x => /más cargada/.test(x.label)));
  { const cap = sep => M.calcularCp(Object.assign({}, inp, { g6_alts: [{ on: true, tipo: 'placa', d_mm: 25.4, sep_cm: sep, L_cm: 50, fy: 250, t_mm: 9.5, lado_mm: 114 }] })).dov.alts[0];
    t('placa: la capacidad por dovela crece de forma continua con la separación, sin escalón', cap(40).Pdow < cap(45).Pdow && cap(45).Pdow < cap(50).Pdow && cap(45).Pdow / cap(40).Pdow < 1.12 && cap(45).rat_j >= 1 && cap(45).rat_j_multi >= 1); }
  t('Iconic: junta con dovelas bajo varias ruedas no supera la del centro', r.dov.alts.every(o => o.rat_j_eje <= v.Pu_eje / (2 * v.Pd) + 1e-9 && o.rat_j_tan <= v.Pu_tan / (2 * v.Pd_n) + 1e-9 && o.rat_j_multi >= 1));
  t('Iconic: junta aserrada = borde / 0.85', cerca(f('jctrl').Pu, f('borde').Pu / 0.85, 0.01));
  t('Iconic: esquina libre no depende de la dosis', cerca(M.calcularCp(Object.assign({}, inp, { dosis: 6 })).veh.Pu_esq, v.Pu_esq, 1e-9));
  t('Iconic: esquina libre < borde < centro', v.Pu_esq < v.Pu_borde && v.Pu_borde < v.Pu_int);
  t('Iconic: la capacidad en junta nunca supera la del centro ni transfiere más del 50 %', r.dov.alts.every(o => o.Pu_jconst <= v.Pu_int + 1e-9 && o.Pu_jconst <= 2 * v.Pu_borde + 1e-9));
  t('Iconic: dos alternativas de dovela, lisa #8 a 30 y placa a 45', r.dov.alts.length === 2 && r.dov.alts[0].sep === 300 && r.dov.alts[1].sep === 450);
  t('Iconic: tránsito de la tabla = 751 145 ejes', cerca(r.tr.W18_calc, 751145.36, 0.5), r.tr.W18_calc);
  t('Iconic: se usa el valor del diseñador, 723 322', r.tr.W18 === 723322 && r.tr.manual === true);
  t('Iconic: AASHTO pide menos de 18 cm', r.tr.aashto.h_req < 18 && r.tr.aashto.h_req > 17, r.tr.aashto.h_req);
  t('Iconic: Winkler 3.00 (subrasante) y 4.46 kg/cm³ (con base); el diseño usa el calculado', cerca(r.wk.ks, 3.0, 0.001) && cerca(r.wk.kc, 4.46, 0.01) && r.wk.calculado === true, r.wk.ks + ' / ' + r.wk.kc);
  const filas = M.pvFilasResumen(r, inp);
  const V = M.pvVeredicto(filas);
  { const i0 = Object.assign({}, inp, { g5_ext: undefined }), r0 = M.calcularCp(i0), V0 = M.pvVeredicto(M.pvFilasResumen(r0, i0));
    t('sin pedir las estimaciones de tres ejes: no aparecen y todas las verificaciones cumplen', !r0.veh.filas.some(x => x.ext) && V0.estado === 'ok' && V0.det.length === 0, V0.estado); }
  t('con las estimaciones encendidas: solo pide detalle la de tres ejes en borde libre', V.estado === 'detalle' && V.no.length === 0 && V.det.length === 1 && /tres ejes a lo largo de borde libre/.test(V.det[0].label), V.estado + ' | ' + V.no.concat(V.det).map(x => x.label).join());
  // con el factor adicional 1.4 la carga de diseño del par es la de la memoria de referencia (115.37 kN) y los grupos de ejes usan el factor de norma
  { const rb = M.calcularCp(Object.assign({}, inp, { g5_gfren: 1.4, g5_gcomp: 1 })), g = id => rb.veh.filas.filter(x => x.id === id)[0];
    t('factor adicional 1.4: Pd = 115.37 kN; centro 2.42, borde 1.34', cerca(rb.veh.Pd, 115.37, 0.01) && cerca(g('int').rat, 2.417, 0.002) && cerca(g('borde').rat, 1.340, 0.002), rb.veh.Pd);
    t('factor adicional 1.4: los grupos de ejes siguen con el factor de norma', cerca(g('grupo').rat, 1.334, 0.002) && g('grupo').soloNorma === true && cerca(g('eje').rat, 2.268 / 1.4, 0.002)); }
}
// 7. Dovelas automáticas según el espesor
{ const a15 = M.pvDovelasAuto(15), a18 = M.pvDovelasAuto(18), a25 = M.pvDovelasAuto(25);
  t('auto 15 cm: Ø19 a 30 y placa 6.4 a 45', a15[0].d_mm === 19.1 && a15[0].sep_cm === 30 && a15[1].t_mm === 6.4 && a15[1].sep_cm === 45);
  t('auto 18 cm: Ø25.4 a 30 y placa 9.5 a 45', a18[0].d_mm === 25.4 && a18[1].t_mm === 9.5 && a18[1].sep_cm === 45);
  t('auto 25 cm: Ø31.8 a 30 y placa 19 a 50', a25[0].d_mm === 31.8 && a25[1].t_mm === 19 && a25[1].sep_cm === 50);
  const r = M.calcularCp(Object.assign({}, base, M.pvDefaults(), { h_cm: 18, fck: 35, g5_activa: true, g6_activa: true }));
  t('con «auto» encendido se verifican las dos dovelas de la tabla', r.dov.auto === true && r.dov.alts.length === 2); }
// 8. Un bloque encendido que no se puede calcular no pasa inadvertido
{ const inp = Object.assign({}, base, M.pvDefaults(), { g1_activa: false, g2_activa: false, g3_activa: false, g4_activa: false, g5_activa: true, g5_eje_t: 0, g6_activa: true });
  const r = M.calcularCp(inp), filas = M.pvFilasResumen(r, inp), V = M.pvVeredicto(filas);
  t('camión sin carga de eje: queda anotado y la solución no se da por cumplida', r.pv_err.length === 2 && !r.veh && V.estado === 'no' && filas.filter(x => x.nocalc).length === 2, JSON.stringify(r.pv_err));
  t('un valor que no es número no cumple', M.pvOkFila({ ratio: NaN, is_cap: true }) === false && M.pvOkFila({ ratio: Infinity, is_cap: true }) === false && M.pvOkFila({ ratio: 1, is_cap: true }) === true);
  const r2 = M.calcularCp(Object.assign({}, inp, { g5_eje_t: 31.5, g5_nll: 11 }));
  t('llanta doble con número impar de llantas: error', r2.pv_err.length >= 1 && /par/.test(r2.pv_err[0].msg)); }
// 9. Par de llantas a más de 2h: carga doble, con borde y esquina por la razón de una carga (sec. 7.8.4)
{ const inp = Object.assign({}, base, M.pvDefaults(), { dosis: 3, h_cm: 17, k: 0.04375, fck: 35, g1_activa: false, g2_activa: false, g3_activa: false, g4_activa: false, g5_activa: true });
  const r = M.calcularCp(inp), v = r.veh, i1 = M.puInterior(r.Mp, r.Mn, v.a1, r.ell);
  t('17 cm: el par no se combina (35 > 34 cm) y el centro usa la carga doble', v.combinada === false && v.noComb === true && cerca(v.Pu_int, Math.min(M.pvPuMulti(r.Mp + r.Mn, v.a1, 350, r.ell), 2 * i1), 1e-9));
  t('17 cm: borde y esquina = centro × razón de una llanta', cerca(v.Pu_borde, v.Pu_int * M.puBordeRaw(r.Mp, r.Mn, v.a1, r.ell) / i1, 1e-9) && cerca(v.Pu_esq, v.Pu_int * M.puEsquinaRaw(r.Mn, v.a1, r.ell) / i1, 1e-9));
  t('17 cm: sin llanta doble la esquina no tiene margen estrecho', M.calcularCp(Object.assign({}, inp, { g5_dual: false, g5_nll: 6 })).veh.esq_justa === false); }
console.log((mal ? '✘ ' : '✔ ') + ok + ' correctas' + (mal ? ', ' + mal + ' con error' : ''));
process.exit(mal ? 1 : 0);
