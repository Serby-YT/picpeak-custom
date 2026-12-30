import type { Photo } from '../../../types';
import { buildResourceUrl } from '../../../utils/url';
import { viewerSrc } from '../../../utils/viewerSrc';
import { isVideoPhoto } from '../VideoTileIndicator';
import { clamp, soft, spring, stretch, type Running, type Values } from './spring';
import { ratioOf, type Wall } from './wall';

export interface ViewerOptions {
  viewer: HTMLElement;
  photos: Photo[];
  wall: Wall;
  signal: AbortSignal;
  label: (index: number) => string;
  playLabel: string;
  /** Another photo is in front, or (null) the viewer closed. */
  onAt: (index: number | null) => void;
  onVideo: (state: VideoState | null) => void;
  /** Runs just before the photo flies back, while the wall can still change. */
  beforeClose: () => void;
}
export interface VideoState { playing: boolean; at: number; length: number }

interface Slide { el: HTMLElement; pic: HTMLElement; img: HTMLImageElement; video: HTMLVideoElement | null; sharp: boolean }
interface Finger { x: number; y: number }
interface Grab {
  mode: 'pinch' | 'pan' | 'page' | 'pull' | null; moved: boolean; vx: number; vy: number; s: number; t: number;
  trail: Array<Finger & { at: number }>; x0: number; y0: number; d: number;
}

/** One photo: grows out of its place on the wall, follows the finger, goes back. */
export class Viewer {
  open = false;
  at = 0;
  private o: ViewerOptions;
  private x = 0; private y = 0; private s = 1; private bg = 0; private t = 0;
  private run: Running | null = null;
  private page: Running | null = null;
  private fling: Values | null = null;
  private slides = new Map<number, Slide>();
  private track: HTMLElement;
  private back0: HTMLElement;
  private fingers = new Map<number, Finger>();
  private g: Grab | null = null;
  private tapped = 0;
  private timers: Record<string, number> = {};
  private pad = false;
  private pad0 = 1;
  private swiped = false;

  constructor(o: ViewerOptions) {
    this.o = o;
    this.track = o.viewer.querySelector<HTMLElement>('.v-track')!;
    this.back0 = o.viewer.querySelector<HTMLElement>('.v-bg')!;
    const kept = history.scrollRestoration;
    history.scrollRestoration = 'manual';                         // closing a photo decides itself where the page is
    this.listen();
    o.signal.addEventListener('abort', () => {
      history.scrollRestoration = kept;
      this.halt();
      this.unpage();
      Object.values(this.timers).forEach(clearTimeout);
      this.slides.forEach((s) => this.drop(s));
      document.body.classList.remove('cg-locked');
      o.viewer.hidden = true;
    });
  }

  private get shown() { return this.o.wall.shown; }

  /* ---------- where things are ---------- */

  private box() {
    const phone = window.innerWidth < 900;
    return { w: window.innerWidth, top: phone ? 0 : 64, room: window.innerHeight - (phone ? 0 : 140) };
  }

  private fit(i: number) {
    const b = this.box();
    const r = ratioOf(this.o.photos[i]);
    const w = Math.min(b.w, b.room * r);
    return { w, h: w / r, cx: b.w / 2, cy: b.top + b.room / 2 };
  }

  private home(i: number): Values | null {
    const r = this.o.wall.tiles[i].getBoundingClientRect();
    const f = this.fit(i);
    if (r.bottom < 0 || r.top > window.innerHeight || !this.shown.includes(i)) return null;
    return { x: r.left + r.width / 2 - f.cx, y: r.top + r.height / 2 - f.cy, s: r.width / f.w };
  }

  private edge(z: number) {
    const f = this.fit(this.at);
    const b = this.box();
    return { x: Math.max(0, (f.w * z - b.w) / 2), y: Math.max(0, (f.h * z - b.room) / 2) };
  }

  /* ---------- pictures ---------- */

  private slide(i: number): Slide {
    const had = this.slides.get(i);
    if (had) return had;
    const p = this.o.photos[i];
    const el = document.createElement('div');
    const pic = document.createElement('div');
    const img = new Image();
    el.className = 'v-slide';
    pic.className = 'v-pic';
    img.alt = this.o.label(i);
    img.draggable = false;
    // the one on the wall is there at once
    img.src = (this.o.wall.tiles[i].firstElementChild as HTMLImageElement).currentSrc || buildResourceUrl(p.thumbnail_url || p.url);
    pic.append(img);
    const s: Slide = { el, pic, img, video: null, sharp: false };
    if (isVideoPhoto(p)) {
      const play = document.createElement('button');
      play.type = 'button';
      play.className = 'v-play';
      play.setAttribute('aria-label', this.o.playLabel);
      play.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" stroke="none" d="M8 5.200v13.600L19 12z"/></svg>';
      play.addEventListener('click', () => this.togglePlay());
      pic.append(play);
    } else {
      this.sharpen(s, viewerSrc(p, false));
    }
    el.append(pic);
    this.track.append(el);
    this.slides.set(i, s);
    return s;
  }

