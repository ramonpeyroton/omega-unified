import { useMemo, useRef, useState } from 'react';
import { Copy, FlipHorizontal2, Plus, RotateCw, Trash2, Undo2 } from 'lucide-react';
import { MODULE_TYPES, MODULE_STATES, fmtFtIn, parseFtIn, normalizeModule, newId } from '../../lib/sow/model';

// One area of the job drawn to scale (inches) out of movable modules.
// View mode is used on the sheets and when printing; with `editable` the
// modules can be dragged, resized, rotated, renamed, added and removed.

const INK = '#2c2c2a';
const C = {
  existing: { fill: '#4a4a47', stroke: '#2c2c2a', soft: '#f1ede6' },
  new:      { fill: '#E8732A', stroke: '#b4500f', soft: '#fdeadc' },
  remove:   { fill: '#fbdcdc', stroke: '#c0392b', soft: '#fbdcdc' },
};

function Shape({ m, u, T }) {
  const { w, h, type } = m;
  const c = C[m.state] || C.existing;
  const dash = m.state === 'remove' ? `${u * 1.6} ${u}` : undefined;
  const line = { stroke: m.state === 'existing' ? INK : c.stroke, strokeWidth: u * 0.32, strokeDasharray: dash };
  switch (type) {
    case 'wall':
      return <rect width={w} height={h} fill={c.fill} stroke={m.state === 'remove' ? c.stroke : 'none'} strokeWidth={u * 0.3} strokeDasharray={dash} />;
    case 'partition':
      return <rect width={w} height={h} fill={m.state === 'remove' ? c.fill : '#6b3fa0'} stroke={m.state === 'remove' ? c.stroke : 'none'} strokeWidth={u * 0.3} strokeDasharray={dash} />;
    case 'door':
      return (
        <g>
          <rect x={0} y={-T - 0.5} width={w} height={T + 1} fill="#fff" />
          <rect width={w} height={h} fill="transparent" />
          <line x1={0} y1={0} x2={0} y2={h} stroke={m.state === 'existing' ? '#4a4a47' : c.stroke} strokeWidth={u * 0.7} strokeLinecap="round" />
          <path d={`M0 ${h}A${w} ${h} 0 0 0 ${w} 0`} fill="none" stroke={m.state === 'existing' ? '#4a4a47' : c.stroke} strokeWidth={u * 0.25} strokeDasharray={`${u} ${u}`} />
        </g>
      );
    case 'opening':
      return <rect width={w} height={h} fill="#fff" stroke="#8a8a86" strokeWidth={u * 0.25} strokeDasharray={`${u} ${u}`} />;
    case 'window':
      return <g><rect width={w} height={h} fill="#eef6fa" stroke="#1f5f86" strokeWidth={u * 0.3} /><line x1={0} y1={h / 2} x2={w} y2={h / 2} stroke="#1f5f86" strokeWidth={u * 0.2} /></g>;
    case 'toilet':
      return <g fill="#fff" {...line}><rect x={w * 0.08} y={0} width={w * 0.84} height={h * 0.26} rx={u * 0.6} /><ellipse cx={w / 2} cy={h * 0.63} rx={w * 0.4} ry={h * 0.35} /></g>;
    case 'urinal':
      return <g fill="#fff" {...line}><rect x={0} y={0} width={w} height={h * 0.3} rx={u * 0.5} /><ellipse cx={w / 2} cy={h * 0.6} rx={w * 0.36} ry={h * 0.36} /></g>;
    case 'sink':
      return <g {...line}><rect width={w} height={h} rx={u * 0.8} fill={c.soft} /><ellipse cx={w / 2} cy={h * 0.56} rx={w * 0.32} ry={h * 0.28} fill="#fff" /><circle cx={w / 2} cy={h * 0.14} r={u * 0.6} fill={INK} stroke="none" /></g>;
    case 'vanity': {
      const n = w >= 54 ? 2 : 1;
      return (
        <g {...line}>
          <rect width={w} height={h} fill={c.soft} />
          {Array.from({ length: n }, (_, i) => <ellipse key={i} cx={(w * (i + 0.5)) / n} cy={h * 0.55} rx={Math.min(w / n * 0.3, h * 0.42)} ry={h * 0.3} fill="#fff" />)}
        </g>
      );
    }
    case 'tub':
      return <g {...line}><rect width={w} height={h} fill="#fff" /><rect x={w * 0.06} y={h * 0.12} width={w * 0.88} height={h * 0.76} rx={Math.min(w, h) * 0.2} fill="#eef6fa" /></g>;
    case 'shower':
      return <g {...line}><rect width={w} height={h} fill="#eaf3f8" /><path d={`M0 0L${w} ${h}M${w} 0L0 ${h}`} strokeWidth={u * 0.15} /><circle cx={w / 2} cy={h / 2} r={u * 1.1} fill="#fff" /></g>;
    case 'niche':
      return <rect width={w} height={h} fill="#dfe9ee" stroke="#1f5f86" strokeWidth={u * 0.3} />;
    case 'mirror':
      return <g><rect width={w} height={h} fill="#eef6fa" stroke="#1f5f86" strokeWidth={u * 0.35} /><path d={`M${w * 0.12} ${h * 0.7}L${w * 0.3} ${h * 0.25}M${w * 0.22} ${h * 0.8}L${w * 0.45} ${h * 0.25}`} stroke="#9cc3d8" strokeWidth={u * 0.25} /></g>;
    case 'light':
      return <g stroke="#8a5b00" strokeWidth={u * 0.28}><circle cx={w / 2} cy={h / 2} r={w / 2} fill="#ffd54a" /><path d={`M0 ${h / 2}H${w}M${w / 2} 0V${h}`} /></g>;
    case 'sconce':
      return <rect width={w} height={h} rx={h / 2} fill="#ffd54a" stroke="#8a5b00" strokeWidth={u * 0.28} />;
    case 'fan':
      return <g stroke="#1f5f86" strokeWidth={u * 0.28}><rect width={w} height={h} fill="#cfe6f5" /><circle cx={w / 2} cy={h / 2} r={Math.min(w, h) * 0.32} fill="#fff" /><path d={`M${w * 0.3} ${h * 0.3}L${w * 0.7} ${h * 0.7}M${w * 0.7} ${h * 0.3}L${w * 0.3} ${h * 0.7}`} /></g>;
    case 'vent':
      return <g stroke="#1f5f86" strokeWidth={u * 0.25}><rect width={w} height={h} fill="#e3f1f9" />{[0.25, 0.5, 0.75].map((f) => <line key={f} x1={w * 0.12} y1={h * f} x2={w * 0.88} y2={h * f} />)}</g>;
    case 'switch': case 'outlet': case 'gfci': {
      const r = Math.min(w, h) / 2;
      return (
        <g stroke={INK} strokeWidth={u * 0.25}>
          <circle cx={w / 2} cy={h / 2} r={r} fill={type === 'switch' ? '#fff' : type === 'gfci' ? '#d9f2e3' : '#fff7d6'} />
          {type === 'switch'
            ? <path d={`M${w * 0.3} ${h * 0.7}L${w * 0.7} ${h * 0.3}`} strokeWidth={u * 0.4} />
            : <path d={`M${w * 0.38} ${h * 0.3}V${h * 0.7}M${w * 0.62} ${h * 0.3}V${h * 0.7}`} strokeWidth={u * 0.35} />}
        </g>
      );
    }
    case 'tile': {
      const [tw, th] = String(m.tile || '').split('x').map(Number);
      const joints = [];
      if (tw > 0 && th > 0 && (w / tw) * (h / th) < 600) {
        for (let row = 0, y = h; y > 0; row++, y -= th) {
          const top = Math.max(0, y - th);
          joints.push(`M0 ${top}H${w}`);
          for (let x = row % 2 ? tw / 2 : tw; x < w; x += tw) joints.push(`M${x} ${top}V${y}`);
        }
      }
      return <g><rect width={w} height={h} fill="rgba(31,95,134,.13)" stroke="#1f5f86" strokeWidth={u * 0.3} strokeDasharray={joints.length ? undefined : `${u * 1.5} ${u}`} />{joints.length > 0 && <path d={joints.join('')} stroke="#7fa6bd" strokeWidth={u * 0.14} fill="none" />}</g>;
    }
    case 'floor':
      return <rect width={w} height={h} fill="rgba(232,115,42,.07)" stroke="#b4500f" strokeWidth={u * 0.25} strokeDasharray={`${u * 1.5} ${u}`} />;
    case 'label':
      return <rect width={w} height={h} fill="transparent" />;
    default:
      return <rect width={w} height={h} fill={c.soft} stroke={m.state === 'existing' ? INK : c.stroke} strokeWidth={u * 0.3} strokeDasharray={dash} />;
  }
}

