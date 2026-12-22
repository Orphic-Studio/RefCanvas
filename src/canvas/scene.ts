import type { Item, Rect } from '../types';
import { SpatialGrid } from './grid';
import { unionRect } from './viewport';

type Change = Map<string, { before: Item | null; after: Item | null }>;

const HISTORY_LIMIT = 200;

/**
 * The canvas model. Edits made between begin() and commit() become one undo step;
 * only the first "before" and the last "after" of each item are kept, so a drag
 * can update items on every frame without growing the history.
 */
export class Scene {
  readonly items = new Map<string, Item>();
  readonly selection = new Set<string>();
  private grid = new SpatialGrid();
  private undoStack: Change[] = [];
  private redoStack: Change[] = [];
  private tx: Map<string, Item | null> | null = null;

  /** Called for every item touched; the renderer uses it to refresh views. */
  onItem: (id: string) => void = () => {};
  onSelection: () => void = () => {};
  /** Called when saved content differs from before. */
  onEdit: () => void = () => {};

  get(id: string) {
    return this.items.get(id);
  }

  begin() {
    if (!this.tx) this.tx = new Map();
  }

  commit() {
    const tx = this.tx;
    this.tx = null;
    if (!tx) return;
    const change: Change = new Map();
    for (const [id, before] of tx) {
      const after = this.items.get(id) ?? null;
      if (before !== after) change.set(id, { before, after });
    }
    if (!change.size) return;
    this.undoStack.push(change);
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this.onEdit();
  }

  /** Abandon the open transaction and restore the items it touched. */
  rollback() {
    const tx = this.tx;
    this.tx = null;
    if (tx) for (const [id, before] of tx) this.put(id, before);
  }

  /** Run `fn` as a single undo step. */
  edit(fn: () => void) {
    if (this.tx) return fn();
    this.begin();
    try {
      fn();
    } finally {
      this.commit();
    }
  }

  set(item: Item) {
    this.track(item.id);
    this.put(item.id, item);
  }

  patch(id: string, p: Partial<Item>) {
    const it = this.items.get(id);
    if (it) this.set({ ...it, ...p });
  }

  remove(id: string) {
    this.track(id);
    this.put(id, null);
  }

  /**
   * Store derived facts (page count, waveform) without an undo step. History entries
   * hold whole items, so they are rewritten too; otherwise undo would drop the facts.
   */
  patchMeta(id: string, p: Partial<Item>) {
    const it = this.items.get(id);
    if (!it) return;
    this.put(id, { ...it, ...p });
    for (const stack of [this.undoStack, this.redoStack])
      for (const c of stack) {
        const e = c.get(id);
        if (!e) continue;
        if (e.before) e.before = { ...e.before, ...p };
        if (e.after) e.after = { ...e.after, ...p };
      }
    const before = this.tx?.get(id);
    if (before) this.tx!.set(id, { ...before, ...p });
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }
  get canRedo() {
    return this.redoStack.length > 0;
  }

  undo() {
    this.step(this.undoStack, this.redoStack, 'before');
  }
  redo() {
    this.step(this.redoStack, this.undoStack, 'after');
  }

  private step(from: Change[], to: Change[], side: 'before' | 'after') {
    if (this.tx) return;
    const c = from.pop();
    if (!c) return;
    for (const [id, e] of c) this.put(id, e[side]);
    to.push(c);
    this.select([...c.keys()].filter((id) => this.items.has(id)));
    this.onEdit();
  }

  load(items: Item[]) {
    const old = [...this.items.keys()];
    this.items.clear();
    this.grid.clear();
    this.selection.clear();
    this.undoStack = [];
    this.redoStack = [];
    this.tx = null;
    for (const it of items) {
      this.items.set(it.id, it);
      this.grid.set(it.id, it);
    }
    for (const id of old) this.onItem(id);
    for (const it of items) this.onItem(it.id);
    this.onSelection();
  }

  query(r: Rect) {
    return this.grid.query(r);
  }

  bounds(ids?: Iterable<string>): Rect | null {
    if (!ids) return unionRect(this.items.values());
    const out: Item[] = [];
    for (const id of ids) {
      const it = this.items.get(id);
      if (it) out.push(it);
    }
    return unionRect(out);
  }

  topZ() {
    let z = 0;
    for (const it of this.items.values()) z = Math.max(z, it.z);
    return z;
  }
  bottomZ() {
    let z = 0;
    for (const it of this.items.values()) z = Math.min(z, it.z);
    return z;
  }

  select(ids: Iterable<string>, additive = false) {
    if (!additive) this.selection.clear();
    for (const id of ids) if (this.items.has(id)) this.selection.add(id);
    this.onSelection();
  }

  toggle(id: string) {
    if (!this.selection.delete(id)) this.selection.add(id);
    this.onSelection();
  }

  selected(): Item[] {
    const out: Item[] = [];
    for (const id of this.selection) {
      const it = this.items.get(id);
      if (it) out.push(it);
    }
    return out;
  }

  private track(id: string) {
    if (!this.tx) throw new Error('scene edited outside a transaction');
    if (!this.tx.has(id)) this.tx.set(id, this.items.get(id) ?? null);
  }

  private put(id: string, item: Item | null) {
    if (item) {
      this.items.set(id, item);
      this.grid.set(id, item);
    } else {
      this.items.delete(id);
      this.grid.delete(id);
      if (this.selection.delete(id)) this.onSelection();
    }
    this.onItem(id);
  }
}