  private sharpen(s: Slide, url: string) {
    const better = new Image();
    better.src = buildResourceUrl(url);
    better.decode().then(() => { if (!s.sharp) s.img.src = better.src; }).catch(() => { /* the smaller copy stays */ });
  }

  /** Someone is looking closely: now the full display copy is worth its weight. */
  private closer() {
    const p = this.o.photos[this.at];
    const s = this.slides.get(this.at);
    if (!s || s.sharp || this.s < 1.2 || isVideoPhoto(p)) return;
    const full = new Image();
    s.sharp = true;
    full.src = buildResourceUrl(viewerSrc(p, true));
    full.decode().then(() => { s.img.src = full.src; }).catch(() => { s.sharp = false; });
  }

  private drop(s: Slide) {
    if (s.video) {
      s.video.pause();
      s.video.removeAttribute('src');
      s.video.load();
    }
    s.el.remove();
  }

  private arrange() {
    const pos = this.shown.indexOf(this.at);
    const want = new Set([this.shown[pos - 1], this.at, this.shown[pos + 1]].filter((i) => i !== undefined));
    for (const [i, s] of this.slides) {
      if (!want.has(i)) { this.drop(s); this.slides.delete(i); }
    }
    for (const i of want) {
      const s = this.slide(i);
      const f = this.fit(i);
      s.el.style.transform = `translateX(${(this.shown.indexOf(i) - pos) * (window.innerWidth + 24)}px)`;
      s.el.toggleAttribute('inert', i !== this.at);
      Object.assign(s.pic.style, { width: `${f.w}px`, height: `${f.h}px`, left: `${f.cx - f.w / 2}px`, top: `${f.cy - f.h / 2}px` });
      if (i !== this.at) s.pic.style.transform = '';
    }
  }

  /* ---------- video ---------- */

  togglePlay() {
    const s = this.slides.get(this.at);
    const p = this.o.photos[this.at];
    if (!s || !isVideoPhoto(p)) return;
    if (s.video) {
      if (s.video.paused) s.video.play().catch(() => { /* stays paused */ }); else s.video.pause();
      return;
    }
    const v = document.createElement('video');
    v.playsInline = true;
    v.src = buildResourceUrl(p.url);
    s.video = v;
    const tell = () => {
      s.pic.classList.toggle('playing', !v.paused);
      if (this.slides.get(this.at) === s && this.open) {
        this.o.onVideo({ playing: !v.paused, at: v.currentTime, length: Number.isFinite(v.duration) ? v.duration : p.duration || 0 });
      }
    };
    ['play', 'pause', 'timeupdate', 'loadedmetadata', 'ended', 'seeked'].forEach((n) => v.addEventListener(n, tell));
    s.img.after(v);
    v.play().catch(() => { /* the play button stays */ });
  }

  seek(to: number) {
    const v = this.slides.get(this.at)?.video;
    if (v) v.currentTime = to;
  }

  /* ---------- moving ---------- */

  private draw = (now: Values) => {
    if (now.x !== undefined) this.x = now.x;
    if (now.y !== undefined) this.y = now.y;
    if (now.s !== undefined) this.s = now.s;
    if (now.o !== undefined) this.bg = now.o;
    const s = this.slides.get(this.at);
    if (s) s.pic.style.transform = `translate(${this.x}px,${this.y}px) scale(${this.s})`;
    this.back0.style.opacity = String(this.bg);
  };

  private slideTo(x: number) {
    this.t = x;
    this.track.style.transform = `translateX(${x}px)`;
  }

  private halt(): Values {
    const v = this.run ? this.run.stop() : {};
    this.run = null;
    return v;
  }

  private unpage() {
    this.page?.stop();
    this.page = null;
  }

  private go(to: Values, more: { velocity?: Values; response?: number; done?: () => void } = {}) {
    const old = this.halt();
    this.run = spring({ x: this.x, y: this.y, s: this.s, o: this.bg }, to, { ...more, velocity: more.velocity || old, step: this.draw });
  }

