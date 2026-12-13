/*
 * Resizable panels: a small engine of our own instead of a library.
 *
 *   let side!: PanelHandle;
 *   <PanelGroup orientation="horizontal" storageKey="rv-main">
 *     <Panel id="files" ref={side} collapsible minSize={150} maxSize={520} defaultSize={240}
 *            onResize={s => setFilesOpen(s.inPixels > 0)}>…</Panel>
 *     <ResizeHandle />
 *     <Panel id="center" minSize={280}>…</Panel>
 *   </PanelGroup>
 *
 * Sizes: a number is pixels, a string like "40%" is a share of the group. A layout is { panelId: percent } and
 * always sums to 100. Panels without a defaultSize share what is left, and they are the first to give or take
 * space when another panel is collapsed, expanded or the window resizes. Panels and handles find their order and
 * neighbours from the DOM, so they may sit inside <Show>.
 */
import {
  createContext, createEffect, createMemo, createSignal, on, onCleanup, onMount, splitProps, untrack, useContext,
  type JSX,
} from 'solid-js';
import { createStore, produce, reconcile } from 'solid-js/store';
import { cx, exposeHandle, type HandleRef } from '@/lib/utils';

export type Size = number | `${number}%`;
export type Layout = Record<string, number>;
export type PanelSize = { inPixels: number; asPercentage: number };

export type PanelHandle = {
  collapse: () => void;
  expand: () => void;
  isCollapsed: () => boolean;
  resize: (size: Size) => void;
  getSize: () => PanelSize;
};

export type PanelGroupHandle = {
  getLayout: () => Layout;
  setLayout: (layout: Layout) => void;
};

type PanelSpec = {
  id: string;
  el: () => HTMLElement | undefined;
  minSize?: Size;
  maxSize?: Size;
  defaultSize?: Size;
  collapsible?: boolean;
  collapsedSize?: Size;
};

type GroupContext = {
  vertical: () => boolean;
  size: (id: string) => number | undefined;
  register: (spec: PanelSpec) => void;
  unregister: (id: string) => void;
  panelSize: (id: string) => PanelSize;
  collapse: (id: string) => void;
  expand: (id: string) => void;
  isCollapsed: (id: string) => boolean;
  resize: (id: string, size: Size) => void;
  startDrag: (handle: HTMLElement, event: PointerEvent) => void;
  nudge: (handle: HTMLElement, px: number) => void;
};

const Ctx = createContext<GroupContext>();
const EPS = 0.01;

function useGroup() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('<Panel> and <ResizeHandle> must be inside a <PanelGroup>');
  return ctx;
}

const storeKey = (key: string) => `rv-layout:${key}`;
function readLayout(key?: string): Layout | null {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(storeKey(key));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== 'object') return null;
    const entries = Object.entries(parsed as Record<string, unknown>);
    return entries.every(([, v]) => typeof v === 'number' && Number.isFinite(v)) ? (parsed as Layout) : null;
  } catch {
    return null;
  }
}
function writeLayout(key: string, layout: Layout) {
  try { localStorage.setItem(storeKey(key), JSON.stringify(layout)); } catch { /* not kept */ }
}

export type PanelGroupProps = {
  orientation?: 'horizontal' | 'vertical';
  /** Remember the layout in localStorage under this key. */
  storageKey?: string;
  /** Layout to start with when nothing is stored. */
  defaultLayout?: Layout;
  onLayoutChange?: (layout: Layout) => void;
  ref?: HandleRef<PanelGroupHandle>;
  class?: string;
  style?: JSX.CSSProperties;
  children?: JSX.Element;
};

