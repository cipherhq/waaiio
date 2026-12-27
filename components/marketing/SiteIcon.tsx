/** Line icons for the public website, drawn on a 64 by 64 grid. Decoration only: always next to words, never instead of them. */
const SHAPES = {
  cart: <><path d="M4 9h8l8 31h29l8-22H15"/><circle cx="24" cy="52" r="5"/><circle cx="45" cy="52" r="5"/><path d="M27 18l3 22M43 18l-3 22"/></>,
  rider: <><circle cx="13" cy="49" r="9"/><circle cx="52" cy="49" r="9"/><path d="M22 49h18l8-20h-7M52 49l-8-26h7"/><path d="M3 21h17v16H3zM3 27h17"/><path d="M22 41h11l4-8-9-10 5-6"/><circle cx="35" cy="9" r="6"/><path d="M33 20l9 6h6"/></>,
  ticket: <><path d="M5 17h54v10a6 6 0 0 0 0 12v10H5V39a6 6 0 0 0 0-12z"/><path d="M40 17v5M40 28v5M40 39v5M14 28h16M14 38h11"/></>,
  calendar: <><rect x="7" y="12" width="50" height="45" rx="7"/><path d="M7 26h50M20 5v13M44 5v13M22 41l8 8 14-15"/></>,
  whatsapp: <><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z" fill="currentColor" stroke="none" transform="scale(2.667)"/></>,
  globe: <><circle cx="32" cy="32" r="25"/><path d="M7 32h50M32 7c9 8 12 16 12 25s-3 17-12 25c-9-8-12-16-12-25s3-17 12-25"/></>,
  scissors: <><circle cx="16" cy="48" r="8"/><circle cx="48" cy="48" r="8"/><path d="M21 42L46 8M43 42L18 8"/></>,
  heart: <><path d="M32 54S8 40 8 24a12.5 12.5 0 0 1 24-5 12.5 12.5 0 0 1 24 5c0 16-24 30-24 30z"/></>,
  card: <><rect x="5" y="13" width="54" height="38" rx="6"/><path d="M5 25h54M14 40h12"/></>,
  plate: <><circle cx="34" cy="32" r="17"/><circle cx="34" cy="32" r="8"/><path d="M8 10v12a5 5 0 0 0 5 5M13 10v44M18 10v12a5 5 0 0 1-5 5M57 10v44"/></>,
  qr: <><path d="M8 8h18v18H8zM38 8h18v18H38zM8 38h18v18H8z"/><path d="M38 38h8v8h-8zM56 38v9M47 56h9M38 55v1"/></>,
  truck: <><path d="M4 14h34v32H4zM38 25h12l10 11v10H38z"/><circle cx="16" cy="48" r="6"/><circle cx="48" cy="48" r="6"/></>,
  receipt: <><path d="M14 6h36v52l-6-5-6 5-6-5-6 5-6-5-6 5z"/><path d="M23 20h18M23 30h18M23 40h9"/></>,
  bag: <><path d="M12 21h40l4 36H8z"/><path d="M22 29V18a10 10 0 0 1 20 0v11"/></>,
  star: <><path d="M32 6l8 17 18 2.5-13 13 3.5 18.5L32 48l-16.5 9L19 38.5 6 25.5 24 23z"/></>,
  box: <><path d="M32 5l25 12v29L32 59 7 46V17z"/><path d="M7 17l25 12 25-12M32 29v30M19 11l25 12v9"/></>,
  chat: <><path d="M8 10h48v34H28L15 56V44H8z"/><path d="M21 27h.1M32 27h.1M43 27h.1"/></>,
  bell: <><path d="M14 46c5-5 5-10 5-18a13 13 0 0 1 26 0c0 8 0 13 5 18zM27 54a5.5 5.5 0 0 0 10 0M32 15V9"/></>,
  store: <><path d="M9 32v25h46V32"/><path d="M5 25L11 8h42l6 17a6.8 6.8 0 0 1-13.5 0 6.8 6.8 0 0 1-13.5 0 6.8 6.8 0 0 1-13.5 0A6.8 6.8 0 0 1 5 25z"/><path d="M26 57V42h12v15"/></>,
  cash: <><rect x="5" y="16" width="54" height="32" rx="4"/><circle cx="32" cy="32" r="8"/><path d="M13 32h.1M51 32h.1"/></>,
  gift: <><path d="M9 28h46v29H9zM5 17h54v11H5zM32 17v40"/><path d="M32 17c-5-12-19-11-16-3 1 3 8 3 16 3zM32 17c5-12 19-11 16-3-1 3-8 3-16 3z"/></>,
  user: <><circle cx="32" cy="20" r="12"/><path d="M10 57c0-14 9-21 22-21s22 7 22 21"/></>,
  bed: <><path d="M5 12v42M5 44h54v10M59 44V34a7 7 0 0 0-7-7H28v17"/><circle cx="16" cy="32" r="6"/></>,
  users: <><circle cx="24" cy="21" r="10"/><path d="M6 54c0-12 8-18 18-18s18 6 18 18M41 12a10 10 0 0 1 0 18M47 37c7 2 11 8 11 17"/></>,
  clock: <><circle cx="32" cy="32" r="25"/><path d="M32 17v16l10 7"/></>,
  tag: <><path d="M7 9v21l27 27 23-23L30 7H9z"/><circle cx="20" cy="20" r="4"/></>,
  mail: <><rect x="5" y="13" width="54" height="38" rx="5"/><path d="M7 17l25 19 25-19"/></>,
  loop: <><path d="M12 28a21 21 0 0 1 37-9l5 6M54 11v14H40M52 36a21 21 0 0 1-37 9l-5-6M10 53V39h14"/></>,
  horn: <><path d="M8 26v13h10l28 14V12L18 26zM18 39l5 17h8l-4-13M54 27a9 9 0 0 1 0 11"/></>,
  poll: <><path d="M12 56V34h10v22zM27 56V10h10v46zM42 56V23h10v33z"/></>,
  mic: <><rect x="23" y="5" width="18" height="32" rx="9"/><path d="M13 29a19 19 0 0 0 38 0M32 48v10M22 58h20"/></>,
  phone: <><rect x="17" y="5" width="30" height="54" rx="6"/><path d="M28 50h8"/></>,
  key: <><circle cx="20" cy="44" r="12"/><path d="M29 35L54 10M44 20l9 9M37 27l6 6"/></>,
  pen: <><path d="M8 56l3-14L44 9l11 11-33 33zM37 16l11 11"/></>,
  flow: <><rect x="6" y="6" width="20" height="14" rx="3"/><rect x="38" y="6" width="20" height="14" rx="3"/><rect x="22" y="44" width="20" height="14" rx="3"/><path d="M16 20v12h32V20M32 32v12"/></>,
};

export type SiteIconName = keyof typeof SHAPES;

export default function SiteIcon({ name, className }: { name: SiteIconName; className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 64 64" fill="none" stroke="currentColor" strokeWidth={4} strokeLinecap="round" strokeLinejoin="round" className={className}>
      {SHAPES[name]}
    </svg>
  );
}
