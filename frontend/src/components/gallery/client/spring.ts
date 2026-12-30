export type Values = Record<string, number>;
export interface Running {
  /** Stops where it is and tells how fast it was going. */
  stop: () => Values;
}
interface SpringOptions {
  velocity?: Values;
  response?: number;
  step: (now: Values) => void;
  done?: () => void;
}

const calm = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** A critically damped spring that can be stopped anywhere and goes on with the speed it had. */
export function spring(from: Values, to: Values, { velocity = {}, response = 0.36, step, done }: SpringOptions): Running {
  if (calm()) {
    step(to);
    done?.();
    return { stop: () => ({}) };
  }
  const k = (2 * Math.PI / response) ** 2;
  const c = 4 * Math.PI / response;
  const now: Values = { ...from };
  const v: Values = {};
  for (const n in to) v[n] = velocity[n] || 0;
  let last = performance.now();
  let raf = requestAnimationFrame(function frame(t) {
    let dt = Math.min((t - last) / 1000, 0.5);
    let still = true;
    last = t;
    for (; dt > 0; dt -= 0.004) {
      const h = Math.min(dt, 0.004);
      for (const n in to) {
        v[n] += (-k * (now[n] - to[n]) - c * v[n]) * h;
        now[n] += v[n] * h;
      }
    }
    for (const n in to) {
      const small = n === 's' || n === 'o' ? 0.001 : 0.3;
      if (Math.abs(now[n] - to[n]) > small || Math.abs(v[n]) > small * 12) still = false;
    }
    step(still ? to : now);
    if (still) done?.();
    else raf = requestAnimationFrame(frame);
  });
  return {
    stop() {
      cancelAnimationFrame(raf);
      return { ...v };
    },
  };
}

export const clamp = (v: number, max: number) => Math.min(Math.max(v, -max), max);
export const soft = (over: number, size: number) => (over * size * 0.55) / (size + 0.55 * Math.abs(over));
/** Follows 1:1 up to the edge, then gives way less and less. */
export const stretch = (v: number, max: number, size: number) =>
  Math.abs(v) > max ? clamp(v, max) + soft(v - clamp(v, max), size) : v;
