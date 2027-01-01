/**
 * LiquidGlassFilter — "true" liquid glass for the web.
 *
 * A real app has live, scrolling DOM behind every panel, so a WebGL lens that
 * samples a static texture can't work. Instead we bake the lens OPTICS into an
 * SVG displacement map and drive `backdrop-filter: url(#…)`, so
 * `feDisplacementMap` bends the REAL content behind the glass.
 *
 * Liquid Glass Optics Engine:
 *  - 2D Rounded-Rectangle Signed Distance Field (SDF) normal-map generator.
 *  - C2-continuous quintic/meniscus curvature profile with flat optical center.
 *  - Dual displacement maps: Standard (high refraction rim for inputs, cards, pills)
 *    and Subtle (slim bezel for scrolling headers, sidebars, and drawers).
 *  - Physical Tri-Band Chromatic Dispersion (physically calibrated Abbe number
 *    wavelength ratios: Blue 1.2x, Green 1.0x, Red 0.8x) with arithmetic recombination.
 *  - Smooth, lerp-interpolated cursor specular tracking for fluid liquid reflections.
 */
import { useEffect, useState, useRef } from 'react';

/** Stable ids referenced from globals.css. */
export const LIQUID_FILTER_ID = 'byok-liquid-glass';
export const LIQUID_FILTER_SUBTLE_ID = 'byok-liquid-glass-subtle';

/**
 * Build a 2D rounded-rectangle SDF lens normal map.
 *
 * Computes exact Euclidean distance from the rounded perimeter inwards.
 * The resulting surface normal gradient is encoded into R/G channels (128 = neutral).
 */
