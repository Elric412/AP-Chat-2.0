/**
 * GlideMenu — one highlight that glides between list items.
 *
 * Any child marked with `data-glide-item` claims the highlight on hover or
 * keyboard focus, and the highlight springs to it instead of each row flashing
 * its own background. The container owns the animation, so rows stay simple.
 */

import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { canHover } from '../../lib/motion';

interface GlideMenuProps {
  children: ReactNode;
  className?: string;
  glideClassName?: string;
}

export function GlideMenu({ children, className, glideClassName }: GlideMenuProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement>(null);
  const glideRef = useRef<HTMLSpanElement>(null);
  const rafRef = useRef<number>(0);
  const lastSizeRef = useRef<{ w: number; h: number }>({ w: -1, h: -1 });
  const visibleRef = useRef<boolean>(false);

  const hideGlide = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    const glide = glideRef.current;
    if (!glide || !visibleRef.current) return;
    visibleRef.current = false;
    glide.dataset.visible = 'false';
    glide.style.opacity = '0';
  }, []);

  const moveToItem = useCallback((item: Element) => {
    const container = containerRef.current;
    const glide = glideRef.current;
    if (!container || !glide || !(item instanceof HTMLElement)) return;

    // Fast path using layout offsets when the item shares the container offsetParent
    let x = 0;
    let y = 0;
    let w = item.offsetWidth;
    let h = item.offsetHeight;
    let useOffsets = false;
    let el: HTMLElement | null = item;
    while (el && el !== container) {
      x += el.offsetLeft;
      y += el.offsetTop;
      const parent: Element | null = el.offsetParent;
      if (parent === container) {
        useOffsets = true;
        break;
      }
      el = parent instanceof HTMLElement ? parent : null;
    }

    if (!useOffsets) {
      const itemRect = item.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      x = itemRect.left - containerRect.left;
      y = itemRect.top - containerRect.top;
      w = itemRect.width;
      h = itemRect.height;
    }

    if (lastSizeRef.current.w !== w || lastSizeRef.current.h !== h) {
      lastSizeRef.current.w = w;
      lastSizeRef.current.h = h;
      glide.style.width = `${w}px`;
      glide.style.height = `${h}px`;
    }

    // Snap without glide transition on initial reveal so it never flies in from (0,0)
    if (!visibleRef.current) {
      glide.style.transitionProperty = 'opacity';
      glide.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      // Force single transition reset frame before enabling transform glide
      void glide.offsetWidth;
      glide.style.transitionProperty = '';
      visibleRef.current = true;
      glide.dataset.visible = 'true';
    } else {
      glide.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    }
    glide.style.opacity = '1';
  }, []);

  const track = useCallback((event: { target: EventTarget | null }) => {
    const container = containerRef.current;
    const target = event.target;
    if (!container || !(target instanceof Element)) return;

    const item = target.closest('[data-glide-item]');
    if (!item || !container.contains(item)) {
      hideGlide();
      return;
    }

    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      moveToItem(item);
    });
  }, [hideGlide, moveToItem]);

  const trackPointer = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' || !canHover()) return;
    track(event);
  }, [track]);

  useEffect(() => () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
  }, []);

  return (
    <div
      ref={containerRef}
      className={className}
      onPointerOver={trackPointer}
      onPointerLeave={hideGlide}
      onFocus={track}
      onBlur={hideGlide}
    >
      <span
        ref={glideRef}
        aria-hidden="true"
        className={glideClassName}
        data-visible="false"
        style={{ opacity: 0, transform: 'translate3d(0, 0, 0)' }}
      />
      {children}
    </div>
  );
}