export function PanelGroup(props: PanelGroupProps) {
  const vertical = () => props.orientation === 'vertical';
  const specs = new Map<string, PanelSpec>();
  const [sizes, setSizes] = createStore<Layout>({});
  const [groupPx, setGroupPx] = createSignal(0);
  const [ready, setReady] = createSignal(false);
  const remembered = new Map<string, number>(); // size before collapse
  let el!: HTMLDivElement;

  /** Panels in DOM order. */
  const ordered = () =>
    [...specs.values()]
      .filter(s => s.el())
      .sort((a, b) => (a.el()!.compareDocumentPosition(b.el()!) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));

  const toPct = (s: Size | undefined, fallback: number) => {
    if (s === undefined) return fallback;
    if (typeof s === 'string') return parseFloat(s);
    const px = groupPx();
    return px > 0 ? (s / px) * 100 : fallback;
  };
  const minOf = (s: PanelSpec) => toPct(s.minSize, 0);
  const maxOf = (s: PanelSpec) => toPct(s.maxSize, 100);
  const collapsedOf = (s: PanelSpec) => toPct(s.collapsedSize, 0);
  const collapsedNow = (s: PanelSpec, size = sizes[s.id]) =>
    !!s.collapsible && size !== undefined && size <= collapsedOf(s) + EPS && collapsedOf(s) < minOf(s);

  /** A valid size for a panel: collapsed, or within min/max. */
  const clampPanel = (s: PanelSpec, v: number) => {
    const min = minOf(s);
    if (s.collapsible && v < min) return v < (min + collapsedOf(s)) / 2 ? collapsedOf(s) : min;
    return Math.max(min, Math.min(maxOf(s), v));
  };

  /**
   * Make `layout` valid: every panel within bounds and the total 100. Panels in `locked` keep their size if at all
   * possible; the difference goes to flexible panels (no defaultSize) first, then to the others nearest the end.
   */
  const fit = (layout: Layout, locked: string[] = []) => {
    const list = ordered();
    const next: Layout = {};
    for (const s of list) next[s.id] = layout[s.id] ?? clampPanel(s, toPct(s.defaultSize, 0));
    for (const s of list) next[s.id] = collapsedNow(s, next[s.id]) ? collapsedOf(s) : clampPanel(s, next[s.id]);
    const order = [
      ...list.filter(s => !locked.includes(s.id) && s.defaultSize === undefined),
      ...list.filter(s => !locked.includes(s.id) && s.defaultSize !== undefined).reverse(),
      ...list.filter(s => locked.includes(s.id)),
    ];
    for (let round = 0; round < 2; round++) {
      for (const s of order) {
        const diff = 100 - list.reduce((n, p) => n + next[p.id], 0);
        if (Math.abs(diff) < EPS) break;
        if (collapsedNow(s, next[s.id]) && round === 0) continue;
        const want = next[s.id] + diff;
        next[s.id] = round === 0 ? Math.max(minOf(s), Math.min(maxOf(s), want)) : Math.max(0, want);
      }
    }
    return next;
  };

  const apply = (layout: Layout) => setSizes(reconcile(layout));

  const initialise = () => {
    const list = ordered();
    if (ready() || groupPx() <= 0 || list.length === 0) return;
    const stored = readLayout(props.storageKey);
    const usable = stored && list.every(s => stored[s.id] !== undefined) ? stored : props.defaultLayout;
    const base: Layout = {};
    let fixed = 0;
    const flexible = list.filter(s => (usable?.[s.id] ?? (s.defaultSize === undefined ? undefined : 1)) === undefined);
    for (const s of list) {
      const v = usable?.[s.id] ?? (s.defaultSize === undefined ? undefined : toPct(s.defaultSize, 0));
      if (v !== undefined) { base[s.id] = v; fixed += v; }
    }
    for (const s of flexible) base[s.id] = Math.max(0, (100 - fixed) / flexible.length);
    apply(fit(base, list.filter(s => !flexible.includes(s)).map(s => s.id)));
    setReady(true);
  };

  // Measure the space panels share (the group minus its handles).
  onMount(() => {
    const measure = () => {
      const total = vertical() ? el.clientHeight : el.clientWidth;
      let handles = 0;
      for (const child of el.children) {
        if (child instanceof HTMLElement && child.dataset.resizeHandle !== undefined)
          handles += vertical() ? child.offsetHeight : child.offsetWidth;
      }
      setGroupPx(Math.max(0, total - handles));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    onCleanup(() => ro.disconnect());
  });

  createEffect(on(groupPx, px => {
    if (px <= 0) return;
    if (!untrack(ready)) untrack(initialise);
    else apply(fit({ ...sizes })); // pixel limits mean different percentages now
  }));

  // Report and remember the layout.
  let saveTimer: number | undefined;
  createEffect(on(() => JSON.stringify(sizes), () => {
    if (!ready()) return;
    const layout = { ...sizes };
    props.onLayoutChange?.(layout);
    if (props.storageKey) {
      const key = props.storageKey;
      clearTimeout(saveTimer);
      saveTimer = window.setTimeout(() => writeLayout(key, layout), 150);
    }
  }, { defer: true }));

  const neighbours = (handle: HTMLElement): [PanelSpec, PanelSpec] | null => {
    const list = ordered();
    const after = list.findIndex(s => handle.compareDocumentPosition(s.el()!) & Node.DOCUMENT_POSITION_FOLLOWING);
    if (after <= 0) return null;
    return [list[after - 1], list[after]];
  };

  /** Move the boundary between two panels so `a` gets `delta` percent more. */
  const shift = (start: Layout, a: PanelSpec, b: PanelSpec, delta: number) => {
    const total = start[a.id] + start[b.id];
    let nextA = clampPanel(a, start[a.id] + delta);
    let nextB = clampPanel(b, total - nextA);
    nextA = total - nextB;
    if (Math.abs(clampPanel(a, nextA) - nextA) > EPS) return; // no valid split this way
    if (nextA < collapsedOf(a) - EPS || nextB < collapsedOf(b) - EPS) return;
    nextB = total - nextA;
    setSizes(produce(s => { s[a.id] = nextA; s[b.id] = nextB; }));
  };

  const ctx: GroupContext = {
    vertical,
    size: id => sizes[id],
    register: spec => {
      specs.set(spec.id, spec);
      if (!ready()) queueMicrotask(initialise);
      else queueMicrotask(() => {
        const share = toPct(spec.defaultSize, 100 / Math.max(1, ordered().length));
        apply(fit({ ...sizes, [spec.id]: sizes[spec.id] ?? share }, [spec.id]));
      });
    },
    unregister: id => {
      specs.delete(id);
      if (ready()) queueMicrotask(() => apply(fit({ ...sizes })));
    },
    panelSize: id => ({ asPercentage: sizes[id] ?? 0, inPixels: ((sizes[id] ?? 0) / 100) * groupPx() }),
    isCollapsed: id => {
      const s = specs.get(id);
      return !!s && collapsedNow(s);
    },
    collapse: id => {
      const s = specs.get(id);
      if (!s?.collapsible || collapsedNow(s)) return;
      remembered.set(id, sizes[id]);
      apply(fit({ ...sizes, [id]: collapsedOf(s) }, [id]));
    },
    expand: id => {
      const s = specs.get(id);
      if (!s || !collapsedNow(s)) return;
      const target = remembered.get(id) ?? toPct(s.defaultSize, minOf(s));
      apply(fit({ ...sizes, [id]: Math.max(minOf(s), target) }, [id]));
    },
    resize: (id, size) => {
      const s = specs.get(id);
      if (s) apply(fit({ ...sizes, [id]: clampPanel(s, toPct(size, sizes[id] ?? 0)) }, [id]));
    },
    startDrag: (handle, event) => {
      const pair = neighbours(handle);
      if (!pair || groupPx() <= 0) return;
      event.preventDefault();
      const start = { ...sizes };
      const origin = vertical() ? event.clientY : event.clientX;
      handle.setPointerCapture(event.pointerId);
      document.body.style.cursor = vertical() ? 'row-resize' : 'col-resize';
      document.body.style.userSelect = 'none';
      const move = (e: PointerEvent) => {
        const px = (vertical() ? e.clientY : e.clientX) - origin;
        shift(start, pair[0], pair[1], (px / groupPx()) * 100);
      };
      const end = () => {
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', end);
        handle.removeEventListener('pointercancel', end);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        handle.dataset.separator = 'inactive';
      };
      handle.dataset.separator = 'active';
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', end);
      handle.addEventListener('pointercancel', end);
    },
    nudge: (handle, px) => {
      const pair = neighbours(handle);
      if (pair && groupPx() > 0) shift({ ...sizes }, pair[0], pair[1], (px / groupPx()) * 100);
    },
  };

  exposeHandle(props.ref, {
    getLayout: () => ({ ...sizes }),
    setLayout: layout => apply(fit(layout, Object.keys(layout))),
  });

  return (
    <Ctx.Provider value={ctx}>
      <div
        ref={el}
        class={cx('panel-group', props.class)}
        style={props.style}
        aria-orientation={vertical() ? 'vertical' : 'horizontal'}
        data-panel-group
      >
        {props.children}
      </div>
    </Ctx.Provider>
  );
}

export type PanelProps = {
  id: string;
  minSize?: Size;
  maxSize?: Size;
  defaultSize?: Size;
  collapsible?: boolean;
  collapsedSize?: Size;
  onResize?: (size: PanelSize) => void;
  ref?: HandleRef<PanelHandle>;
  class?: string;
  style?: JSX.CSSProperties;
  children?: JSX.Element;
};

export function Panel(props: PanelProps) {
  const group = useGroup();
  const [local] = splitProps(props, ['id', 'minSize', 'maxSize', 'defaultSize', 'collapsible', 'collapsedSize']);
  const [el, setEl] = createSignal<HTMLElement>();
  onMount(() => {
    const id = local.id;
    group.register({
      id,
      el,
      get minSize() { return local.minSize; },
      get maxSize() { return local.maxSize; },
      get defaultSize() { return local.defaultSize; },
      get collapsible() { return local.collapsible; },
      get collapsedSize() { return local.collapsedSize; },
    });
    onCleanup(() => group.unregister(id));
  });

  const size = createMemo(() => group.panelSize(local.id), undefined, {
    equals: (a, b) => Math.abs(a.inPixels - b.inPixels) < 0.5 && Math.abs(a.asPercentage - b.asPercentage) < EPS,
  });
  createEffect(on(size, s => { if (group.size(local.id) !== undefined) props.onResize?.(s); }));

  exposeHandle(props.ref, {
    collapse: () => group.collapse(local.id),
    expand: () => group.expand(local.id),
    isCollapsed: () => group.isCollapsed(local.id),
    resize: s => group.resize(local.id, s),
    getSize: () => group.panelSize(local.id),
  });

  return (
    <div
      ref={setEl}
      class={cx('panel', props.class)}
      data-panel={local.id}
      style={{ flex: `${group.size(local.id) ?? 1} 1 0px`, ...props.style }}
    >
      {props.children}
    </div>
  );
}

export function ResizeHandle(props: { class?: string; disabled?: boolean }) {
  const group = useGroup();
  const step = 16;
  return (
    <div
      role="separator"
      tabIndex={props.disabled ? -1 : 0}
      aria-orientation={group.vertical() ? 'horizontal' : 'vertical'}
      class={cx('resize-handle', props.class)}
      data-resize-handle
      data-separator="inactive"
      onPointerEnter={e => { if (e.currentTarget.dataset.separator !== 'active') e.currentTarget.dataset.separator = 'hover'; }}
      onPointerLeave={e => { if (e.currentTarget.dataset.separator !== 'active') e.currentTarget.dataset.separator = 'inactive'; }}
      onPointerDown={e => { if (!props.disabled && e.button === 0) group.startDrag(e.currentTarget, e); }}
      onKeyDown={e => {
        if (props.disabled) return;
        const back = group.vertical() ? 'ArrowUp' : 'ArrowLeft';
        const fwd = group.vertical() ? 'ArrowDown' : 'ArrowRight';
        if (e.key === back || e.key === fwd) {
          e.preventDefault();
          group.nudge(e.currentTarget, e.key === back ? -step : step);
        }
      }}
    />
  );
}