function buildLensMap(size: number, band: number, cornerRadius: number): string {
  const n = Math.max(16, Math.round(size));
  const canvas = document.createElement('canvas');
  canvas.width = n;
  canvas.height = n;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const img = ctx.createImageData(n, n);
  const data = img.data;

  const bx = 0.5;
  const by = 0.5;
  const r = Math.min(cornerRadius, 0.45);

  const getDistanceInside = (u: number, v: number): number => {
    const px = Math.abs(u - 0.5);
    const py = Math.abs(v - 0.5);
    const qx = px - (bx - r);
    const qy = py - (by - r);
    const extX = Math.max(qx, 0);
    const extY = Math.max(qy, 0);
    const extLen = Math.sqrt(extX * extX + extY * extY);
    const intDist = Math.min(Math.max(qx, qy), 0);
    const sd = extLen + intDist - r;
    return Math.max(0, -sd);
  };

  // Optical height profile across the perimeter band
  const heightAt = (t: number): number => {
    if (t >= 1) return 1;
    if (t <= 0) return 0;
    // Smootherstep (quintic) combined with spherical meniscus for organic optical falloff
    const s = t * t * t * (t * (t * 6 - 15) + 10);
    const c = Math.sqrt(1 - (1 - t) * (1 - t));
    return 0.6 * s + 0.4 * c;
  };

  const eps = 1 / n;

  for (let y = 0; y < n; y++) {
    const v = (y + 0.5) / n;
    for (let x = 0; x < n; x++) {
      const u = (x + 0.5) / n;
      const idx = (y * n + x) * 4;

      const dCenter = getDistanceInside(u, v);
      const tCenter = Math.min(1, dCenter / band);

      const dRight = getDistanceInside(u + eps, v);
      const dLeft = getDistanceInside(u - eps, v);
      const dDown = getDistanceInside(u, v + eps);
      const dUp = getDistanceInside(u, v - eps);

      const hRight = heightAt(Math.min(1, dRight / band));
      const hLeft = heightAt(Math.min(1, dLeft / band));
      const hDown = heightAt(Math.min(1, dDown / band));
      const hUp = heightAt(Math.min(1, dUp / band));

      const gx = (hRight - hLeft) / (2 * eps);
      const gy = (hDown - hUp) / (2 * eps);

      const maxSlope = 1.25 / band;
      const nx = Math.max(-1, Math.min(1, gx / maxSlope));
      const ny = Math.max(-1, Math.min(1, gy / maxSlope));

      // Negative sign pulls backdrop outward at the rim (edge magnification)
      data[idx] = Math.round(128 - nx * 127);
      data[idx + 1] = Math.round(128 - ny * 127);
      data[idx + 2] = 128;

      // Taper displacement in the central area so text remains 100% sharp
      const rimFactor = 1 - tCenter;
      data[idx + 3] = Math.round(255 * (0.04 + 0.96 * Math.pow(rimFactor, 0.8)));
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

interface LiquidState {
  active: boolean;
  standardMap: string;
  subtleMap: string;
}

/** Observe <html data-glass> so the filter only costs anything in Liquid mode. */
function useLiquidActive(): boolean {
  const [active, setActive] = useState(
    () => typeof document !== 'undefined'
      && document.documentElement.getAttribute('data-glass') === 'liquid',
  );
  useEffect(() => {
    const el = document.documentElement;
    const sync = () => setActive(el.getAttribute('data-glass') === 'liquid');
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(el, { attributes: true, attributeFilter: ['data-glass'] });
    return () => observer.disconnect();
  }, []);
  return active;
}

/** Feature-detect SVG-filter backdrop support. */
function supportsSvgBackdrop(): boolean {
  if (typeof CSS === 'undefined' || !CSS.supports) return false;
  return (
    CSS.supports('backdrop-filter', 'url(#x)')
    || CSS.supports('-webkit-backdrop-filter', 'url(#x)')
  );
}

/**
 * Smooth, lerp-interpolated specular tracking.
 * Provides fluid, organic light pools that follow cursor movement without jitter.
 */
function useSpecularTracking(enabled: boolean): void {
  const targetRef = useRef<{ x: number; y: number }>({ x: 50, y: 10 });
  const currentRef = useRef<{ x: number; y: number }>({ x: 50, y: 10 });

  useEffect(() => {
    if (!enabled) return;
    const fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!fine || calm) return;

    const root = document.documentElement;
    let raf = 0;
    let activeLoop = false;
    let disposed = false;
    let lastX = '';
    let lastY = '';

    const writeVars = (x: number, y: number) => {
      const nextX = `${x.toFixed(2)}%`;
      const nextY = `${y.toFixed(2)}%`;
      if (nextX !== lastX) {
        lastX = nextX;
        root.style.setProperty('--lg-x', nextX);
      }
      if (nextY !== lastY) {
        lastY = nextY;
        root.style.setProperty('--lg-y', nextY);
      }
    };

    const tick = () => {
      raf = 0;
      if (disposed || document.hidden) {
        activeLoop = false;
        return;
      }
      // Fluid exponential decay / lerp
      const factor = 0.14;
      const dx = targetRef.current.x - currentRef.current.x;
      const dy = targetRef.current.y - currentRef.current.y;

      if (Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05) {
        currentRef.current.x = targetRef.current.x;
        currentRef.current.y = targetRef.current.y;
        writeVars(currentRef.current.x, currentRef.current.y);
        activeLoop = false;
        return;
      }

      currentRef.current.x += dx * factor;
      currentRef.current.y += dy * factor;
      writeVars(currentRef.current.x, currentRef.current.y);

      raf = requestAnimationFrame(tick);
    };

    const wake = () => {
      if (disposed || document.hidden || activeLoop) return;
      activeLoop = true;
      raf = requestAnimationFrame(tick);
    };

    const onMove = (ev: PointerEvent) => {
      targetRef.current.x = (ev.clientX / window.innerWidth) * 100;
      targetRef.current.y = (ev.clientY / window.innerHeight) * 100;
      wake();
    };

    const onVisibility = () => {
      if (document.hidden && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
        activeLoop = false;
      } else if (!document.hidden) {
        wake();
      }
    };

    root.setAttribute('data-liquid-specular', 'true');
    writeVars(currentRef.current.x, currentRef.current.y);
    window.addEventListener('pointermove', onMove, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      disposed = true;
      activeLoop = false;
      window.removeEventListener('pointermove', onMove);
      document.removeEventListener('visibilitychange', onVisibility);
      if (raf) cancelAnimationFrame(raf);
      root.removeAttribute('data-liquid-specular');
      root.style.removeProperty('--lg-x');
      root.style.removeProperty('--lg-y');
    };
  }, [enabled]);
}

export function LiquidGlassFilter(): JSX.Element | null {
  const active = useLiquidActive();
  const [state, setState] = useState<LiquidState>({ active: false, standardMap: '', subtleMap: '' });
  useSpecularTracking(active);

  useEffect(() => {
    if (!active) {
      setState({ active: false, standardMap: '', subtleMap: '' });
      document.documentElement.removeAttribute('data-liquid-refract');
      return;
    }
    if (!supportsSvgBackdrop()) {
      document.documentElement.removeAttribute('data-liquid-refract');
      setState({ active: true, standardMap: '', subtleMap: '' });
      return;
    }

    // Standard map: 18% bezel band, 16% rounded corner
    const standardMap = buildLensMap(256, 0.18, 0.16);
    // Subtle map: 8% slim bezel band for wide/tall navigation surfaces
    const subtleMap = buildLensMap(256, 0.08, 0.08);

    document.documentElement.setAttribute('data-liquid-refract', 'true');
    setState({ active: true, standardMap, subtleMap });

    return () => {
      document.documentElement.removeAttribute('data-liquid-refract');
    };
  }, [active]);

  if (!state.active || !state.standardMap) return null;

  return (
    <svg
      aria-hidden="true"
      width="0"
      height="0"
      style={{ position: 'absolute', width: 0, height: 0, pointerEvents: 'none' }}
    >
      <defs>
        {/* Primary Liquid Glass Lens: Tri-band Chromatic Dispersion */}
        <filter
          id={LIQUID_FILTER_ID}
          x="-5%"
          y="-5%"
          width="110%"
          height="110%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={state.standardMap}
            preserveAspectRatio="none"
            x="0"
            y="0"
            width="100%"
            height="100%"
            result="lens"
          />

          {/* Tri-band physical chromatic split (dispersion: Blue > Green > Red) */}
          <feDisplacementMap in="SourceGraphic" in2="lens" scale="18" xChannelSelector="R" yChannelSelector="G" result="passR" />
          <feDisplacementMap in="SourceGraphic" in2="lens" scale="22" xChannelSelector="R" yChannelSelector="G" result="passG" />
          <feDisplacementMap in="SourceGraphic" in2="lens" scale="27" xChannelSelector="R" yChannelSelector="G" result="passB" />

          {/* Pure channel extraction */}
          <feColorMatrix in="passR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="onlyR" />
          <feColorMatrix in="passG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="onlyG" />
          <feColorMatrix in="passB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="onlyB" />

          {/* Additive recombination preserving pure luminance */}
          <feComposite in="onlyR" in2="onlyG" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="rg" />
          <feComposite in="rg" in2="onlyB" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="chroma" />

          {/* Sub-pixel smoothing */}
          <feGaussianBlur in="chroma" stdDeviation="0.4" result="refracted" />
        </filter>

        {/* Subtle Liquid Glass Lens for large scrolling navigation panels */}
        <filter
          id={LIQUID_FILTER_SUBTLE_ID}
          x="-2%"
          y="-2%"
          width="104%"
          height="104%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={state.subtleMap}
            preserveAspectRatio="none"
            x="0"
            y="0"
            width="100%"
            height="100%"
            result="lensSubtle"
          />

          <feDisplacementMap in="SourceGraphic" in2="lensSubtle" scale="10" xChannelSelector="R" yChannelSelector="G" result="subtleR" />
          <feDisplacementMap in="SourceGraphic" in2="lensSubtle" scale="12" xChannelSelector="R" yChannelSelector="G" result="subtleG" />
          <feDisplacementMap in="SourceGraphic" in2="lensSubtle" scale="15" xChannelSelector="R" yChannelSelector="G" result="subtleB" />

          <feColorMatrix in="subtleR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="subtleOnlyR" />
          <feColorMatrix in="subtleG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="subtleOnlyG" />
          <feColorMatrix in="subtleB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="subtleOnlyB" />

          <feComposite in="subtleOnlyR" in2="subtleOnlyG" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="subtleRg" />
          <feComposite in="subtleRg" in2="subtleOnlyB" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" result="subtleChroma" />

          <feGaussianBlur in="subtleChroma" stdDeviation="0.3" result="refractedSubtle" />
        </filter>
      </defs>
    </svg>
  );
}

export default LiquidGlassFilter;
