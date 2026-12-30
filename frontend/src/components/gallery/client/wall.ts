import type { Photo } from '../../../types';
import { buildResourceUrl } from '../../../utils/url';
import { isVideoPhoto } from '../VideoTileIndicator';
import { clamp } from './spring';

export interface Place { x: number; y: number; w: number; h: number }

export interface WallOptions {
  wall: HTMLElement;
  photos: Photo[];
  signal: AbortSignal;
  canPick: boolean;
  /** Names a photo for screen readers. */
  label: (index: number) => string;
  /** False while a photo is open or a dialog is up: the wall then ignores the pointer. */
  free: () => boolean;
  onOpen: (index: number) => void;
  onPicks: (picking: boolean, picked: Set<number>) => void;
}

export const ratioOf = (p: Photo) => (p.width && p.height ? p.width / p.height : 1.5);
const withWidth = (url: string, w: number) => `${url}${url.includes('?') ? '&' : '?'}w=${w}`;

/** Every ready-made copy of a photo with its real width, so each screen fetches the one that fits. */
function copies(p: Photo): string {
  const narrow = Math.min(1, ratioOf(p));
  const list: string[] = [];
  const add = (url: string, box: number) => list.push(`${buildResourceUrl(withWidth(url, box))} ${Math.round(box * narrow)}w`);
  if (p.thumbnail_url?.includes('/thumbnail/')) [400, 800].forEach((w) => add(p.thumbnail_url!, w));
  if (!isVideoPhoto(p) && p.url.includes('/photo/')) [1080, 1600].forEach((w) => add(p.url, w));
  return list.join(', ');
}

const HEART = '<svg class="heart" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 20S3.700 15.100 3.700 9.200A4.500 4.500 0 0 1 12 6.800a4.500 4.500 0 0 1 8.300 2.400C20.300 15.100 12 20 12 20Z"/></svg>';

/**
 * The photo wall: rows exactly as wide as the screen, every photo in its own shape,
 * plus every way of choosing several of them (click, Shift, frame, press-and-hold).
 * Photos are named by their index in `photos` throughout.
 */
export class Wall {
  readonly tiles: HTMLButtonElement[];
  readonly places: Place[] = [];
  readonly picked = new Set<number>();
  shown: number[];
  picking = false;
  private o: WallOptions;
  private anchor: number | null = null;
  private quietUntil = 0;          // letting go after a frame or a long press is not a click
  private roll: { by: number; again: () => void; last: number; raf: number } | null = null;
  private band: {
    id: number; from: { x: number; y: number }; sx: number; sy: number; x: number; y: number;
    off: boolean; turn: boolean; started: boolean; before: Set<number>; el: HTMLElement | null;
  } | null = null;
  private hand: {
    from: number; to: number | null; x: number; y: number; sx: number; sy: number;
    going: boolean; on: boolean; before: Set<number>; timer: number;
  } | null = null;

  constructor(o: WallOptions) {
    this.o = o;
    this.shown = o.photos.map((_, i) => i);
    this.tiles = o.photos.map((p, i) => this.tile(p, i));
    o.wall.append(...this.tiles);
    this.layout(false);
    // only now, with the sizes known, so each screen fetches the picture that fits it
    this.tiles.forEach((t, i) => {
      const img = t.firstElementChild as HTMLImageElement;
      const p = o.photos[i];
      img.srcset = copies(p);
      img.src = buildResourceUrl(p.thumbnail_url || p.url);
    });
    if (o.canPick) this.listen();
    o.signal.addEventListener('abort', () => {
      this.stopRoll();
      if (this.hand) clearTimeout(this.hand.timer);
      this.tiles.forEach((t) => t.remove());
      this.band?.el?.remove();
    });
  }

