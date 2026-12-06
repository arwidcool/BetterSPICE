import { uiText, tr } from '@/locales/language';
// Attenuator pads, Advanced view (the design mockup, section 4): Pi, T, bridged T and the minimum-loss
// L, power per resistor in four load cases, the match with a mismatched load, the response with the package parasitics,
// the tolerance spread and the error across settings. Window: tabs Design, Power, Match and tolerance, Frequency,
// Verify in simulation. Full screen: the nine panels in a 3 x 3 grid.
import { useMemo } from 'preact/hooks';
import type { AdvViewProps } from '../../types';
import { AdvShell, HeadPills, Card, Group, F3, Num, Choice, Tiles, Warn, Note, Table, Legend, Plot, Spec, Btn, Acts, StateWord, type Tile } from '../kit';
import { Svg, RowChecks } from '../analog-ui';
import { cx, eng, sgn, worstOf, histPts } from '../analog-lib';
import { atSolve, atChecks, atWarnings, atWhyBad, atFormula, attSpread, pkgFor, voutGainDb, PADPKG, PADPKG_ORDER, TOPO_NAME, type AttenResult, type AttenState, type Topo } from './model';
import { placeOps, placeOpen, parOpen, worstOpen, parGains, worstGains } from './place';
import './view.css';

const SERIES: [string, string][] = [['exact', 'Exact'], ['E12', 'E12'], ['E24', 'E24'], ['E96', 'E96']];
const DIST: [string, string][] = [['gauss', 'Normal'], ['uniform', 'Uniform']];

function schematic(r: AttenResult) {
  const v = r.vals.map(x => eng(x, 'Ω', 3)), W = 520, H = 160;
  const res = (x: number, y: number, vert: boolean, lab: string, val: string) => vert
    ? `<rect x="${x - 7}" y="${y}" width="14" height="34" fill="#1A1A1A" stroke="#3B82F6" stroke-width="1.6"/><text x="${x + 12}" y="${y + 15}" fill="#3B82F6" font-size="11">${lab}</text><text x="${x + 12}" y="${y + 28}" fill="#888" font-size="10.5">${val}</text>`
    : `<rect x="${x}" y="${y - 7}" width="40" height="14" fill="#1A1A1A" stroke="#3B82F6" stroke-width="1.6"/><text x="${x + 20}" y="${y - 12}" fill="#3B82F6" font-size="11" text-anchor="middle">${lab}</text><text x="${x + 20}" y="${y + 21}" fill="#888" font-size="10.5" text-anchor="middle">${val}</text>`;
  let g = `<g stroke="#888" stroke-width="1.5" fill="none"><path d="M30 50h${W - 60}M30 130h${W - 60}"/></g><text x="30" y="42" fill="#fff" font-size="11">PORT 1 ${eng(r.z1, 'Ω')}</text><text x="${W - 30}" y="42" fill="#fff" font-size="11" text-anchor="end">PORT 2 ${eng(r.z2, 'Ω')}</text>`;
  const vg = (x: number) => `<path d="M${x} 50v80" stroke="#888" stroke-width="1.5"/>`;
  if (r.topo === 'pi') g += vg(150) + res(150, 73, true, 'R1', v[0]) + res(240, 50, false, 'R2', v[1]) + vg(370) + res(370, 73, true, 'R3', v[2]);
  else if (r.topo === 't') g += res(150, 50, false, 'R1', v[0]) + vg(260) + res(260, 73, true, 'R2', v[1]) + res(330, 50, false, 'R3', v[2]);
  else if (r.topo === 'bt') g += `<path d="M120 50V20h280v30" stroke="#888" stroke-width="1.5" fill="none"/>` + res(240, 20, false, 'R4', v[3]) + res(150, 50, false, 'R1', v[0]) + vg(260) + res(260, 73, true, 'R3', v[2]) + res(330, 50, false, 'R2', v[1]);
  else g += r.z1 >= r.z2 ? res(180, 50, false, 'R1', v[0]) + vg(330) + res(330, 73, true, 'R2', v[1]) : vg(180) + res(180, 73, true, 'R1', v[0]) + res(300, 50, false, 'R2', v[1]);
  const K = 10 ** (r.ex.db / 20);
  return <><Svg w={W} h={H} svg={g} max={620} /><Note>K = 10<sup>dB/20</sup> = {K.toFixed(4)}. {atFormula(r)}.{r.ex.lmin > 0 ? ` Minimum loss for these ports: ${r.ex.lmin.toFixed(2)} dB.` : ''}</Note></>;
}