  private chrome(on: boolean) { this.o.viewer.classList.toggle('chrome', on); }

  show(i: number) {
    const { viewer, wall } = this.o;
    this.halt();
    this.unpage();
    wall.tiles.forEach((t) => t.classList.remove('out'));
    this.slides.forEach((s) => this.drop(s));
    this.slides.clear();
    this.at = i;
    this.open = true;
    this.fling = null;
    this.slideTo(0);
    viewer.hidden = false;
    document.body.classList.add('cg-locked');
    this.arrange();
    this.draw({ ...(this.home(i) || { x: 0, y: 40, s: 0.9 }), o: 0 });
    wall.tiles[i].classList.add('out');
    this.chrome(true);
    this.o.onVideo(null);
    this.o.onAt(i);
    this.go({ x: 0, y: 0, s: 1, o: 1 }, { velocity: {} });
    // the router keeps its own notes in history.state; they stay
    history.pushState({ ...history.state, cgPhoto: true }, '');
    viewer.querySelector<HTMLElement>('[data-close]')?.focus({ preventScroll: true });
  }

  /** Closing always goes through the Back button's way, so the two can never disagree. */
  back = () => {
    if (history.state?.cgPhoto) history.back(); else this.shut();
  };

  private shut = () => {
    if (!this.open) return;
    const { viewer, wall } = this.o;
    this.open = false;
    this.g = null;
    this.fingers.clear();
    this.chrome(false);
    this.unpage();
    this.slideTo(0);
    document.body.classList.remove('cg-locked');
    this.slides.get(this.at)?.video?.pause();
    this.o.beforeClose();
    let to = this.home(this.at);
    if (!to && this.shown.includes(this.at)) {                     // moved on to a photo further down: bring its place into sight
      const r = wall.tiles[this.at].getBoundingClientRect();
      window.scrollBy({ top: r.top + r.height / 2 - window.innerHeight / 2, behavior: 'instant' });
      to = this.home(this.at);
    }
    const at = this.at;
    wall.tiles.forEach((t, i) => t.classList.toggle('out', i === at && !!to));
    const velocity = this.fling || undefined;
    this.fling = null;
    this.go({ ...(to || { x: 0, y: 60, s: 0.85 }), o: 0 }, {
      velocity, response: 0.38, done: () => {
        viewer.hidden = true;
        wall.tiles[at].classList.remove('out');
        wall.tiles[at].focus({ preventScroll: true });
        this.run = null;
        this.slides.forEach((s) => this.drop(s));
        this.slides.clear();
        this.o.onAt(null);
        this.o.onVideo(null);
      },
    });
  };

  step(by: number, velocity = 0) {
    const pos = this.shown.indexOf(this.at);
    const next = this.shown[pos + by];
    const W = window.innerWidth + 24;
    this.unpage();
    if (by && next !== undefined) {
      this.halt();
      const { tiles } = this.o.wall;
      this.slides.get(this.at)?.video?.pause();
      tiles[this.at].classList.remove('out');
      this.at = next;
      tiles[next].classList.add('out');
      this.arrange();
      this.slideTo(this.t + by * W);                               // the same picture on screen, counted from the new photo
      this.chrome(true);
      this.o.onVideo(null);
      this.o.onAt(next);
    }
    this.draw({ x: 0, y: 0, s: 1, o: 1 });
    this.page = spring({ t: this.t }, { t: 0 }, {
      velocity: { t: velocity }, response: 0.4, step: (n) => this.slideTo(n.t), done: () => { this.page = null; },
    });
  }

  private zoomTo(z: number, px: number, py: number) {
    const f = this.fit(this.at);
    const k = z / this.s;
    const e = this.edge(z);
    this.go({
      s: z, o: 1,
      x: z === 1 ? 0 : clamp((px - f.cx) * (1 - k) + this.x * k, e.x),
      y: z === 1 ? 0 : clamp((py - f.cy) * (1 - k) + this.y * k, e.y),
    }, { velocity: {}, done: () => this.closer() });
  }

  /* ---------- fingers, mouse and trackpad ---------- */

