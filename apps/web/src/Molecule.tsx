import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import type { GLViewer } from "3dmol";
import { READERS, cubeHead, cubeValues, structureFormat, type Frame, type Vec, type Volume } from "@elabox/notemd";
import { limiter, type AssetRef } from "@elabox/protocol";
import {
  AXIS_COLORS,
  atomsOf,
  cellLines,
  corners,
  crosses,
  firstLevelOf,
  fit,
  flatten,
  lookAlong,
  packed,
  readWithLib,
  repeated,
  volumeBounds,
  volumeData,
  type Extent,
  type Lib,
  type Quaternion,
} from "./crystal.ts";
import { FigureCtx, Loading, Unreadable, useVersion } from "./Previews.tsx";
import {
  MAX_HOST_STRUCTURE_THUMB,
  MAX_THUMB,
  bytesOf,
  decodeText,
  onDowngrade,
  onTransport,
  readBytes,
} from "./rpc.ts";
import { Icon, IconButton, Segmented, toast, useAccess } from "./ui.tsx";
import { tr } from "./i18n.ts";

const MB = 1024 * 1024;
const MAX_STRUCTURE = 50 * MB;
const MAX_SOURCE = 256 * 1024;
/** No more cells are offered than hold this many atoms. */
const MAX_ATOMS = 20_000;
/** The longer side of a figure made from the view, in pixels. */
const FIGURE_PX = 2000;
const STEP_MS = 80;
/** A longer trajectory plays in larger steps. */
const MAX_STEPS = 300;
const ROLL_PER_PX = 0.45;

const STYLES = {
  ball: { stick: { radius: 0.11, doubleBondScaling: 0.65, tripleBondScaling: 0.42 }, sphere: { scale: 0.27 } },
  stick: { stick: { radius: 0.16 } },
  fill: { sphere: { scale: 1 } },
};
type Style = keyof typeof STYLES;
const ISOVALUES = ["0", "0.002", "0.02", "0.05"];
/** The lobes as GaussView draws them, in colours that everybody can tell apart. */
const LOBES = [
  { sign: 1, color: "#0041FF" },
  { sign: -1, color: "#FFF500" },
];
const AXES = ["a", "b", "c"] as const;
/** White in the dark too: what is seen is what goes into the note. */
const VIEWER = { backgroundColor: "white", backgroundAlpha: 1, antialias: true, disableFog: true };
const UNTURNED: Quaternion = [0, 0, 0, 1];
const ONCE: Vec = [1, 1, 1];

interface Loaded {
  lib: Lib;
  viewer: GLViewer;
  text: string;
  frames: Frame[];
  volume?: Volume & { values: Float32Array<ArrayBuffer>[] };
}

function read(lib: Lib, name: string, text: string): Pick<Loaded, "frames" | "volume"> {
  const format = structureFormat(name)!;
  if (format === "cube") {
    const head = cubeHead(text);
    return { frames: [head.frame], volume: { ...head.volume, values: cubeValues(text, head) } };
  }
  // a biological assembly of a protein mmCIF
  const rich = format === "cif" && /^_pdbx_struct_assembly/m.test(text);
  return { frames: format in READERS && !rich ? READERS[format as "cif"](text) : readWithLib(lib, format, text) };
}

