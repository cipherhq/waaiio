'use client';

import { useRef, useState } from 'react';

/**
 * Product photos: the main image plus up to 3 gallery images, swiped with CSS scroll-snap
 * (works without JavaScript). The dots follow the swipe and jump to a photo when tapped.
 */
export default function PhotoCarousel({ images, name }: { images: string[]; name: string }) {
  const track = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  if (images.length === 0) return null;

  const onScroll = () => {
    const el = track.current;
    if (el && el.clientWidth > 0) setIndex(Math.round(el.scrollLeft / el.clientWidth));
  };
  const go = (i: number) => {
    const el = track.current;
    if (el) el.scrollTo({ left: i * el.clientWidth, behavior: 'smooth' });
  };

  return (
    <div>
      <div
        ref={track}
        onScroll={onScroll}
        className="flex snap-x snap-mandatory overflow-x-auto rounded-[14px] border border-gray-200 [scrollbar-width:none] dark:border-gray-800 [&::-webkit-scrollbar]:hidden"
      >
        {images.map((src, i) => (
          <img
            key={i}
            src={src}
            alt={i === 0 ? name : `${name} photo ${i + 1}`}
            className="aspect-square w-full shrink-0 snap-center object-cover"
          />
        ))}
      </div>
      {images.length > 1 && (
        <div className="mt-3 flex justify-center gap-1">
          {images.map((_, i) => (
            <button
              key={i}
              type="button"
              aria-label={`Photo ${i + 1} of ${images.length}`}
              aria-current={i === index ? 'true' : undefined}
              onClick={() => go(i)}
              className="flex h-11 w-6 items-center justify-center"
            >
              <span className={`block h-2 w-2 rounded-full ${i === index ? 'bg-gray-900 dark:bg-white' : 'bg-gray-300 dark:bg-gray-700'}`} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
