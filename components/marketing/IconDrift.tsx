'use client';

import { useEffect, useRef, useState } from 'react';
import SiteIcon, { type SiteIconName } from './SiteIcon';
import styles from './site.module.css';

/**
 * Small tiles that wander slowly behind a section of the home page and show what a shop can do on Waaiio.
 *
 * Put it first inside a `position: relative` section. It is decoration: hidden from screen readers, resting while
 * the section is off screen, stopped by the hero's Pause button (`data-still` on <html>), and still for people who
 * turn motion off. Tiles fade behind words, so text stays easy to read: mark anything that has its own solid
 * background with `data-solid`, and anything the tiles must stay out of on a phone with `data-clear`.
 */

interface Tile { icon: SiteIconName; size: number; x: number; y: number; width: number; height: number; xTime: number; yTime: number; xFrom: number; yFrom: number }

/** Where a tile is between its two ends, 0 to 1, after `turns` crossings. Matches the CSS timing. */
const along = (turns: number) => {
  const t = turns % 2;
  return 0.5 - Math.cos(Math.PI * (t > 1 ? 2 - t : t)) / 2;
};

const STEPS = 120;
const TRIES = 30;

/** Gives each tile a slow path of its own, keeping the best of a few tries so they rarely meet. */
function layOut(icons: SiteIconName[], width: number, height: number): Tile[] {
  const phone = width < 700;
  const size = phone ? 40 : 54;
  const pace = phone ? 10 : 13; // pixels a second
  const count = Math.min(icons.length, Math.max(6, Math.round((width * height) / (phone ? 62000 : 98000))));
  const w = width - size;
  const h = height - size;
  const placed: number[][][] = [];
  return icons.slice(0, count).map((icon, i) => {
    let best: { cost: number; path: number[][]; xFrom: number; yFrom: number; xTime: number; yTime: number } | undefined;
    for (let n = 0; n < TRIES; n++) {
      const xFrom = Math.random() * 2;
      const yFrom = Math.random() * 2;
      const xTime = (w / pace) * (0.85 + Math.random() * 0.5);
      const yTime = (h / pace) * (0.8 + Math.random() * 0.5);
      const path = Array.from({ length: STEPS }, (_, j) => [along(xFrom + (j * 3.5) / xTime) * w, along(yFrom + (j * 3.5) / yTime) * h]);
      let cost = 0;
      for (const other of placed) {
        for (let j = 0; j < STEPS; j++) {
          const gap = Math.hypot(path[j][0] - other[j][0], path[j][1] - other[j][1]);
          const wanted = j < 7 ? size * (phone ? 2.4 : 4) : size * 1.5;
          if (gap < wanted) cost += (wanted - gap) * (j < 7 ? 6 : 1);
        }
      }
      if (!best || cost < best.cost) best = { cost, path, xFrom, yFrom, xTime, yTime };
    }
    const { path, xFrom, yFrom, xTime, yTime } = best!;
    placed.push(path);
    return { icon, size: i % 3 ? size - 8 : size, x: path[0][0], y: path[0][1], width: w, height: h, xTime, yTime, xFrom: -xFrom * xTime, yFrom: -yFrom * yTime };
  });
}

/** A mask that is clear everywhere except softly around the section's words. */
function maskAroundWords(section: HTMLElement, box: DOMRect): string | undefined {
  const scale = 10;
  const canvas = document.createElement('canvas');
  const pen = canvas.getContext('2d');
  if (!pen) return undefined;
  canvas.width = Math.ceil(box.width / scale);
  canvas.height = Math.ceil(box.height / scale);
  pen.scale(1 / scale, 1 / scale);
  pen.fillRect(0, 0, box.width, box.height);
  pen.globalCompositeOperation = 'destination-out';

  const range = document.createRange();
  const texts = document.createTreeWalker(section, NodeFilter.SHOW_TEXT);
  const words: DOMRect[] = [];
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    if (!node.nodeValue?.trim() || node.parentElement?.closest('[data-solid]')) continue;
    range.selectNodeContents(node);
    for (const r of range.getClientRects()) if (r.width > 2) words.push(r);
  }
  pen.globalAlpha = 0.36;
  for (const edge of [46, 36, 26, 17, 8]) {
    pen.beginPath();
    for (const r of words) pen.rect(r.left - box.left - edge, r.top - box.top - edge, r.width + edge * 2, r.height + edge * 2);
    pen.fill();
  }
  if (box.width < 700) {
    pen.globalAlpha = 1;
    for (const el of section.querySelectorAll('[data-clear]')) {
      const r = el.getBoundingClientRect();
      pen.fillRect(0, r.top - box.top - 12, box.width, r.height + 24);
    }
  }
  return `url(${canvas.toDataURL()})`;
}

export default function IconDrift({ icons, light = false }: { icons: SiteIconName[]; light?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [tiles, setTiles] = useState<Tile[]>([]);
  const [mask, setMask] = useState<string>();
  const [resting, setResting] = useState(false);

  useEffect(() => {
    const el = ref.current;
    const section = el?.parentElement;
    if (!el || !section || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout>;
    let width = 0;
    let height = 0;
    const refresh = () => {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height) return;
      // A phone's address bar or a longer example changes the height a little. Only a real change moves the tiles.
      if (Math.abs(box.width - width) > 40 || Math.abs(box.height - height) > 160) {
        width = box.width;
        height = box.height;
        setTiles(layOut(icons, width, height));
      }
      setMask(maskAroundWords(section, box));
    };
    const soon = () => {
      clearTimeout(timer);
      timer = setTimeout(refresh, 200);
    };
    const size = new ResizeObserver(soon);
    size.observe(section);
    const sight = new IntersectionObserver(([entry]) => setResting(!entry.isIntersecting));
    sight.observe(section);
    document.fonts?.ready.then(soon);
    return () => {
      clearTimeout(timer);
      size.disconnect();
      sight.disconnect();
    };
  }, [icons]);

  return (
    <div ref={ref} aria-hidden="true" className={`${styles.sky} ${light ? styles.skyLight : ''} ${resting ? styles.resting : ''}`}>
      <div className={styles.veil} style={{ maskImage: mask, WebkitMaskImage: mask }}>
        {tiles.map((t, i) => (
          <span
            key={t.icon}
            className={styles.sideways}
            style={{ transform: `translateX(${t.x}px)`, animationDuration: `${t.xTime}s`, animationDelay: `${t.xFrom}s`, '--reach': `${t.width}px` } as React.CSSProperties}
          >
            <span
              className={styles.upDown}
              style={{ transform: `translateY(${t.y}px)`, animationDuration: `${t.yTime}s`, animationDelay: `${t.yFrom}s`, '--reach': `${t.height}px` } as React.CSSProperties}
            >
              <span className={`${styles.tile} ${[styles.yellow, styles.white, styles.green, styles.lilac][i % 4]}`} style={{ width: t.size, height: t.size }}>
                <SiteIcon name={t.icon} />
              </span>
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}