function extentOf(values: Float32Array): Extent {
  let lo = values[0] ?? 0;
  let hi = lo;
  for (const x of values) {
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  return [lo, hi];
}
/** The surfaces at ±`level`, where the grid has values on both sides of it. */
export function addLobes(
  lib: Lib,
  v: GLViewer,
  volume: Volume,
  values: Float32Array<ArrayBuffer>,
  extent: Extent,
  level: number,
) {
  const data = volumeData(lib, volume, values);
  return LOBES.filter(({ sign }) => level > 0 && crosses(extent, sign * level)).map(({ sign, color }) =>
    v.addIsosurface(data, { isoval: sign * level, color, opacity: 0.85, smoothness: 6 }),
  );
}
/** What `make` gives, or why there is none: to throw while drawing would take the page down. */
function attempt<T>(make: () => T): T | Error {
  try {
    return make();
  } catch (e) {
    return e as Error;
  }
}
const pointsOf = ({ elements, xyz }: Frame) => elements.map((_, i) => [...xyz.subarray(i * 3, i * 3 + 3)] as Vec);

/** What is seen now, as large as a figure in print; the canvas is itself again before it is painted. */
function snapshot(v: GLViewer, box: HTMLElement): Uint8Array<ArrayBuffer> {
  const k = FIGURE_PX / Math.max(box.clientWidth, box.clientHeight) / Math.max(devicePixelRatio, 2);
  v.setWidth(box.clientWidth * k);
  v.setHeight(box.clientHeight * k);
  try {
    v.render();
    return bytesOf(v.pngURI().split(",")[1]!) as Uint8Array<ArrayBuffer>;
  } finally {
    v.resize();
    v.render();
  }
}

/** 3Dmol.js draws every viewer on one shared OffscreenCanvas, but only listens for `webglcontextlost` on each display canvas. */
function revive(v: GLViewer, signal: AbortSignal) {
  const renderer = v.getRenderer?.();
  const canvas = renderer?.getContext()?.canvas;
  if (!canvas || canvas === v.getCanvas()) return;
  const render = renderer.render.bind(renderer);
  renderer.render = (...args: Parameters<typeof render>) => {
    try {
      render(...args);
    } catch (e) {
      if (!renderer.isLost()) throw e; // lost while drawing: drawn again below
    }
  };
  canvas.addEventListener(
    "webglcontextlost",
    () => {
      if (signal.aborted) return;
      v.resize();
      if (v.getRenderer?.()?.getContext()?.canvas !== canvas) revive(v, signal);
    },
    { once: true, signal },
  );
}

/** Shift turns the picture in its plane and ⌘ or Ctrl moves it; any other drag is left to 3Dmol.js. */
function grab(e: ReactMouseEvent, viewer: RefObject<GLViewer | null>) {
  const v = viewer.current;
  if (!v || e.button !== 0 || !(e.shiftKey || e.metaKey || e.ctrlKey)) return;
  e.preventDefault();
  e.stopPropagation();
  const roll = e.shiftKey;
  let { clientX: x, clientY: y } = e;
  const drag = new AbortController();
  const move = (m: MouseEvent) => {
    if (viewer.current !== v || m.buttons === 0) return drag.abort();
    if (roll) v.rotate((x - m.clientX) * ROLL_PER_PX, "vz");
    else v.translateScene(m.clientX - x, m.clientY - y);
    ({ clientX: x, clientY: y } = m);
  };
  window.addEventListener("mousemove", move, { signal: drag.signal });
  window.addEventListener("mouseup", () => drag.abort(), { signal: drag.signal });
}

/** The structure as the viewer first shows it, and what has to stay in view of it. */
function drawThumb(lib: Lib, v: GLViewer, frame: Frame, volume: Loaded["volume"]): Vec[] {
  const scene = repeated(packed(frame) ?? frame, ONCE);
  flatten(v);
  v.addModel().addAtoms(atomsOf(lib, scene, true));
  v.setStyle({}, STYLES.ball);
  const points = pointsOf(scene);
  if (scene.cell) {
    // in a picture this small a line has to be as thick as a pixel, or parts of it are not drawn
    const longest = Math.max(...scene.cell.vectors.map((a) => Math.hypot(...a)));
    for (const l of cellLines(scene.cell, ONCE, Math.max(1, longest / 4))) v.addCylinder(l);
    points.push(...corners(scene.cell, ONCE));
  }
  const values = volume?.values[0];
  if (volume && values) {
    const extent = extentOf(values);
    const level = Number(firstLevelOf(extent));
    addLobes(lib, v, volume, values, extent, level);
    points.push(...volumeBounds(volume, values, level));
  }
  v.render();
  return points;
}

/** The largest structure a card draws. */
export const useMaxThumb = () => (useAccess() === "host" ? MAX_HOST_STRUCTURE_THUMB : MAX_THUMB);
const MAX_KEPT = 24;
const readInTurn = limiter(3);
/** The files drawn last, the latest at the end. */
const kept = new Map<string, Uint8Array>();
/** The files on their way, each read once for all who look at it. */
const inflight = new Map<string, { lookers: (() => boolean)[]; bytes: Promise<Uint8Array> }>();
let generation = 0;
const genListeners = new Set<() => void>();
export const forgetStructures = () => {
  generation++;
  kept.clear();
  inflight.clear();
  genListeners.forEach((f) => f());
};
onTransport(forgetStructures);
onDowngrade(forgetStructures);

class Stale extends Error {}

/** What is in a file of the host, read once, unless nobody looks any more or the host is another one. */
async function keptBytes(of: AssetRef, key: string, max: number, live: () => boolean): Promise<Uint8Array> {
  const mine = generation;
  const read = () => {
    const going = inflight.get(key);
    if (going) {
      going.lookers.push(live);
      return going.bytes;
    }
    const lookers = [live];
    const bytes = readInTurn(() => {
      if (generation !== mine || !lookers.some((l) => l())) throw new Stale();
      return readBytes(of, max, true);
    }).finally(() => {
      if (generation === mine) inflight.delete(key);
    });
    inflight.set(key, { lookers, bytes });
    return bytes;
  };
  const bytes =
    kept.get(key) ??
    (await read().catch((e: unknown) => {
      throw generation === mine ? e : new Stale();
    }));
  if (generation !== mine) throw new Stale();
  kept.delete(key);
  kept.set(key, bytes);
  let total = [...kept.values()].reduce((n, b) => n + b.length, 0);
  for (const [k, b] of kept) {
    if (total <= MAX_KEPT * MB && kept.size <= MAX_KEPT) break;
    kept.delete(k);
    total -= b.length;
  }
  if (!live()) throw new Stale();
  return bytes;
}

/** A mouse that has moved this many pixels turns the structure; one that has not, clicks. */
const DRAG_PX = 4;

/** A small structure to turn in place; a click opens it. Until then the wheel scrolls the page. */
export function StructureThumb({
  of,
  name,
  version,
  onOpen,
  onFail,
}: {
  of: AssetRef;
  name: string;
  version: string;
  onOpen: () => void;
  onFail: () => void;
}) {
  const gen = useSyncExternalStore(
    (f) => {
      genListeners.add(f);
      return () => genListeners.delete(f);
    },
    () => generation,
  );
  const max = useMaxThumb();
  const box = useRef<HTMLDivElement>(null);
  const viewer = useRef<GLViewer | null>(null);
  const [drawn, setDrawn] = useState(false);
  const [active, setActive] = useState(false);
  const key = JSON.stringify([of, version]);
  useEffect(() => {
    let live = true;
    const stop = new AbortController();
    let watch: ResizeObserver | undefined;
    const load = async () => {
      const [lib, bytes] = await Promise.all([
        import("3dmol/build/3Dmol.es6-min.js"),
        keptBytes(of, key, max, () => live),
      ]);
      const el = box.current;
      if (!live || !el) return;
      const { frames, volume } = read(lib, name, decodeText(bytes));
      const frame = frames.at(-1);
      if (!frame?.elements.length || frame.elements.length > MAX_ATOMS) throw new Error("no atoms, or too many");
      const v = lib.createViewer(el, VIEWER);
      if (!v) throw new Error("no WebGL");
      viewer.current = v;
      revive(v, stop.signal);
      const points = drawThumb(lib, v, frame, volume);
      fit(v, el, points, UNTURNED, 1.5);
      setDrawn(true);
      if (typeof ResizeObserver === "undefined") return;
      watch = new ResizeObserver(() => {
        if (!el.clientWidth || !el.clientHeight) return;
        v.resize();
        fit(v, el, points, v.getView().slice(4, 8) as Quaternion, 1.5);
      });
      watch.observe(el);
    };
    load().catch((e) => {
      if (live && !(e instanceof Stale)) onFail();
    });
    return () => {
      live = false;
      stop.abort();
      watch?.disconnect();
      viewer.current?.destroy();
      viewer.current = null;
      setDrawn(false);
    };
  }, [key, gen]);

  const press = (e: ReactMouseEvent) => {
    setActive(true);
    grab(e, viewer);
    if (e.button !== 0 || e.ctrlKey) return;
    const { clientX: x, clientY: y } = e;
    const still = new AbortController();
    const move = (m: MouseEvent) => {
      if (Math.hypot(m.clientX - x, m.clientY - y) >= DRAG_PX) still.abort();
    };
    const release = (m: MouseEvent) => {
      move(m);
      if (still.signal.aborted) return;
      still.abort();
      if (box.current) onOpen();
    };
    window.addEventListener("mousemove", move, { signal: still.signal });
    window.addEventListener("mouseup", release, { signal: still.signal });
  };
  return (
    // the name under it is the button for the keyboard
    <div
      className="mol-thumb"
      aria-hidden="true"
      onMouseDownCapture={press}
      onMouseLeave={() => setActive(false)}
      onWheelCapture={(e) => !active && e.stopPropagation()}
      // a finger scrolls past it, and a tap clicks
      onTouchStartCapture={(e) => e.stopPropagation()}
      onTouchMoveCapture={(e) => e.stopPropagation()}
    >
      <div ref={box} className="fill" />
      {!drawn && <Loading />}
    </div>
  );
}

/** A molecule or crystal to turn around, drawn as CCDC Mercury does. Until it is clicked the wheel scrolls the page; `large`, it zooms at once. */
export function Molecule({ of, name, large }: { of: AssetRef; name: string; large: boolean }) {
  const { version, size, error: missing } = useVersion(of);
  const box = useRef<HTMLDivElement>(null);
  /** The one that is there; gone before the shapes in it are taken out. */
  const viewer = useRef<GLViewer | null>(null);
  /** Where one looked from, for the file written again. */
  const view = useRef<number[] | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState(false);
  const [style, setStyle] = useState<Style>("ball");
  const [hydrogens, setHydrogens] = useState(true);
  const [framed, setFramed] = useState(true);
  const [pack, setPack] = useState(true);
  const [counts, setCounts] = useState(ONCE);
  /** `null` until one is chosen. */
  const [chosen, setChosen] = useState<string | null>(null);
  const [orbital, setOrbital] = useState(0);
  const [at, setAt] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [active, setActive] = useState(large);
  const [busy, setBusy] = useState(false);
  const insert = useContext(FigureCtx);

  useEffect(() => {
    if (missing || version === undefined) return;
    setError(null);
    if (size > MAX_STRUCTURE) return setError(`${MAX_STRUCTURE / MB} MB を超える構造ファイルは表示できません。`);
    let live = true;
    const stop = new AbortController();
    const load = async () => {
      const [lib, bytes] = await Promise.all([import("3dmol/build/3Dmol.es6-min.js"), readBytes(of, MAX_STRUCTURE)]);
      if (!live || !box.current) return;
      const text = decodeText(bytes);
      const structure = read(lib, name, text);
      if (!structure.frames.length) throw new Error("原子が見つかりません。ファイルの内容を確認してください。");
      if (structure.frames.some((f) => f.elements.length > MAX_ATOMS * 2))
        throw new Error("原子数が多すぎるため、3D 表示できません。");
      const v = lib.createViewer(box.current, VIEWER);
      if (!v) throw new Error("この環境では 3D 表示を使えません。");
      flatten(v);
      viewer.current = v;
      revive(v, stop.signal);
      setAt(structure.frames.length - 1); // how a calculation ended
      setOrbital((o) => (structure.volume ? Math.min(o, structure.volume.values.length - 1) : 0));
      setLoaded({ lib, viewer: v, text, ...structure });
    };
    load().catch((e: Error) => live && setError(e.message || "構造を読み取れません。"));
    return () => {
      live = false;
      stop.abort();
      if (viewer.current) view.current = viewer.current.getView();
      viewer.current?.destroy();
      viewer.current = null;
      setLoaded(null);
      setPlaying(false);
    };
  }, [version, missing]);

  const safeAt = loaded ? Math.min(at, loaded.frames.length - 1) : 0;
  const frame = loaded?.frames[safeAt];
  const effCounts = useMemo<Vec>(
    () => (!frame || frame.elements.length * counts[0] * counts[1] * counts[2] <= MAX_ATOMS ? counts : ONCE),
    [frame, counts],
  );
  const molecules = useMemo(() => attempt(() => (loaded && frame ? packed(frame) : null)), [loaded, frame]);
  const whole = molecules instanceof Error ? null : molecules;
  const built = useMemo(
    () => attempt(() => (loaded && frame ? repeated((pack && whole) || frame, effCounts) : null)),
    [loaded, frame, pack && whole, effCounts],
  );
  const scene = built instanceof Error ? null : built;
  const problem = error ?? (built instanceof Error ? built.message : null);
  const cell = (scene ?? frame)?.cell;

  useEffect(() => {
    if (!loaded || !scene) return;
    const { lib, viewer: v } = loaded;
    v.removeAllModels();
    v.addModel().addAtoms(atomsOf(lib, scene, hydrogens));
    v.setStyle({}, STYLES[style]);
    if (style === "stick") v.setStyle({ bonds: 0 }, STYLES.ball); // an ion has no stick to be seen by
    const lines = cell && framed ? cellLines(cell, effCounts).map((l) => v.addCylinder(l)) : [];
    v.render();
    return () => {
      if (viewer.current === v) lines.forEach((l) => v.removeShape(l));
    };
  }, [loaded, scene, style, hydrogens, framed, effCounts]);

  const volume = loaded?.volume;
  const safeOrbital = volume ? Math.min(orbital, volume.values.length - 1) : 0;
  const values = volume?.values[safeOrbital];
  const range = useMemo(() => (values?.length ? extentOf(values) : undefined), [values]);
  const first = firstLevelOf(range ?? [0, 0]);
  const iso = chosen ?? first;
  useEffect(() => {
    if (!loaded || !volume || !values || !range) return;
    const { lib, viewer: v } = loaded;
    const level = Number(iso);
    const lobes = addLobes(lib, v, volume, values, range, level);
    v.render();
    return () => {
      if (viewer.current === v) lobes.forEach((l) => v.removeShape(l));
    };
  }, [loaded, values, iso]);

  const look = (turn: Quaternion) => {
    if (!loaded || !scene) return;
    loaded.viewer.resize();
    const extra = cell
      ? corners(cell, effCounts)
      : volume && values
        ? volumeBounds(volume, values, Number(iso) || Number(first))
        : [];
    fit(loaded.viewer, box.current!, [...pointsOf(scene), ...extra], turn, 1.5);
    loaded.viewer.render();
  };
  useEffect(() => {
    if (!loaded || !scene) return;
    const v = loaded.viewer;
    look(view.current ? (view.current.slice(4, 8) as Quaternion) : UNTURNED);
    if (view.current) v.setView(view.current);
    view.current = null;
  }, [loaded, !scene]);
  const repeat = (axis: number, n: number) => setCounts(() => effCounts.map((x, k) => (k === axis ? n : x)) as Vec);
  // another orbital may reach further than the one before
  useEffect(() => {
    if (loaded && viewer.current) look(viewer.current.getView().slice(4, 8) as Quaternion);
  }, [effCounts, orbital]);

  const last = (loaded?.frames.length ?? 1) - 1;
  useEffect(() => {
    if (!playing) return;
    const timer = setTimeout(() => {
      const next = Math.min(last, at + Math.ceil(last / MAX_STEPS));
      setAt(next);
      if (next === last) setPlaying(false);
    }, STEP_MS);
    return () => clearTimeout(timer);
  }, [playing, at]);
  const goTo = (n: number) => {
    setPlaying(false);
    setAt(n);
  };

  const insertView = async () => {
    setBusy(true);
    try {
      const png = snapshot(viewer.current!, box.current!);
      await insert!(new File([png], `${name.replace(/\.\w+$/, "")}.png`, { type: "image/png" }), { file: of, name });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (missing) return <Unreadable />;
  const toggle = (label: string, on: boolean, set: (on: boolean) => void, disabled = false) => (
    <button type="button" className="tb" aria-pressed={on} disabled={disabled} onClick={() => set(!on)}>
      {label}
    </button>
  );
  const protons = scene?.elements.filter((e) => e === "H").length ?? 0;
  const inOneCell = frame?.elements.length ?? 0;
  return (
    <div className="mol">
      <div className="view-tools">
        <Segmented
          label="Style"
          value={style}
          options={[
            { value: "ball", label: "Ball & Stick" },
            { value: "stick", label: "Stick" },
            { value: "fill", label: "Spacefill" },
          ]}
          onChange={setStyle}
          disabled={!loaded}
        />
        {toggle("H", hydrogens, setHydrogens, !scene || protons === 0 || protons === scene.elements.length)}
        {cell && toggle("Cell", framed, setFramed, !scene)}
        {(whole !== null || (pack && molecules instanceof Error)) && toggle("Pack", pack, setPack)}
        {cell && (
          <span className="axes num">
            {AXES.map((axis, k) => (
              <span key={axis}>
                <button
                  type="button"
                  className="tb"
                  style={{ color: AXIS_COLORS[k] }}
                  title={`View along ${axis}`}
                  aria-label={`View along ${axis}`}
                  disabled={!scene}
                  onClick={() => look(lookAlong(cell.vectors, k))}
                >
                  {axis}
                </button>
                {cell.periodic[k] && (
                  <select
                    aria-label={`Repeat ${axis}`}
                    title={`Repeat ${axis}`}
                    value={effCounts[k]}
                    onChange={(e) => repeat(k, Number(e.target.value))}
                  >
                    {[1, 2, 3].map((n) => (
                      <option
                        key={n}
                        value={n}
                        disabled={
                          n > effCounts[k]! &&
                          inOneCell * effCounts.reduce((p, c, i) => p * (i === k ? n : c), 1) > MAX_ATOMS
                        }
                      >
                        ×{n}
                      </option>
                    ))}
                  </select>
                )}
              </span>
            ))}
          </span>
        )}
        {volume && (
          <Segmented
            label="Isosurface"
            value={iso}
            options={[...new Set([...ISOVALUES, first, iso])]
              .sort((a, b) => Number(a) - Number(b))
              .map((value) => ({ value, label: value === "0" ? "Off" : `±${value}` }))}
            onChange={setChosen}
          />
        )}
        {volume && volume.orbitals.length > 1 && (
          <select aria-label="Orbital" value={safeOrbital} onChange={(e) => setOrbital(Number(e.target.value))}>
            {volume.orbitals.map((id, i) => (
              <option key={id} value={i}>
                MO {id}
              </option>
            ))}
          </select>
        )}
        {toggle("Text", source, setSource, !loaded)}
        <IconButton
          icon="refresh"
          label={tr("視点をリセット", "Reset view")}
          disabled={!loaded}
          onClick={() => look(UNTURNED)}
        />
        <span className="sp" />
        {insert && (
          <button type="button" className="tb" disabled={!scene || busy} onClick={() => void insertView()}>
            <Icon name="image" />
            {tr("この向きを図として挿入", "Insert this view as a figure")}
          </button>
        )}
      </div>
      {problem && <Unreadable>{problem}</Unreadable>}
      {!problem && !loaded && <Loading />}
      <div
        ref={box}
        className={`mol-view${active ? " active" : ""}`}
        role="img"
        aria-label={tr(`${name} の立体構造`, `3D structure of ${name}`)}
        hidden={problem !== null}
        // on their way down, before the viewer takes them
        onMouseDownCapture={(e) => {
          setActive(true);
          grab(e, viewer);
        }}
        onMouseLeave={() => setActive(large)}
        onWheelCapture={(e) => !active && e.stopPropagation()}
      />
      {last > 0 && (
        <div className="frames num">
          <IconButton
            icon={playing ? "pause" : "play"}
            label={playing ? tr("一時停止", "Pause") : tr("再生", "Play")}
            onClick={() => {
              if (!playing && at === last) setAt(0);
              setPlaying(!playing);
            }}
          />
          <IconButton
            icon="chevronLeft"
            label={tr("前のフレーム", "Previous frame")}
            disabled={at === 0}
            onClick={() => goTo(at - 1)}
          />
          <input
            type="range"
            aria-label={tr("フレーム", "Frame")}
            min={0}
            max={last}
            value={at}
            style={{ "--at": `${(at / last) * 100}%` } as CSSProperties}
            onChange={(e) => goTo(Number(e.target.value))}
          />
          <IconButton
            icon="chevronRight"
            label={tr("次のフレーム", "Next frame")}
            disabled={at === last}
            onClick={() => goTo(at + 1)}
          />
          <span style={{ minWidth: `${2 * String(last + 1).length + 3}ch` }}>
            {at + 1} / {last + 1}
          </span>
        </div>
      )}
      {source && loaded && (
        <pre className="source">
          {loaded.text.slice(0, MAX_SOURCE)}
          {loaded.text.length > MAX_SOURCE && "…"}
        </pre>
      )}
    </div>
  );
}