function Dim({ x, y, len, vertical, text, u, fs, color = '#1f5f86' }) {
  const tick = u * 1.3;
  const label = text || fmtFtIn(len);
  const bw = label.length * fs * 0.6 + fs * 0.6;
  if (vertical) {
    const my = y + len / 2;
    return (
      <g>
        <path d={`M${x - tick} ${y}h${tick * 2}M${x - tick} ${y + len}h${tick * 2}M${x} ${y}V${y + len}`} stroke={color} strokeWidth={u * 0.22} fill="none" />
        <g transform={`rotate(-90 ${x} ${my})`}>
          <rect x={x - bw / 2} y={my - fs * 0.65} width={bw} height={fs * 1.3} fill="#fff" />
          <text x={x} y={my + fs * 0.36} fontSize={fs} fill={color} fontWeight="700" textAnchor="middle">{label}</text>
        </g>
      </g>
    );
  }
  const mx = x + len / 2;
  return (
    <g>
      <path d={`M${x} ${y - tick}v${tick * 2}M${x + len} ${y - tick}v${tick * 2}M${x} ${y}H${x + len}`} stroke={color} strokeWidth={u * 0.22} fill="none" />
      <rect x={mx - bw / 2} y={y - fs * 0.65} width={bw} height={fs * 1.3} fill="#fff" />
      <text x={mx} y={y + fs * 0.36} fontSize={fs} fill={color} fontWeight="700" textAnchor="middle">{label}</text>
    </g>
  );
}