  private tile(p: Photo, i: number) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = isVideoPhoto(p) ? 'tile video' : 'tile';
    b.setAttribute('aria-label', this.o.label(i));
    b.innerHTML = `<img alt="" loading="lazy" decoding="async" draggable="false">${HEART}<i></i>`;
    b.firstElementChild!.addEventListener('load', (e) => (e.target as HTMLElement).classList.add('in'), { once: true });
    b.addEventListener('click', (e) => this.clicked(i, e));
    return b;
  }

  layout(moving: boolean) {
    const { wall, photos } = this.o;
    const W = wall.clientWidth;
    const gap = 3;
    // two or three to a row on a big screen, but never taller than the screen shows at once
    const target = W < 600 ? 230 : W < 1000 ? 320 : Math.min(W * 0.34, window.innerHeight * 0.76);
    if (!W) return;
    // hundreds of photos sliding at once would stutter
    wall.classList.toggle('still', !moving || photos.length > 300);
    let row: number[] = [];
    let sum = 0;
    let y = 0;
    const full = () => (W - gap * (row.length - 1)) / sum;
    const flush = (h: number) => {
      let x = 0;
      for (const i of row) {
        const w = h * ratioOf(photos[i]);
        const t = this.tiles[i];
        t.style.transform = `translate(${x}px,${y}px)`;
        t.style.width = `${w}px`;
        t.style.height = `${h}px`;
        (t.firstElementChild as HTMLImageElement).sizes = `${Math.round(w)}px`;
        this.places[i] = { x, y, w, h };
        x += w + gap;
      }
      y += h + gap;
      row = [];
      sum = 0;
    };
    for (const i of this.shown) {
      const r = ratioOf(photos[i]);
      const after = (W - gap * row.length) / (sum + r);
      if (row.length && full() / target < target / after) flush(full());   // closer to the wished height without this photo
      row.push(i);
      sum += r;
      if (full() <= target) flush(full());
    }
    if (row.length) flush(Math.min(full(), target));
    wall.style.height = `${y}px`;
    const here = new Set(this.shown);
    this.tiles.forEach((t, i) => {
      t.classList.toggle('gone', !here.has(i));
      t.tabIndex = here.has(i) ? 0 : -1;
    });
  }

  show(list: number[], moving: boolean) {
    this.shown = list;
    this.layout(moving);
    this.tell();
  }

  /* ---------- choosing ---------- */

  private tell() { this.o.onPicks(this.picking, this.picked); }

  setPicking(on: boolean) {
    this.picking = on;
    if (!on) {
      this.picked.clear();
      this.tiles.forEach((t) => t.classList.remove('on'));
      this.anchor = null;
    }
    this.tell();
  }

  private mark(i: number, on: boolean) {
    if (this.picked.has(i) === on) return false;
    if (on) this.picked.add(i); else this.picked.delete(i);
    this.tiles[i].classList.toggle('on', on);
    return true;
  }

  /** Sets the selection to exactly this. */
  private markAll(want: Set<number>) {
    let changed = false;
    this.tiles.forEach((_, i) => { if (this.mark(i, want.has(i))) changed = true; });
    if (changed) this.tell();
  }

  get allPicked() { return this.shown.length > 0 && this.shown.every((i) => this.picked.has(i)); }

  pickShown(on: boolean) {
    if (!this.picking) this.picking = true;
    this.shown.forEach((i) => this.mark(i, on));
    this.tell();
  }

  /** From one photo to another in the order they are shown, both included. */
  private between(a: number, b: number) {
    const x = this.shown.indexOf(a);
    const y = this.shown.indexOf(b);
    return x < 0 ? [b] : this.shown.slice(Math.min(x, y), Math.max(x, y) + 1);
  }

  private clicked(i: number, e: MouseEvent) {
    if (performance.now() < this.quietUntil) return;
    const { canPick, onOpen } = this.o;
    const more = canPick && (e.shiftKey || e.metaKey || e.ctrlKey || !!(e.target as Element).closest('i'));
    if (!this.picking && !more) {
      this.anchor = i;
      onOpen(i);
      return;
    }
    this.picking = true;
    if (e.shiftKey && this.anchor !== null) this.between(this.anchor, i).forEach((n) => this.mark(n, true));
    else this.mark(i, !this.picked.has(i));
    this.anchor = i;
    this.tell();
  }

  /* near the top and bottom edge the page moves by itself, faster closer to the edge */
  private rollAt(y: number, again: () => void) {
    const top = 110;
    const bottom = window.innerHeight - 150;
    const by = y < top ? (y - top) * 0.22 : y > bottom ? (y - bottom) * 0.22 : 0;
    if (!by) return this.stopRoll();
    if (this.roll) {
      this.roll.by = by;
      this.roll.again = again;
      return;
    }
    const turn = (t: number) => {
      const r = this.roll;
      if (!r) return;
      const was = window.scrollY;
      window.scrollBy({ top: clamp(r.by, 30) * Math.min((t - r.last) / 16.7, 6), behavior: 'instant' });
      r.last = t;
      if (window.scrollY !== was) r.again();
      if (this.roll) this.roll.raf = requestAnimationFrame(turn);
    };
    this.roll = { by, again, last: performance.now(), raf: requestAnimationFrame(turn) };
  }

  private stopRoll() {
    if (this.roll) cancelAnimationFrame(this.roll.raf);
    this.roll = null;
  }

  private onWall(x: number, y: number) {
    const r = this.o.wall.getBoundingClientRect();
    return { x: x - r.left, y: y - r.top };
  }

  /* with a mouse: a frame, like on the desktop. From an unselected photo it adds, from a selected
     one it takes away, with Cmd it turns each around */
  private drawBand = () => {
    const b = this.band;
    if (!b?.el) return;
    const p = this.onWall(b.x, b.y);
    const r = { x: Math.min(b.from.x, p.x), y: Math.min(b.from.y, p.y), w: Math.abs(b.from.x - p.x), h: Math.abs(b.from.y - p.y) };
    b.el.style.transform = `translate(${r.x}px,${r.y}px)`;
    b.el.style.width = `${r.w}px`;
    b.el.style.height = `${r.h}px`;
    const want = new Set(b.before);
    for (const i of this.shown) {
      const q = this.places[i];
      if (q.x < r.x + r.w && q.x + q.w > r.x && q.y < r.y + r.h && q.y + q.h > r.y) {
        if (b.turn ? b.before.has(i) : b.off) want.delete(i); else want.add(i);
      }
    }
    this.markAll(want);
  };

  private endBand(undo = false) {
    const b = this.band;
    if (!b) return;
    this.band = null;
    this.stopRoll();
    if (!b.started) return;
    b.el?.remove();
    this.o.wall.classList.remove('framing');
    this.quietUntil = undo ? Infinity : performance.now() + 250;   // after Esc the button is still down
    if (undo) this.markAll(b.before);
    if (!this.picked.size) this.setPicking(false);
  }

  /** Esc: first the frame being drawn, then the whole selection. False when there was neither. */
  escape() {
    if (this.band?.started) { this.endBand(true); return true; }
    if (this.picking) { this.setPicking(false); return true; }
    return false;
  }

  /* with a finger, like in the iPhone's Photos: hold a photo and move on to the others.
     Once selecting, a sideways start is enough */
  private nearest(p: { x: number; y: number }) {
    let best: number | null = null;
    let far = Infinity;
    for (const i of this.shown) {
      const q = this.places[i];
      const d = Math.max(q.x - p.x, 0, p.x - q.x - q.w) + Math.max(q.y - p.y, 0, p.y - q.y - q.h) * 4;
      if (d < far) { far = d; best = i; }
    }
    return best;
  }

  private sweep = () => {
    const h = this.hand;
    if (!h) return;
    const to = this.nearest(this.onWall(h.x, h.y));
    if (to === null || to === h.to) return;
    h.to = to;
    const want = new Set(h.before);
    this.between(h.from, to).forEach((i) => { if (h.on) want.add(i); else want.delete(i); });
    this.markAll(want);
  };

  private startHand() {
    const h = this.hand;
    if (!h || !this.o.free()) return;
    clearTimeout(h.timer);
    h.going = true;
    this.picking = true;
    h.before = new Set(this.picked);
    h.on = !this.picked.has(h.from);
    navigator.vibrate?.(10);
    this.sweep();
  }

  private endHand = () => {
    const h = this.hand;
    if (!h) return;
    this.hand = null;
    clearTimeout(h.timer);
    this.stopRoll();
    if (!h.going) return;
    this.anchor = h.to;
    this.quietUntil = performance.now() + 400;
  };

  private listen() {
    const { wall, signal, free } = this.o;
    const tileAt = (e: Event) => {
      const t = (e.target as Element).closest('.tile');
      return t ? this.tiles.indexOf(t as HTMLButtonElement) : -1;
    };

    wall.addEventListener('dragstart', (e) => e.preventDefault(), { signal });
    wall.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'mouse' || e.button || e.ctrlKey || !free()) return;
      const i = tileAt(e);
      this.band = {
        id: e.pointerId, from: this.onWall(e.clientX, e.clientY), sx: e.clientX, sy: e.clientY, x: e.clientX, y: e.clientY,
        off: i >= 0 && this.picked.has(i), turn: false, started: false, before: new Set(), el: null,
      };
    }, { signal });
    window.addEventListener('pointermove', (e) => {
      const b = this.band;
      if (!b || e.pointerId !== b.id) return;
      if (!(e.buttons & 1)) return this.endBand();                 // let go outside the window
      b.x = e.clientX;
      b.y = e.clientY;
      b.turn = e.metaKey;
      if (!b.started) {
        if (Math.hypot(b.x - b.sx, b.y - b.sy) < 6) return;
        b.started = true;
        this.picking = true;
        b.before = new Set(this.picked);
        b.el = document.createElement('div');
        b.el.className = 'band';
        wall.append(b.el);
        wall.classList.add('framing');
        this.tell();
      }
      this.drawBand();
      this.rollAt(e.clientY, this.drawBand);
    }, { signal });
    window.addEventListener('scroll', () => { if (this.band?.started) this.drawBand(); }, { passive: true, signal });
    window.addEventListener('pointerup', (e) => {
      if (this.band && e.pointerId === this.band.id) this.endBand();
      else if (this.quietUntil === Infinity) this.quietUntil = performance.now() + 250;
    }, { signal });
    window.addEventListener('pointercancel', () => this.endBand(), { signal });

    wall.addEventListener('touchstart', (e) => {
      if (e.touches.length > 1) return this.endHand();
      const i = tileAt(e);
      if (i < 0 || !free()) return;
      const f = e.touches[0];
      this.hand = {
        from: i, to: null, x: f.clientX, y: f.clientY, sx: f.clientX, sy: f.clientY, going: false, on: true, before: new Set(),
        timer: window.setTimeout(() => this.startHand(), this.picking ? 260 : 420),
      };
    }, { passive: true, signal });
    wall.addEventListener('touchmove', (e) => {
      const h = this.hand;
      if (!h) return;
      const f = e.touches[0];
      h.x = f.clientX;
      h.y = f.clientY;
      if (!h.going) {
        const dx = Math.abs(h.x - h.sx);
        const dy = Math.abs(h.y - h.sy);
        if (Math.max(dx, dy) < 9) return;
        if (!this.picking || dy >= dx || !e.cancelable) return this.endHand();   // this is scrolling
        this.startHand();
      }
      if (e.cancelable) e.preventDefault();
      this.sweep();
      this.rollAt(h.y, this.sweep);
    }, { passive: false, signal });
    wall.addEventListener('touchend', (e) => {
      if (this.hand?.going && e.cancelable) e.preventDefault();
      this.endHand();
    }, { passive: false, signal });
    wall.addEventListener('touchcancel', this.endHand, { signal });
    wall.addEventListener('contextmenu', (e) => {
      if (this.hand || performance.now() < this.quietUntil) e.preventDefault();   // Android's own long press
    }, { signal });
  }
}


