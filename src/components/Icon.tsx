import type { ReactNode } from 'react';

const P: Record<string, ReactNode> = {
  home: (<><path d="M3 11.5 12 4l9 7.5" /><path d="M5.5 10v9.5h13V10" /></>),
  book: (<><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z" /><path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5" /></>),
  quill: (<><path d="M20 4c-6.5.6-11.5 4.6-13.5 11L5 20l4.5-1.8C16 16 19.5 11 20 4z" /><path d="M5 20l6.5-6.5" /></>),
  user: (<><circle cx="12" cy="8" r="4" /><path d="M4.5 21c.6-4 3.6-6.2 7.5-6.2s6.9 2.2 7.5 6.2" /></>),
  gear: (<><path d="M4 7h8M16 7h4M4 12h2M10 12h10M4 17h10M18 17h2" /><circle cx="14" cy="7" r="2" /><circle cx="8" cy="12" r="2" /><circle cx="16" cy="17" r="2" /></>),
  dice: (<><rect x="4" y="4" width="16" height="16" rx="3.5" /><circle cx="8.5" cy="8.5" r="1" fill="currentColor" /><circle cx="15.5" cy="15.5" r="1" fill="currentColor" /><circle cx="12" cy="12" r="1" fill="currentColor" /></>),
  send: (<><path d="M21 3 10.5 13.5" /><path d="M21 3l-6.5 18-4-8-8-4z" /></>),
  back: (<path d="M15 5l-7 7 7 7" />),
  save: (<><path d="M12 3v12" /><path d="M7 10l5 5 5-5" /><path d="M4 20h16" /></>),
  rewind: (<><path d="M4 12a8 8 0 1 0 2.6-5.9" /><path d="M4 4v4.5h4.5" /></>),
  refresh: (<><path d="M20 12a8 8 0 1 1-2.4-5.7" /><path d="M20 4v4.5h-4.5" /></>),
  external: (<><path d="M14 4h6v6" /><path d="M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></>),
  plus: (<><path d="M12 5v14" /><path d="M5 12h14" /></>),
  trash: (<><path d="M4 7h16" /><path d="M9 7V4h6v3" /><path d="M6.5 7l1 13h9l1-13" /></>),
  copy: (<><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></>),
  play: (<path d="M7 5l12 7-12 7z" fill="currentColor" />),
  sparkle: (<><path d="M12 3l1.9 5.4L19 10l-5.1 1.6L12 17l-1.9-5.4L5 10l5.1-1.6z" /><path d="M19 16l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z" /></>),
  lock: (<><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>),
  users: (<><circle cx="9" cy="8" r="3.2" /><path d="M3 20c.5-3.3 2.9-5 6-5s5.5 1.7 6 5" /><path d="M16 5.2a3.2 3.2 0 0 1 0 5.6" /><path d="M17.5 15.3c1.8.5 3 2 3.5 4.7" /></>),
  edit: (<><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M14.5 5.5l4 4" /></>),
};

export function Icon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {P[name] || null}
    </svg>
  );
}