const LABEL_COLOR = { tile: '#1f5f86', floor: '#8c3b2a', partition: '#6b3fa0', mirror: '#1f5f86' };

function ModuleLabel({ m, text, fs }) {
  if (!text || m.type === 'dim') return null;
  const lines = String(text).split('\n').slice(0, 3);
  const turned = m.rot === 90 || m.rot === 270;
  // Thin things (walls, partitions) get their label beside them, not on top.
  const thin = Math.min(m.w, m.h) < fs * 1.4 && m.type !== 'label';
  const cx = m.x + m.w / 2;
  const cy = m.y + m.h / 2 + (thin ? (turned ? 0 : fs * 1.5) : 0);
  const color = m.state === 'new' ? '#b4500f' : m.state === 'remove' ? '#c0392b' : (LABEL_COLOR[m.type] || INK);
  // Zones (tile, flooring) cover other things: their name sits in the bottom-left
  // corner so it does not land on top of what is inside the zone.
  if (MODULE_TYPES[m.type]?.zone && !m.rot) {
    const zx = m.x + fs * 0.7;
    const zy = m.y + m.h - fs * 0.8 - (lines.length - 1) * fs * 1.15;
    return (
      <text x={zx} y={zy} fontSize={fs} fontWeight="700" fill={color} stroke="#fff" strokeWidth={fs * 0.28} paintOrder="stroke" style={{ pointerEvents: 'none' }}>
        {lines.map((ln, i) => <tspan key={i} x={zx} dy={i ? fs * 1.15 : 0}>{ln}</tspan>)}
      </text>
    );
  }
  return (
    <text x={cx} y={cy - ((lines.length - 1) * fs * 1.15) / 2 + fs * 0.36} fontSize={fs} fontWeight="700" fill={color} textAnchor="middle"
      stroke="#fff" strokeWidth={fs * 0.28} paintOrder="stroke" style={{ pointerEvents: 'none' }}
      transform={thin && turned ? `rotate(-90 ${cx} ${cy}) translate(0 ${-fs * 1.3})` : undefined}>
      {lines.map((ln, i) => <tspan key={i} x={cx} dy={i ? fs * 1.15 : 0}>{ln}</tspan>)}
    </text>
  );
}