function tiles(r: AttenResult): Tile[] {
  const o = r.o, hot = Math.max(...r.worstP);
  return [
    { k: 'Attenuation', v: `${r.fw.att.toFixed(3)} dB`, s: `${sgn(r.fw.att - r.ex.db, 3, ' dB')} from asked`, accent: true },
    { k: 'Return loss', v: `${Math.min(r.fw.rl, 99).toFixed(1)} dB`, s: `out ${Math.min(r.rv.rl, 99).toFixed(1)} dB` },
    { k: 'Zin', v: eng(cx.abs(r.fw.zin), 'Ω', 4), s: `Zout ${eng(cx.abs(r.rv.zin), 'Ω', 4)}` },
    { k: 'Spread', v: `±${attSpread(r).toFixed(3)} dB`, s: `RL ≥ ${Math.min(...r.rls, 99).toFixed(1)} dB` },
    { k: 'Power in', v: `${o.pin} dBm`, s: eng(r.pW, 'W') },
    { k: 'Hottest R', v: eng(hot, 'W'), s: `${(r.ex.names[Math.max(0, r.worstP.indexOf(hot))] ?? '').split(' ')[0]}, worst case`, state: Math.max(...r.need) > PADPKG[o.pkg].p ? 'warn' : undefined },
    { k: 'Out, matched', v: `${(o.pin - r.fw.att).toFixed(2)} dBm`, s: eng(r.pW * 10 ** (-r.fw.att / 10), 'W') },
    { k: 'Flat to', v: r.fBad ? eng(r.fBad, 'Hz') : `> ${eng(o.fmax, 'Hz')}`, s: `${o.pkg} parasitics`, state: r.fBad && r.fBad < o.fmax ? 'warn' : undefined },
  ];
}
function notes(r: AttenResult) {
  const K = 10 ** (r.fw.att / 20), at10 = r.isoHi[r.LR.indexOf(10)] ?? r.isoHi[0];
  return <Spec rows={[
    { k: 'V(port 2) / V(port 1), matched', v: (Math.sqrt(r.z2 / r.z1) / K).toFixed(4) },
    { k: 'Isolation', v: `load RL 10 dB gives ${at10[1].toFixed(1)} dB at port 1` },
    { k: 'Noise figure (matched, 290 K)', v: `${r.fw.att.toFixed(2)} dB (= loss)` },
    { k: 'Exact pad', v: r.ex.vals.map((v, i) => `${r.ex.names[i].split(' ')[0]} ${eng(v, 'Ω', 5)}`).join(' · ') },
  ]} />;
}
const seriesTable = (r: AttenResult) => (
  <Table head={['Values', ...r.ex.names.map(n => n.split(' ')[0]), 'Attenuation', 'RL in', 'RL out']} hl={['exact', 'E12', 'E24', 'E96'].indexOf(r.o.series)}
    rows={r.bySeries.map(b => [b.sn === 'exact' ? 'Exact' : b.sn, ...b.v.map(x => eng(x, 'Ω', b.sn === 'exact' ? 5 : 3)), `${b.att.toFixed(3)} dB`, `${b.rl1 > 99 ? '> 99' : b.rl1.toFixed(1)} dB`, `${b.rl2 > 99 ? '> 99' : b.rl2.toFixed(1)} dB`])} />
);
const powerTable = (r: AttenResult) => (
  <>
    <Table head={['Resistor', 'Matched', 'Load open', 'Shorted', 'Reverse', 'Needs']}
      rows={r.vals.map((v, i) => [<>{r.ex.names[i].split(' ')[0]} <span class="adv-at-mu">{eng(v, 'Ω', 3)}</span></>, ...r.cases.map(c => { const p = c[1].pw[i]; return <span class={p === r.worstP[i] ? 'adv-at-hot' : ''}>{p < 1e-9 ? '0' : eng(p, 'W')}</span>; }), `${eng(r.need[i], 'W')} · ${pkgFor(r.need[i])}`])} />
    <Note>{tr("The source delivers")} {r.o.pin} dBm ({eng(r.pW, 'W')}{uiText(") into a matched pad. An open or shorted load moves the dissipation to other resistors. The rating covers the worst case with ×")}{r.o.margin}{" " + uiText("margin at 70 °C (thick film). Derate above 70 °C.")}</Note>
  </>
);
const specCard = (r: AttenResult, copy: () => void) => (
  <>
    <Spec rows={[...r.vals.map((v, i) => ({ k: r.ex.names[i], v: <><b>{eng(v, 'Ω', 3)}</b> ±{r.o.tol} %, ≥ <b>{eng(r.need[i], 'W')}</b> ({pkgFor(r.need[i])})</> })),
      { k: 'Type', v: r.o.fmax > 500e6 ? 'thin film / RF chip resistors' : 'thick or thin film' },
      { k: 'Parasitics', v: `ESL ${eng(r.o.esl, 'H')}, Cp ${eng(r.o.cp, 'F')} each` }]} />
    <Acts><Btn onClick={copy}>{tr("Copy")}</Btn></Acts>
  </>
);

const plotFreq = (r: AttenResult, full: boolean, w?: number, h = 190) => (
  <><Legend items={[['#FF6B00', 'attenuation'], ['#3B82F6', 'return loss, port 1'], ['#888', 'ideal resistors', true]]} />
    <Plot fill={full} o={{ w, h, logx: true, series: [{ pts: r.FF.map(f => [f, r.fw.att]), c: '#888', dash: '4 3', w: 1.2 }, { pts: r.FF.map((f, i) => [f, r.fr[i].att]), c: '#FF6B00' }, { pts: r.FF.map((f, i) => [f, Math.min(r.fr[i].rl, 60)]), c: '#3B82F6' }],
      xl: 'frequency', yl: 'dB', fx: v => eng(v, 'Hz', 2), fy: v => v.toFixed(0), yr: [0, 60], hl: [{ y: 20, c: '#EF4444', t: 'RL 20 dB' }], vl: r.fBad ? [{ x: r.fBad, c: '#F59E0B', t: `off by ${eng(r.fBad, 'Hz')}` }] : [] }} /></>
);
const plotHist = (r: AttenResult, full: boolean, w?: number, h = 190) => {
  const m = attSpread(r) * 1.15 || 0.01;
  return <><Legend items={[['#FF6B00', `attenuation, ${r.att.length} draws at ±${r.o.tol} %`]]} />
    <Plot fill={full} o={{ w, h, series: [{ pts: histPts(r.att, r.fw.att - m, r.fw.att + m, 34), c: '#FF6B00', area: true, w: 1.4 }], xl: 'attenuation (dB)', yl: 'count', fx: v => v.toFixed(3), fy: v => v.toFixed(0), y0fix: 0, vl: [{ x: r.ex.db, c: '#22C55E', t: 'asked' }] }} /></>;
};
const plotIso = (r: AttenResult, full: boolean, w?: number, h = 190) => {
  const ideal = r.LR.map(x => [x, Math.min(x + 2 * r.fw.att, 60)] as [number, number]), at10 = r.isoHi[r.LR.indexOf(10)] ?? r.isoHi[0];
  return <><Legend items={[['#FF6B00', `load above ${eng(r.z2, 'Ω')}`], ['#3B82F6', `load below ${eng(r.z2, 'Ω')}`, true], ['#888', 'load RL + 2 × attenuation', true]]} />
    <Plot fill={full} o={{ w, h, series: [{ pts: ideal, c: '#888', dash: '3 3', w: 1.2 }, { pts: r.isoLo.map(p => [p[0], Math.min(p[1], 60)]), c: '#3B82F6', dash: '5 4', w: 1.6 }, { pts: r.isoHi.map(p => [p[0], Math.min(p[1], 60)]), c: '#FF6B00' }],
      xl: 'return loss of the load (dB)', yl: 'return loss at port 1 (dB)', fx: v => v.toFixed(0), fy: v => v.toFixed(0), yr: [0, 62], xr: [0, 30], pts: [{ x: 10, y: Math.min(at10[1], 60), c: '#FF6B00', t: `load RL 10 dB (VSWR 1.92) gives ${at10[1].toFixed(1)} dB` }] }} /></>;
};
const plotAcross = (r: AttenResult, full: boolean, w?: number, h = 190) => {
  if (!r.across.length) {
    const rho = Math.max(r.z1, r.z2) / Math.min(r.z1, r.z2), pts = Array.from({ length: 80 }, (_, i) => { const x = 1.01 * Math.pow(20 / 1.01, i / 79); return [x, 20 * Math.log10(Math.sqrt(x) + Math.sqrt(x - 1))] as [number, number]; });
    return <><Legend items={[['#FF6B00', 'minimum loss, resistive match']]} />
      <Plot fill={full} o={{ w, h, logx: true, series: [{ pts, c: '#FF6B00' }], xl: 'impedance ratio Zh / Zl', yl: 'dB', fx: v => String(+v.toPrecision(2)), fy: v => v.toFixed(0), y0fix: 0, pts: [{ x: rho, y: r.ex.lmin, c: '#22C55E', t: `${eng(r.z1, 'Ω')} / ${eng(r.z2, 'Ω')}: ${r.ex.lmin.toFixed(2)} dB` }] }} /></>;
  }
  const cols: Record<string, string> = { E12: '#888', E24: '#3B82F6', E96: '#FF6B00' };
  return <><Legend items={r.across.map(a => [cols[a.sn], a.sn] as [string, string])} />
    <Plot fill={full} o={{ w, h, series: r.across.map(a => ({ pts: a.pts, c: cols[a.sn], w: a.sn === r.o.series ? 2 : 1.3 })), xl: 'attenuation asked (dB)', yl: 'error (dB)', fx: v => v.toFixed(0), fy: v => v.toFixed(2), hl: [{ y: 0, c: '#555', t: '' }], vl: [{ x: r.o.db, c: '#22C55E', t: `${r.o.db} dB` }] }} /></>;
};

export default function View(p: AdvViewProps) {
  const o = p.a as AttenState, full = p.full, tab = o.tab ?? 'design';
  const key = JSON.stringify({ ...o, tab: 0 });
  const r = useMemo(() => atSolve(o), [key]);
  const set = (patch: Partial<AttenState>) => p.set(patch);
  const head = <p.Head right={<HeadPills groups={[{ label: 'Pad', value: o.topo, options: [['pi', 'Pi'], ['t', 'T'], ['bt', 'Bridged T'], ['L', 'Minimum-loss L']], onChange: v => set(v === 'L' && o.z1 === o.z2 ? { topo: 'L', z1: 75, z2: 50 } : { topo: v as Topo }) }]} />} />;
  const tabs = [{ id: 'design', label: 'Design' }, { id: 'power', label: 'Power' }, { id: 'match', label: 'Match and tolerance' }, { id: 'freq', label: 'Frequency' }, { id: 'verify', label: 'Verify in simulation' }];

  const grpSpec = <Group key="spec" title={tr("Pad")} badge={r.bad ? 'Cannot be built' : 'OK'} badgeState={r.bad ? 'bad' : 'ok'}>
    <F3>
      <Num label={o.topo === 'L' ? uiText("Loss") : uiText("Attenuation")} unit="dB" value={o.topo === 'L' ? r.ex.lmin : o.db} solved={o.topo === 'L'} onChange={x => set({ db: x })} />
      <Num label={tr("Port 1 Z")} unit="Ω" value={o.z1} min={0} onChange={x => set({ z1: x })} />
      {o.topo !== 'bt' && <Num label={tr("Port 2 Z")} unit="Ω" value={o.z2} min={0} onChange={x => set({ z2: x })} />}
    </F3>
    <Choice label={tr("Values")} value={o.series} options={SERIES} onChange={v => set({ series: v })} />
    <div class="adv-at-gap"><F3><Num label={tr("Tolerance")} unit="±%" value={o.tol} onChange={x => set({ tol: x })} /></F3></div>
  </Group>;
  const grpPw = <Group key="pw" title={tr("Power")}>
    <F3><Num label={tr("Input power")} unit="dBm" value={o.pin} onChange={x => set({ pin: x })} /><Num label={tr("Margin")} unit="×" value={o.margin} onChange={x => set({ margin: x })} /></F3>
    <Choice label={tr("Package")} value={o.pkg} options={PADPKG_ORDER.map(k => [k, k] as [string, string])} onChange={v => set({ pkg: v })} />
  </Group>;
  const grpHf = <Group key="hf" title={tr("Frequency")}>
    <F3><Num label={uiText("Up to")} unit="GHz" scale={1e9} value={o.fmax} onChange={x => set({ fmax: x })} /><Num label={tr("ESL each")} unit="nH" scale={1e-9} value={o.esl} onChange={x => set({ esl: x })} /><Num label={tr("Cp each")} unit="pF" scale={1e-12} value={o.cp} onChange={x => set({ cp: x })} /></F3>
    <Note>{tr("Typical package values. Enter datasheet values where known.")}</Note>
    <Choice label={tr("Monte Carlo distribution")} value={o.dist} options={DIST} onChange={v => set({ dist: v })} />
  </Group>;
  const order: Record<string, string[]> = { design: ['spec', 'pw'], power: ['pw', 'spec'], match: ['spec', 'hf'], freq: ['hf', 'spec'], verify: ['spec', 'pw'] };
  const all: Record<string, any> = { spec: grpSpec, pw: grpPw, hf: grpHf };
  const inputs = (full ? ['spec', 'pw', 'hf'] : order[tab] ?? order.design).map(k => all[k]);

  if (r.bad) {
    return <>{head}<AdvShell full={full} tabs={tabs.map(t => ({ ...t, status: t.id === 'design' ? 'bad' as const : '' as const }))} tab={tab} setTab={t => set({ tab: t })} inputs={inputs}
      panels={<Card title={tr("Result")} span={full ? undefined : 2}><div class="adv-warn adv-at-bad">{atWhyBad(r)}</div></Card>} /></>;
  }
  const ch = atChecks(r), cw = worstOf(ch), W = atWarnings(r);
  const place = (k: 'ac' | 'par' | 'worst' | 'plain') => p.place({ ac: 'Place and run AC', par: 'Place and run with parasitics', worst: 'Place and run worst case', plain: 'Place circuit' }[k], ctx => placeOps(r, ctx.placeAt, k === 'par' ? 'par' : k === 'worst' ? 'worst' : 'sin'),
    k === 'ac' ? placeOpen(r) : k === 'par' ? parOpen(r) : k === 'worst' ? worstOpen(r) : { view: 'schematic', note: 'Placed the pad with its source and load, and probes IN and OUT.' });
  const copy = () => { try { void navigator.clipboard?.writeText([`${TOPO_NAME[r.topo]} pad, ${r.fw.att.toFixed(3)} dB, ${eng(r.z1, 'Ω')} to ${eng(r.z2, 'Ω')}`, ...r.vals.map((v, i) => `${r.ex.names[i]}: ${eng(v, 'Ω', 4)}, ${eng(r.need[i], 'W')}`)].join('\n')); } catch { /* no clipboard */ } };
  const titleCircuit = `Circuit, ${TOPO_NAME[r.topo]} pad`;
  const verify = <>
    <Table left={[2]} head={['Check', 'Calculator', 'Analysis, measurement', 'Limit']} rows={[
      ['Gain of V(OUT) at 1 kHz', `${voutGainDb(r).toFixed(3)} dB`, `AC with a source of ${eng(r.z1, 'Ω')}, load of ${eng(r.z2, 'Ω')}`, '± 0.02 dB'],
      ['Input match', `${Math.min(r.fw.rl, 99).toFixed(1)} dB RL`, 'AC, gain of V(IN): 20·log|Zin / (Z1 + Zin)|', '± 0.05 dB'],
      [`Gain of V(OUT) at ${eng(o.fmax, 'Hz')}`, `${parGains(r, o.fmax).out.toFixed(2)} dB`, `Parasitics run: AC to ${eng(o.fmax, 'Hz')}, esl and cp on each pad resistor`, '± 0.05 dB'],
      ['Gain of V(OUT), worst case', `${worstGains(r).min.toFixed(3)} … ${worstGains(r).max.toFixed(3)} dB`, `Worst case: AC, tol ${o.tol} % on each pad resistor`, 'every corner inside'],
      ['Power per resistor', eng(Math.max(...r.worstP), 'W'), 'calculator only: V²/R from the node voltages the AC run checks, for four load cases', '–'],
    ]} />
    <Acts><Btn pri onClick={() => place('ac')}>{tr("Place and run AC")}</Btn><Btn onClick={() => place('par')}>{tr("Place and run with parasitics")}</Btn><Btn onClick={() => place('worst')}>{tr("Place and run worst case")}</Btn><Btn onClick={() => place('plain')}>{tr("Place circuit")}</Btn></Acts>
    <Note>Gain of V(OUT) = pad attenuation + 6.02 dB of the matched source{r.z1 !== r.z2 ? " " + uiText("and the impedance step 10·log(Z1/Z2)") : ''}{uiText(". The run marks each measurement pass or fail.")}</Note>
  </>;
  let panels: any;
  if (full) panels = <>
    <Card title={tr("Result")}><Tiles items={tiles(r)} /><div class="adv-scroll"><Warn items={W} />{notes(r)}</div></Card>
    <Card title={titleCircuit} scroll>{schematic(r)}{seriesTable(r)}</Card>
    <Card title={tr("Parts")} scroll>{specCard(r, copy)}</Card>
    <Card title={tr("Input match vs load match")} fit>{plotIso(r, true)}</Card>
    <Card title={uiText("Power per resistor")} scroll>{powerTable(r)}</Card>
    <Card title={tr("Checks")} right={<StateWord rows={ch} />} scroll><RowChecks rows={ch} /><Acts><Btn pri onClick={() => place('ac')}>{tr("Place and run AC")}</Btn><Btn onClick={() => place('worst')}>{tr("Place and run worst case")}</Btn></Acts></Card>
    <Card title={tr("Response with parasitics")} fit>{plotFreq(r, true)}</Card>
    <Card title={tr("Attenuation spread")} fit>{plotHist(r, true)}</Card>
    <Card title={r.topo === 'L' ? uiText("Minimum loss vs impedance ratio") : uiText("Error across settings")} fit>{plotAcross(r, true)}</Card>
  </>;
  else if (tab === 'design') panels = <>
    <Card title={tr("Result")} span={2}><Tiles items={tiles(r)} /><Warn items={W} /></Card>
    <Card title={titleCircuit}>{schematic(r)}</Card>
    <Card title={tr("Parts")}>{specCard(r, copy)}</Card>
    <Card title={uiText("Values by series")} span={2}>{seriesTable(r)}</Card>
  </>;
  else if (tab === 'power') panels = <><Card title={uiText("Power per resistor")} span={2}>{powerTable(r)}</Card><Card title={tr("Checks")} span={2} right={<StateWord rows={ch} />}><RowChecks rows={ch} /></Card></>;
  else if (tab === 'match') panels = <>
    <Card title={tr("Input match vs load match")}>{plotIso(r, false, 520, 240)}</Card>
    <Card title={tr("Attenuation spread")}>{plotHist(r, false, 520, 240)}</Card>
    <Card title={uiText("Values by series")} span={2}>{seriesTable(r)}</Card>
    <Card title={r.topo === 'L' ? uiText("Minimum loss vs impedance ratio") : uiText("Error across settings")} span={2}>{plotAcross(r, false, 1000, 220)}</Card>
  </>;
  else if (tab === 'freq') panels = <Card title={tr("Response with parasitics")} span={2}>{plotFreq(r, false, 1000, 300)}</Card>;
  else panels = <Card title={tr("Calculator vs simulation")} span={2}>{verify}</Card>;
  const pw = r.need.every(n => n <= PADPKG[o.pkg].p) ? 'ok' : 'warn';
  const dots: Record<string, any> = { design: cw, power: pw, match: Math.min(...r.rls) >= 20 ? 'ok' : 'warn', freq: r.fBad && r.fBad < o.fmax ? 'warn' : 'ok', verify: '' };
  return <>{head}<AdvShell full={full} tabs={tabs.map(t => ({ ...t, status: dots[t.id] }))} tab={tab} setTab={t => set({ tab: t })} inputs={inputs} panels={panels} /></>;
}