  private grab() {
    const p = [...this.fingers.values()];
    const two = p.length > 1;
    const g = this.g;
    this.halt();
    this.unpage();
    if (two) this.slideTo(0);
    this.g = {
      mode: two ? 'pinch' : g?.mode === 'pinch' ? 'pan' : null, moved: two || !!g?.moved,
      vx: this.x, vy: this.y, s: this.s, t: this.t, trail: [],
      x0: two ? (p[0].x + p[1].x) / 2 : p[0].x, y0: two ? (p[0].y + p[1].y) / 2 : p[0].y,
      d: two ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) || 1 : 0,
    };
  }

  private move(e: PointerEvent) {
    const { viewer } = this.o;
    viewer.classList.toggle('near-l', e.clientX < 140);
    viewer.classList.toggle('near-r', e.clientX > window.innerWidth - 140);
    const g = this.g;
    if (!g || !this.open || !this.fingers.has(e.pointerId)) return;
    this.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const p = [...this.fingers.values()];
    const f = this.fit(this.at);
    if (g.mode === 'pinch') {
      if (p.length < 2) return;
      const cx = (p[0].x + p[1].x) / 2;
      const cy = (p[0].y + p[1].y) / 2;
      let z = g.s * Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) / g.d;
      if (z > 5) z = 5 + soft(z - 5, 2);
      const k = z / g.s;
      return this.draw({
        s: z, x: (g.x0 - f.cx) * (1 - k) + g.vx * k + cx - g.x0, y: (g.y0 - f.cy) * (1 - k) + g.vy * k + cy - g.y0,
        o: Math.min(1, 0.3 + 0.7 * z),
      });
    }
    const dx = p[0].x - g.x0;
    const dy = p[0].y - g.y0;
    if (!g.mode) {
      if (Math.hypot(dx, dy) < 8) return;                          // not yet clear what this will be
      g.moved = true;
      g.mode = this.s > 1.01 ? 'pan' : Math.abs(g.t) > 1 || Math.abs(dx) > Math.abs(dy) ? 'page' : 'pull';
      g.x0 = p[0].x;
      g.y0 = p[0].y;
      return;
    }
    g.trail.push({ x: p[0].x, y: p[0].y, at: e.timeStamp });
    while (g.trail.length > 2 && e.timeStamp - g.trail[0].at > 90) g.trail.shift();
    if (g.mode === 'pan') {
      const m = this.edge(this.s);
      this.draw({ x: stretch(g.vx + dx, m.x, window.innerWidth), y: stretch(g.vy + dy, m.y, window.innerHeight) });
    } else if (g.mode === 'page') {
      const pos = this.shown.indexOf(this.at);
      const x = g.t + dx;
      this.slideTo((pos === 0 && x > 0) || (pos === this.shown.length - 1 && x < 0) ? soft(x, window.innerWidth) : x);
    } else {                                                       // pulled: it comes loose and the page shows through
      const far = Math.min(Math.abs(dy) / window.innerHeight, 1);
      this.draw({ x: g.vx + dx, y: g.vy + dy, s: 1 - 0.45 * far, o: 1 - Math.min(far * 1.6, 0.9) });
      this.chrome(far < 0.02);
    }
  }

  private release(e: PointerEvent) {
    const was = this.g;
    if (!this.fingers.delete(e.pointerId) || !was) return;
    if (!this.open) { this.g = null; return; }
    if (this.fingers.size) return this.grab();
    const a = was.trail[0];
    const z = was.trail[was.trail.length - 1];
    const dt = a && z !== a && e.timeStamp - z.at < 80 ? (z.at - a.at) / 1000 : 0;
    const vx = dt ? (z.x - a.x) / dt : 0;
    const vy = dt ? (z.y - a.y) / dt : 0;
    const velocity = { x: vx, y: vy };
    const ahead = (v: number) => (v / 1000) * 0.99 / (1 - 0.99);   // where it would come to rest by itself
    this.g = null;
    if (was.mode === 'page') {
      const rest = this.t + ahead(vx);
      const half = window.innerWidth / 2;
      return this.step(rest < -half && vx <= 40 ? 1 : rest > half && vx >= -40 ? -1 : 0, vx);
    }
    if (was.mode === 'pull') {
      if (Math.abs(this.y + ahead(vy)) > window.innerHeight * 0.22 && this.y * vy >= 0) {
        this.fling = velocity;
        return this.back();
      }
      this.chrome(true);
      return this.go({ x: 0, y: 0, s: 1, o: 1 }, { velocity });
    }
    if (was.moved) {
      if (this.s < 0.75) return this.back();
      const s = this.s < 1.05 ? 1 : Math.min(this.s, 5);
      const m = this.edge(s);
      const k = s / this.s;
      return this.go({
        s, o: 1, x: s === 1 ? 0 : clamp((this.x + ahead(vx)) * k, m.x), y: s === 1 ? 0 : clamp((this.y + ahead(vy)) * k, m.y),
      }, { velocity, done: () => this.closer() });
    }
    if (this.s <= 1) this.step(0);                                 // caught in flight and let go: finish the way
    if (e.type === 'pointercancel') return;
    if (isVideoPhoto(this.o.photos[this.at])) return this.togglePlay();
    // a tap: twice looks closer, once hides or shows what is around the photo
    if (e.timeStamp - this.tapped < 300) {
      this.tapped = 0;
      clearTimeout(this.timers.tap);
      return this.zoomTo(this.s > 1 ? 1 : 2.6, e.clientX, e.clientY);
    }
    this.tapped = e.timeStamp;
    this.timers.tap = window.setTimeout(() => { if (this.open) this.o.viewer.classList.toggle('chrome'); }, 300);
  }

  private settle(px: number, py: number) {
    if (!this.open) return;
    if (this.s < 0.8) this.back(); else this.zoomTo(this.s < 1.05 ? 1 : Math.min(this.s, 5), px, py);
  }

  private wheel(e: WheelEvent) {
    e.preventDefault();
    if (!this.open) return;
    const f = this.fit(this.at);
    if (e.ctrlKey) {                                               // pinch on a trackpad
      this.halt();
      const z = Math.min(Math.max(this.s * Math.exp(-e.deltaY / 100), 0.6), 6);
      const k = z / this.s;
      this.draw({ s: z, o: 1, x: (e.clientX - f.cx) * (1 - k) + this.x * k, y: (e.clientY - f.cy) * (1 - k) + this.y * k });
      clearTimeout(this.timers.wheel);
      this.timers.wheel = window.setTimeout(() => this.settle(f.cx, f.cy), 140);
    } else if (this.s > 1) {
      const m = this.edge(this.s);
      this.halt();
      this.draw({ x: clamp(this.x - e.deltaX, m.x), y: clamp(this.y - e.deltaY, m.y) });
    } else {                                                       // one flick, one photo, however long it rolls on
      clearTimeout(this.timers.swipe);
      this.timers.swipe = window.setTimeout(() => { this.swiped = false; }, 140);
      if (!this.swiped && Math.abs(e.deltaX) > 24 && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        this.swiped = true;
        this.step(e.deltaX > 0 ? 1 : -1);
      }
    }
  }

  private listen() {
    const { viewer, signal } = this.o;
    viewer.addEventListener('pointerdown', (e) => {
      if (!this.open || (e.target as Element).closest('button,input') || e.button || this.fingers.size > 1) return;
      viewer.setPointerCapture(e.pointerId);
      this.fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.grab();
    }, { signal });
    viewer.addEventListener('pointermove', (e) => this.move(e), { signal });
    viewer.addEventListener('pointerup', (e) => this.release(e), { signal });
    viewer.addEventListener('pointercancel', (e) => this.release(e), { signal });
    viewer.addEventListener('wheel', (e) => this.wheel(e), { passive: false, signal });

    // Safari's trackpad pinch; on a phone the fingers do it
    const pinch = (name: string, run: (e: MouseEvent & { scale: number }) => void) =>
      viewer.addEventListener(name, (e) => { e.preventDefault(); run(e as MouseEvent & { scale: number }); }, { signal });
    pinch('gesturestart', () => {
      this.pad = this.open && !this.fingers.size;
      if (!this.pad) return;
      this.halt();
      this.unpage();
      this.slideTo(0);
      this.pad0 = this.s;
    });
    pinch('gesturechange', (e) => {
      if (!this.pad || !this.open) return;
      const f = this.fit(this.at);
      const z = Math.min(Math.max(this.pad0 * e.scale, 0.6), 6);
      const k = z / this.s;
      this.draw({ s: z, o: 1, x: (e.clientX - f.cx) * (1 - k) + this.x * k, y: (e.clientY - f.cy) * (1 - k) + this.y * k });
    });
    pinch('gestureend', () => {
      if (!this.pad) return;
      this.pad = false;
      const f = this.fit(this.at);
      this.settle(f.cx, f.cy);
    });

    window.addEventListener('popstate', this.shut, { signal });
    window.addEventListener('resize', () => {
      if (!this.open) return;
      this.halt();
      this.unpage();
      this.slideTo(0);
      this.arrange();
      this.draw({ x: 0, y: 0, s: 1, o: 1 });
    }, { signal });
  }
}