export default function Drawing({ area, labels, editable = false, onChange, className = '' }) {
  const svgRef = useRef(null);
  const drag = useRef(null);
  const [selId, setSelId] = useState(null);
  const [live, setLive] = useState(null); // modules while dragging
  const [undo, setUndo] = useState([]);
  const [adding, setAdding] = useState(false);

  const W = area.w; const H = area.h;
  const u = Math.max(W, H) / 100;
  const fs = u * 1.9;
  const elev = area.kind === 'elevation';
  const T = elev ? 0 : Math.max(4, u * 2);
  const pad = { l: T + u * 8, t: T + u * 8, r: T + u * 3, b: T + u * 3 };
  const snap = Math.max(W, H) > 320 ? 2 : 1;
  const modules = live || area.modules || [];
  const sel = modules.find((m) => m.id === selId) || null;
  const ordered = useMemo(() => {
    const z = (m) => (MODULE_TYPES[m.type]?.zone ? 0 : m.type === 'dim' || m.type === 'label' ? 3 : m.type === 'wall' || m.type === 'door' || m.type === 'opening' ? 2 : 1);
    return [...modules].sort((a, b) => z(a) - z(b));
  }, [modules]);

  const commit = (next) => {
    setUndo((s) => [...s.slice(-39), area.modules || []]);
    onChange?.({ ...area, modules: next });
  };
  const patchSel = (fields) => { if (sel) commit(modules.map((m) => (m.id === sel.id ? normalizeModule({ ...m, ...fields }) : m))); };

  const point = (e) => {
    const pt = svgRef.current.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    return pt.matrixTransform(svgRef.current.getScreenCTM().inverse());
  };
  const down = (e, m, mode) => {
    if (!editable) return;
    e.stopPropagation();
    setSelId(m.id);
    try { svgRef.current.setPointerCapture(e.pointerId); } catch { /* older browsers */ }
    drag.current = { id: m.id, mode, start: point(e), orig: { ...m }, moved: false };
  };
  const move = (e) => {
    const d = drag.current;
    if (!d) return;
    const p = point(e);
    let dx = p.x - d.start.x; let dy = p.y - d.start.y;
    if (!d.moved && Math.hypot(dx, dy) < u * 0.6) return;
    d.moved = true;
    const o = d.orig;
    const round = (v) => Math.round(v / snap) * snap;
    let next;
    if (d.mode === 'move') {
      next = { ...o, x: round(o.x + dx), y: round(o.y + dy) };
    } else if (o.type === 'dim') {
      next = { ...o, w: Math.max(6, round(o.w + (o.rot === 90 ? dy : dx))) };
    } else {
      // Resize in the module's own (rotated) frame, keeping its top-left corner still.
      const a = (-o.rot * Math.PI) / 180;
      const lx = dx * Math.cos(a) - dy * Math.sin(a);
      const ly = dx * Math.sin(a) + dy * Math.cos(a);
      let w = Math.max(2, round(o.w + lx));
      let h = Math.max(2, round(o.h + ly));
      if (MODULE_TYPES[o.type]?.square) h = w;
      const r = (o.rot * Math.PI) / 180;
      const rot = (vx, vy) => ({ x: vx * Math.cos(r) - vy * Math.sin(r), y: vx * Math.sin(r) + vy * Math.cos(r) });
      const corner = rot(-o.w / 2, -o.h / 2);
      const px = o.x + o.w / 2 + corner.x; const py = o.y + o.h / 2 + corner.y;
      const nc = rot(-w / 2, -h / 2);
      next = { ...o, w, h, x: Math.round(px - nc.x - w / 2), y: Math.round(py - nc.y - h / 2) };
    }
    setLive((area.modules || []).map((m) => (m.id === d.id ? next : m)));
  };
  const up = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.moved && live) commit(live);
    setLive(null);
  };
  const onKey = (e) => {
    if (!editable || !sel || ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
    const step = e.shiftKey ? 6 : 1;
    const by = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (by) { e.preventDefault(); patchSel({ x: sel.x + by[0], y: sel.y + by[1] }); }
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); commit(modules.filter((m) => m.id !== sel.id)); setSelId(null); }
  };
  const add = (type) => {
    const def = MODULE_TYPES[type];
    const m = normalizeModule({ id: newId('m'), type, x: Math.round(W / 2 - def.w / 2), y: Math.round(H / 2 - (def.h || 0) / 2), w: def.w, h: def.h, state: 'new', label: type === 'label' ? 'TEXT' : '' });
    commit([...modules, m]);
    setSelId(m.id); setAdding(false);
  };

  const svg = (
    <svg ref={svgRef} viewBox={`${-pad.l} ${-pad.t} ${W + pad.l + pad.r} ${H + pad.t + pad.b}`} xmlns="http://www.w3.org/2000/svg"
      fontFamily="Inter,Arial,sans-serif" className="w-full h-auto select-none" style={{ maxHeight: editable ? '70vh' : undefined }}
      onPointerMove={move} onPointerUp={up} onPointerCancel={up} onPointerDown={() => editable && setSelId(null)}>
      {elev
        ? <g><rect x={0} y={0} width={W} height={H} fill="#fbf9f6" stroke={INK} strokeWidth={u * 0.5} /><line x1={-u * 2} y1={H} x2={W + u * 2} y2={H} stroke={INK} strokeWidth={u * 0.9} /></g>
        : <g><rect x={-T} y={-T} width={W + 2 * T} height={H + 2 * T} fill="#4a4a47" /><rect x={0} y={0} width={W} height={H} fill="#fff" /></g>}
      {ordered.map((m) => {
        const isSel = editable && m.id === selId;
        if (m.type === 'dim') {
          const vertical = m.rot === 90;
          return (
            <g key={m.id} onPointerDown={(e) => down(e, m, 'move')} style={editable ? { cursor: 'move', touchAction: 'none' } : undefined}>
              <rect x={vertical ? m.x - u * 2 : m.x} y={vertical ? m.y : m.y - u * 2} width={vertical ? u * 4 : m.w} height={vertical ? m.w : u * 4} fill="transparent" />
              <Dim x={m.x} y={m.y} len={m.w} vertical={vertical} text={labels?.[m.id] || m.label} u={u} fs={fs * 0.92} color={isSel ? '#E8732A' : '#1f5f86'} />
              {isSel && <circle cx={vertical ? m.x : m.x + m.w} cy={vertical ? m.y + m.w : m.y} r={u * 1.6} fill="#E8732A" stroke="#fff" strokeWidth={u * 0.3} onPointerDown={(e) => down(e, m, 'size')} style={{ cursor: 'nwse-resize', touchAction: 'none' }} />}
            </g>
          );
        }
        const tf = `translate(${m.x} ${m.y}) rotate(${m.rot} ${m.w / 2} ${m.h / 2})${m.flip ? ` translate(${m.w} 0) scale(-1 1)` : ''}`;
        return (
          <g key={m.id}>
            <g transform={tf} onPointerDown={(e) => down(e, m, 'move')} style={editable ? { cursor: 'move', touchAction: 'none' } : undefined}>
              <Shape m={m} u={u} T={T} />
              {isSel && <rect x={-u * 0.6} y={-u * 0.6} width={m.w + u * 1.2} height={m.h + u * 1.2} fill="none" stroke="#2563eb" strokeWidth={u * 0.3} strokeDasharray={`${u} ${u * 0.6}`} />}
              {isSel && MODULE_TYPES[m.type]?.resizable && (
                <circle cx={m.w} cy={m.h} r={u * 1.6} fill="#2563eb" stroke="#fff" strokeWidth={u * 0.3} onPointerDown={(e) => down(e, m, 'size')} style={{ cursor: 'nwse-resize', touchAction: 'none' }} />
              )}
            </g>
            <ModuleLabel m={m} text={labels?.[m.id] || m.label} fs={m.type === 'floor' || m.type === 'tile' ? fs : fs * 0.86} />
          </g>
        );
      })}
      <Dim x={0} y={-T - u * 4.2} len={W} text={fmtFtIn(W)} u={u} fs={fs} />
      <Dim x={-T - u * 4.2} y={0} len={H} vertical text={fmtFtIn(H)} u={u} fs={fs} />
    </svg>
  );

  if (!editable) return <div className={className}>{svg}</div>;

  return (
    <div className={className} tabIndex={0} onKeyDown={onKey} style={{ outline: 'none' }}>
      <div className="flex flex-wrap items-center gap-2 mb-2">
        <div className="relative">
          <button type="button" onClick={() => setAdding((v) => !v)} className="inline-flex items-center gap-1.5 h-10 px-3 rounded-lg bg-omega-charcoal text-white text-sm font-semibold">
            <Plus className="w-4 h-4" /> Add item
          </button>
          {adding && (
            <div className="absolute z-20 mt-1 w-[min(92vw,26rem)] grid grid-cols-3 gap-1 p-2 bg-white border border-gray-200 rounded-xl shadow-xl">
              {Object.entries(MODULE_TYPES).map(([id, t]) => (
                <button key={id} type="button" onClick={() => add(id)} className="text-left text-xs font-medium px-2 py-2 rounded-lg hover:bg-omega-pale text-omega-charcoal">{t.label}</button>
              ))}
            </div>
          )}
        </div>
        <button type="button" disabled={!undo.length} onClick={() => { const prev = undo[undo.length - 1]; setUndo((s) => s.slice(0, -1)); onChange?.({ ...area, modules: prev }); setSelId(null); }}
          className="inline-flex items-center gap-1.5 h-10 px-3 rounded-lg border border-gray-300 text-sm font-semibold text-omega-charcoal disabled:opacity-40">
          <Undo2 className="w-4 h-4" /> Undo
        </button>
        <RoomSize area={area} onChange={onChange} />
        <span className="text-xs text-omega-stone ml-auto hidden sm:inline">Drag to move · blue dot to resize · arrows to nudge</span>
      </div>
      <div className="rounded-xl border border-gray-200 bg-white p-2">{svg}</div>
      {sel && (
        <div className="mt-2 rounded-xl border border-blue-200 bg-blue-50/60 p-3 flex flex-wrap items-end gap-3">
          <div className="text-sm font-bold text-omega-charcoal w-full sm:w-auto sm:mr-2">{MODULE_TYPES[sel.type]?.label}</div>
          {sel.type !== 'dim' && (
            <Field label="Label" wide>
              <input value={sel.label} onChange={(e) => patchSel({ label: e.target.value })} className="h-10 w-full rounded-lg border border-gray-300 px-2 text-base" placeholder="optional" />
            </Field>
          )}
          <SizeField label={sel.type === 'dim' ? 'Length' : 'Width'} value={sel.w} onCommit={(v) => patchSel(MODULE_TYPES[sel.type]?.square ? { w: v, h: v } : { w: v })} />
          {sel.type !== 'dim' && !MODULE_TYPES[sel.type]?.square && <SizeField label={area.kind === 'elevation' ? 'Height' : 'Depth'} value={sel.h} onCommit={(v) => patchSel({ h: v })} />}
          {sel.type === 'tile' && (
            <Field label="Tile size (W x H)">
              <input value={sel.tile || ''} onChange={(e) => patchSel({ tile: e.target.value.replace(/[^0-9x.]/gi, '').toLowerCase() })} className="h-10 w-24 rounded-lg border border-gray-300 px-2 text-base" placeholder="24x12" />
            </Field>
          )}
          {sel.type !== 'dim' && sel.type !== 'label' && (
            <Field label="Status">
              <div className="flex rounded-lg border border-gray-300 overflow-hidden bg-white">
                {MODULE_STATES.map((s) => (
                  <button key={s} type="button" onClick={() => patchSel({ state: s })}
                    className={`h-10 px-3 text-xs font-bold capitalize ${sel.state === s ? (s === 'new' ? 'bg-omega-orange text-white' : s === 'remove' ? 'bg-red-600 text-white' : 'bg-omega-charcoal text-white') : 'text-omega-slate'}`}>{s}</button>
                ))}
              </div>
            </Field>
          )}
          <div className="flex gap-1.5">
            <IconBtn title={sel.type === 'dim' ? 'Horizontal / vertical' : 'Rotate'} onClick={() => patchSel({ rot: sel.type === 'dim' ? (sel.rot === 90 ? 0 : 90) : (sel.rot + 90) % 360 })}><RotateCw className="w-4 h-4" /></IconBtn>
            {sel.type === 'door' && <IconBtn title="Flip hinge side" onClick={() => patchSel({ flip: !sel.flip })}><FlipHorizontal2 className="w-4 h-4" /></IconBtn>}
            <IconBtn title="Duplicate" onClick={() => { const c = { ...sel, id: newId('m'), x: sel.x + 6, y: sel.y + 6 }; commit([...modules, c]); setSelId(c.id); }}><Copy className="w-4 h-4" /></IconBtn>
            <IconBtn title="Delete" danger onClick={() => { commit(modules.filter((m) => m.id !== sel.id)); setSelId(null); }}><Trash2 className="w-4 h-4" /></IconBtn>
          </div>
        </div>
      )}
    </div>
  );
}

