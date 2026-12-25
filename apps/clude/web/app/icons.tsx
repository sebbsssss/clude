// Drawn with straight lines, like the logo.

const SHAPES = {
  add: 'M12 4v16M4 12h16',
  menu: 'M4 8h16M4 16h16',
  close: 'M5 5l14 14M19 5L5 19',
  send: 'M12 20V5M5 12l7-7 7 7',
  clip: 'M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.3 3.3 0 0 1 4.7 4.7L9.4 17a1.7 1.7 0 0 1-2.4-2.4L14.5 7',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  check: 'M4 12.5l5.5 5.5L20 7',
  edit: 'M4 20h4L20 8l-4-4L4 16zM13 7l4 4',
  delete: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  again: 'M19 5v5h-5M19 10a8 8 0 1 0 1 5',
  search: 'M10.5 17a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM15.5 15.5L21 21',
  down: 'M6 9l6 6 6-6',
  memory: 'M8 4h12v16H4V8zM8 12h8M8 16h5',
  connect: 'M9 7V3M15 7V3M6 7h12v5a6 6 0 0 1-12 0zM12 18v3',
  code: 'M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16',
  settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M13 4.5v5h4v-5zM7 14.5v5h4v-5z',
  more: 'M5 11h2v2H5zM11 11h2v2h-2zM17 11h2v2h-2z',
  leave: 'M14 4H5v16h9M10 12h11M17 8l4 4-4 4',
  file: 'M6 3h8l5 5v13H6zM14 3v5h5',
  away: 'M8 5h11v11M19 5L5 19',
  chat: 'M4 4h16v12H11l-5 4v-4H4z',
  undo: 'M8 5L4 9l4 4M4 9h10a5.5 5.5 0 0 1 0 11h-4',
  warning: 'M12 4L2.5 20h19zM12 10v4.5M12 17v.5',
} as const;

export type IconName = keyof typeof SHAPES;

export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg class="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
      <path d={SHAPES[name]} />
    </svg>
  );
}

/** Goes round while something is being fetched. */
export const Waiting = ({ label = 'One moment' }: { label?: string }) => <span class="waiting" role="status" aria-label={label} />;