function Field({ label, wide, children }) {
  return <label className={`block ${wide ? 'flex-1 min-w-[10rem]' : ''}`}><span className="block text-[11px] font-semibold uppercase tracking-wide text-omega-stone mb-1">{label}</span>{children}</label>;
}

function IconBtn({ title, danger, onClick, children }) {
  return <button type="button" title={title} aria-label={title} onClick={onClick} className={`h-10 w-10 inline-flex items-center justify-center rounded-lg border bg-white ${danger ? 'border-red-200 text-red-600' : 'border-gray-300 text-omega-charcoal'}`}>{children}</button>;
}

// Feet-and-inches box: shows 5'11", accepts 5'11, 5 11, 71" or 5.5 (feet).
function SizeField({ label, value, onCommit }) {
  const [text, setText] = useState(null);
  const bad = text !== null && parseFtIn(text) == null;
  const done = () => { const v = parseFtIn(text); if (text !== null && v != null && v > 0 && v !== value) onCommit(v); setText(null); };
  return (
    <Field label={label}>
      <input value={text ?? fmtFtIn(value)} onFocus={(e) => { setText(fmtFtIn(value)); e.target.select(); }} onChange={(e) => setText(e.target.value)} onBlur={done}
        onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); }}
        className={`h-10 w-24 rounded-lg border px-2 text-base ${bad ? 'border-red-400 bg-red-50' : 'border-gray-300'}`} />
    </Field>
  );
}

function RoomSize({ area, onChange }) {
  return (
    <div className="flex items-end gap-2">
      <SizeField label={area.kind === 'elevation' ? 'Wall length' : 'Room width'} value={area.w} onCommit={(v) => onChange?.({ ...area, w: v })} />
      <SizeField label={area.kind === 'elevation' ? 'Ceiling height' : 'Room depth'} value={area.h} onCommit={(v) => onChange?.({ ...area, h: v })} />
    </div>
  );
}
