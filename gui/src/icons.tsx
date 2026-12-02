/* Cleanroom geometric SVG icons (24x24 grid, stroke=currentColor), plus official third-party brand marks noted inline. */
import type { SVGProps } from "react";

type P = SVGProps<SVGSVGElement> & { size?: number };
const S = ({ size, width, height, ...props }: P) => ({
  ...(width !== undefined ? { width } : size !== undefined ? { width: size } : {}),
  ...(height !== undefined ? { height } : size !== undefined ? { height: size } : {}),
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  ...props,
});

export const IconGrid = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="3" width="8" height="8" rx="1" />
    <rect x="13" y="3" width="8" height="8" rx="1" />
    <rect x="3" y="13" width="8" height="8" rx="1" />
    <rect x="13" y="13" width="8" height="8" rx="1" />
  </svg>
);

export const IconServer = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="4" width="18" height="7" rx="1.5" />
    <rect x="3" y="13" width="18" height="7" rx="1.5" />
    <line x1="7" y1="7.5" x2="7.5" y2="7.5" />
    <line x1="7" y1="16.5" x2="7.5" y2="16.5" />
  </svg>
);

export const IconBoxes = (p: P) => (
  <svg {...S(p)}>
    <polygon points="12 2 20 6 20 18 12 22 4 18 4 6" />
    <polyline points="4 6 12 10 20 6" />
    <line x1="12" y1="10" x2="12" y2="22" />
  </svg>
);

export const IconBot = (p: P) => (
  <svg {...S(p)}>
    <rect x="4" y="7" width="16" height="12" rx="2.5" />
    <line x1="12" y1="7" x2="12" y2="3" />
    <line x1="9" y1="3" x2="15" y2="3" />
    <circle cx="9" cy="13" r="1" />
    <circle cx="15" cy="13" r="1" />
  </svg>
);

export const IconList = (p: P) => (
  <svg {...S(p)}>
    <line x1="8" y1="6" x2="20" y2="6" />
    <line x1="8" y1="12" x2="20" y2="12" />
    <line x1="8" y1="18" x2="20" y2="18" />
    <line x1="4" y1="6" x2="4.5" y2="6" />
    <line x1="4" y1="12" x2="4.5" y2="12" />
    <line x1="4" y1="18" x2="4.5" y2="18" />
  </svg>
);

export const IconMenu = (p: P) => (
  <svg {...S(p)}>
    <line x1="4" y1="6" x2="20" y2="6" />
    <line x1="4" y1="12" x2="20" y2="12" />
    <line x1="4" y1="18" x2="20" y2="18" />
  </svg>
);

export const IconPanelLeft = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <line x1="9" y1="4" x2="9" y2="20" />
  </svg>
);

export const IconTerminal = (p: P) => (
  <svg {...S(p)}>
    <polyline points="4 17 10 12 4 7" />
    <line x1="12" y1="18" x2="20" y2="18" />
  </svg>
);

export const IconActivity = (p: P) => (
  <svg {...S(p)}>
    <polyline points="2 12 6 12 9 4 15 20 18 12 22 12" />
  </svg>
);

export const IconHardDrive = (p: P) => (
  <svg {...S(p)}>
    <polygon points="5 4 19 4 21 12 21 20 3 20 3 12" />
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="7" y1="16" x2="7.5" y2="16" />
    <line x1="11" y1="16" x2="11.5" y2="16" />
  </svg>
);

export const IconCheck = (p: P) => (
  <svg {...S(p)}>
    <polyline points="5 13 9.5 17.5 19 7" />
  </svg>
);

export const IconX = (p: P) => (
  <svg {...S(p)}>
    <line x1="6" y1="6" x2="18" y2="18" />
    <line x1="18" y1="6" x2="6" y2="18" />
  </svg>
);

export const IconPlus = (p: P) => (
  <svg {...S(p)}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

export const IconMinus = (p: P) => (
  <svg {...S(p)}>
    <line x1="5" y1="12" x2="19" y2="12" />
  </svg>
);

export const IconRefresh = (p: P) => (
  <svg {...S(p)}>
    <path d="M20 12A8 8 0 0 1 6 17.5" />
    <path d="M4 12A8 8 0 0 1 18 6.5" />
    <polyline points="16 4 19 7 15 8" />
    <polyline points="8 20 5 17 9 16" />
  </svg>
);

/** Busy indicator for a pending action; render it with `animate-spin` (motion-reduce users get a still ring). */
export const IconSpinner = (p: P) => (
  <svg {...S(p)}>
    <path d="M21 12A9 9 0 1 1 12 3" />
  </svg>
);

export const IconHistory = (p: P) => (
  <svg {...S(p)}>
    <path d="M4 12A8 8 0 1 0 6.5 6.2" />
    <polyline points="4 4 4 8 8 8" />
    <polyline points="12 7 12 12 15.5 14" />
  </svg>
);

export const IconPause = (p: P) => (
  <svg {...S(p)}>
    <line x1="8" y1="5" x2="8" y2="19" />
    <line x1="16" y1="5" x2="16" y2="19" />
  </svg>
);

export const IconPlay = (p: P) => (
  <svg {...S(p)}>
    <polygon points="7 5 19 12 7 19" />
  </svg>
);

export const IconTrash = (p: P) => (
  <svg {...S(p)}>
    <line x1="4" y1="6" x2="20" y2="6" />
    <polyline points="9 6 9 4 15 4 15 6" />
    <polygon points="6 6 18 6 17 20 7 20" />
  </svg>
);

export const IconEye = (p: P) => (
  <svg {...S(p)}>
    <path d="M2 12Q12 4 22 12Q12 20 2 12Z" />
    <circle cx="12" cy="12" r="2.5" />
  </svg>
);

export const IconEyeOff = (p: P) => (
  <svg {...S(p)}>
    <path d="M3 12Q12 5 21 12" />
    <path d="M3 12Q12 19 21 12" />
    <line x1="4" y1="4" x2="20" y2="20" />
  </svg>
);

export const IconPencil = (p: P) => (
  <svg {...S(p)}>
    <polygon points="15 4 20 9 9 20 4 20 4 15" />
    <line x1="12" y1="20" x2="20" y2="20" />
  </svg>
);

export const IconAlert = (p: P) => (
  <svg {...S(p)}>
    <polygon points="12 3 21 20 3 20" />
    <line x1="12" y1="10" x2="12" y2="14" />
    <line x1="12" y1="17" x2="12.5" y2="17" />
  </svg>
);

export const IconInfo = (p: P) => (
  <svg {...S(p)}>
    <circle cx="12" cy="12" r="9" />
    <line x1="12" y1="11" x2="12" y2="16" />
    <line x1="12" y1="8" x2="12.5" y2="8" />
  </svg>
);

export const IconSearch = (p: P) => (
  <svg {...S(p)}>
    <circle cx="10.5" cy="10.5" r="6.5" />
    <line x1="15.5" y1="15.5" x2="20.5" y2="20.5" />
  </svg>
);

export const IconArrowUp = (p: P) => (
  <svg {...S(p)}>
    <line x1="12" y1="19" x2="12" y2="5" />
    <polyline points="6 11 12 5 18 11" />
  </svg>
);

export const IconArrowDown = (p: P) => (
  <svg {...S(p)}>
    <line x1="12" y1="5" x2="12" y2="19" />
    <polyline points="6 13 12 19 18 13" />
  </svg>
);

export const IconDownload = (p: P) => (
  <svg {...S(p)}>
    <polyline points="4 16 4 20 20 20 20 16" />
    <polyline points="7 11 12 16 17 11" />
    <line x1="12" y1="4" x2="12" y2="16" />
  </svg>
);

export const IconChevron = (p: P) => (
  <svg {...S(p)}>
    <polyline points="9 6 15 12 9 18" />
  </svg>
);

/** Official GitHub Invertocat mark (MIT via `@astrojs/starlight`; see `THIRD_PARTY_NOTICES.md`). */
export const IconGithub = ({ size, width, height, ...props }: P) => (
  <svg
    {...(width !== undefined ? { width } : size !== undefined ? { width: size } : {})}
    {...(height !== undefined ? { height } : size !== undefined ? { height: size } : {})}
    viewBox="0 0 24 24"
    fill="currentColor"
    {...props}
  >
    <path d="M12 .3a12 12 0 0 0-3.8 23.38c.6.12.83-.26.83-.57L9 21.07c-3.34.72-4.04-1.61-4.04-1.61-.55-1.39-1.34-1.76-1.34-1.76-1.08-.74.09-.73.09-.73 1.2.09 1.83 1.24 1.83 1.24 1.08 1.83 2.81 1.3 3.5 1 .1-.78.42-1.31.76-1.61-2.67-.3-5.47-1.33-5.47-5.93 0-1.31.47-2.38 1.24-3.22-.14-.3-.54-1.52.1-3.18 0 0 1-.32 3.3 1.23a11.5 11.5 0 0 1 6 0c2.28-1.55 3.29-1.23 3.29-1.23.64 1.66.24 2.88.12 3.18a4.65 4.65 0 0 1 1.23 3.22c0 4.61-2.8 5.63-5.48 5.92.42.36.81 1.1.81 2.22l-.01 3.29c0 .31.2.69.82.57A12 12 0 0 0 12 .3Z" />
  </svg>
);

export const IconPower = (p: P) => (
  <svg {...S(p)}>
    <path d="M18 6A8.5 8.5 0 1 1 6 6" />
    <line x1="12" y1="3" x2="12" y2="12" />
  </svg>
);

export const IconExternal = (p: P) => (
  <svg {...S(p)}>
    <polyline points="15 4 20 4 20 9" />
    <line x1="11" y1="13" x2="20" y2="4" />
    <polyline points="19 13 19 20 4 20 4 5 11 5" />
  </svg>
);

export const IconKey = (p: P) => (
  <svg {...S(p)}>
    <circle cx="8" cy="15" r="4" />
    <line x1="11" y1="12" x2="20" y2="4" />
    <line x1="16" y1="7" x2="19" y2="10" />
    <line x1="13.5" y1="9.5" x2="16" y2="12" />
  </svg>
);

/** Terminal prompt glyph (`>_`) inside an outer ring for the Accounts & Codex nav group. */
export const IconCodex = (p: P) => (
  <svg {...S(p)}>
    <circle cx="12" cy="12" r="9.5" />
    <polyline points="7.5 9.5 11 12 7.5 14.5" />
    <line x1="12.5" y1="15" x2="16.5" y2="15" />
  </svg>
);

export const IconLock = (p: P) => (
  <svg {...S(p)}>
    <rect x="4" y="11" width="16" height="10" rx="2" />
    <path d="M8 11V7A4 4 0 0 1 16 7V11" />
  </svg>
);

export const IconTicket = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="6" width="18" height="12" rx="2" />
    <line x1="13" y1="6" x2="13" y2="9" />
    <line x1="13" y1="11.5" x2="13" y2="12.5" />
    <line x1="13" y1="15" x2="13" y2="18" />
  </svg>
);

export const IconLink = (p: P) => (
  <svg {...S(p)}>
    <path d="M10 16H7A4 4 0 0 1 7 8H10" />
    <path d="M14 8H17A4 4 0 0 1 17 16H14" />
    <line x1="8.5" y1="12" x2="15.5" y2="12" />
  </svg>
);

export const IconRoute = (p: P) => (
  <svg {...S(p)}>
    <circle cx="6" cy="18" r="2.5" />
    <circle cx="18" cy="6" r="2.5" />
    <path d="M8.5 18H16A3 3 0 0 0 16 12H8A3 3 0 0 1 8 6H15.5" />
  </svg>
);

export const IconPlug = (p: P) => (
  <svg {...S(p)}>
    <line x1="12" y1="21" x2="12" y2="16" />
    <line x1="9" y1="8" x2="9" y2="3" />
    <line x1="15" y1="8" x2="15" y2="3" />
    <path d="M6 8H18V12A4 4 0 0 1 14 16H10A4 4 0 0 1 6 12Z" />
  </svg>
);

export const IconSun = (p: P) => (
  <svg {...S(p)}>
    <circle cx="12" cy="12" r="4" />
    <line x1="12" y1="2" x2="12" y2="4.5" />
    <line x1="12" y1="19.5" x2="12" y2="22" />
    <line x1="2" y1="12" x2="4.5" y2="12" />
    <line x1="19.5" y1="12" x2="22" y2="12" />
    <line x1="5" y1="5" x2="6.8" y2="6.8" />
    <line x1="17.2" y1="17.2" x2="19" y2="19" />
    <line x1="5" y1="19" x2="6.8" y2="17.2" />
    <line x1="17.2" y1="6.8" x2="19" y2="5" />
  </svg>
);

export const IconMoon = (p: P) => (
  <svg {...S(p)}>
    <path d="M20 13.5A8.5 8.5 0 1 1 10.5 4A6.5 6.5 0 0 0 20 13.5Z" />
  </svg>
);

export const IconMonitor = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="4" width="18" height="13" rx="1.5" />
    <line x1="8" y1="21" x2="16" y2="21" />
    <line x1="12" y1="17" x2="12" y2="21" />
  </svg>
);

export const IconGlobe = (p: P) => (
  <svg {...S(p)}>
    <circle cx="12" cy="12" r="9" />
    <line x1="3" y1="12" x2="21" y2="12" />
    <ellipse cx="12" cy="12" rx="4" ry="9" />
  </svg>
);

/** Crossed arrows — Combos workspace nav / rail marker (load-balance / hop). */
export const IconShuffle = (p: P) => (
  <svg {...S(p)}>
    <polyline points="17 4 21 7 17 10" />
    <polyline points="17 14 21 17 17 20" />
    <polyline points="3 17 8 17 15 7 21 7" />
    <polyline points="3 7 8 7 10 10" />
    <polyline points="13 14 15 17 21 17" />
  </svg>
);

export const IconGrip = (p: P) => (
  <svg {...S(p)}>
    <circle cx="9" cy="6" r="1" fill="currentColor" stroke="none" />
    <circle cx="15" cy="6" r="1" fill="currentColor" stroke="none" />
    <circle cx="9" cy="12" r="1" fill="currentColor" stroke="none" />
    <circle cx="15" cy="12" r="1" fill="currentColor" stroke="none" />
    <circle cx="9" cy="18" r="1" fill="currentColor" stroke="none" />
    <circle cx="15" cy="18" r="1" fill="currentColor" stroke="none" />
  </svg>
);

export const IconStar = (p: P) => (
  <svg {...S(p)}>
    <polygon points="12 3 14.8 8.8 21 9.6 16.5 14 17.6 20.5 12 17.4 6.4 20.5 7.5 14 3 9.6 9.2 8.8" />
  </svg>
);

export const IconFilter = (p: P) => (
  <svg {...S(p)}>
    <polygon points="4 5 20 5 14 12 14 18 10 20 10 12" />
  </svg>
);

/** Radial sunburst mark, matching currentColor stroke weight. */
export const IconClaude = (p: P) => (
  <svg {...S(p)}>
    <line x1="12" y1="3" x2="12" y2="21" />
    <line x1="3" y1="12" x2="21" y2="12" />
    <line x1="5.5" y1="5.5" x2="18.5" y2="18.5" />
    <line x1="18.5" y1="5.5" x2="5.5" y2="18.5" />
    <line x1="8.5" y1="4" x2="15.5" y2="20" />
    <line x1="4" y1="8.5" x2="20" y2="15.5" />
    <line x1="4" y1="15.5" x2="20" y2="8.5" />
    <line x1="8.5" y1="20" x2="15.5" y2="4" />
  </svg>
);

export const IconCopy = (p: P) => (
  <svg {...S(p)}>
    <rect x="8" y="8" width="12" height="12" rx="2" />
    <path d="M5 15H4A1.5 1.5 0 0 1 2.5 13.5V4A1.5 1.5 0 0 1 4 2.5H13.5A1.5 1.5 0 0 1 15 4V5" />
  </svg>
);

export const IconHelp = (p: P) => (
  <svg {...S(p)}>
    <circle cx="12" cy="12" r="9.5" />
    <path d="M9.5 9A2.8 2.8 0 0 1 15 9.5C15 11.5 12 12 12 14" />
    <line x1="12" y1="17" x2="12.5" y2="17" />
  </svg>
);

export const IconHome = (p: P) => (
  <svg {...S(p)}>
    <polyline points="3 10 12 3 21 10 21 20 3 20 3 10" />
    <polyline points="9.5 20 9.5 13 14.5 13 14.5 20" />
  </svg>
);

export const IconLaptop = (p: P) => (
  <svg {...S(p)}>
    <rect x="4" y="5" width="16" height="11" rx="1.5" />
    <polygon points="2 19 4 16 20 16 22 19" />
  </svg>
);

export const IconDesktopSettings = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="4" width="18" height="13" rx="1.5" />
    <line x1="8" y1="21" x2="16" y2="21" />
    <line x1="12" y1="17" x2="12" y2="21" />
    <circle cx="12" cy="10.5" r="2" />
    <line x1="12" y1="7" x2="12" y2="8.5" />
    <line x1="12" y1="12.5" x2="12" y2="14" />
    <line x1="8.5" y1="10.5" x2="10" y2="10.5" />
    <line x1="14" y1="10.5" x2="15.5" y2="10.5" />
  </svg>
);

export const IconSettings = (p: P) => (
  <svg {...S(p)}>
    <circle cx="12" cy="12" r="3" />
    <circle cx="12" cy="12" r="7" strokeDasharray="3 2.5" />
    <line x1="12" y1="2" x2="12" y2="4.5" />
    <line x1="12" y1="19.5" x2="12" y2="22" />
    <line x1="2" y1="12" x2="4.5" y2="12" />
    <line x1="19.5" y1="12" x2="22" y2="12" />
  </svg>
);

export const IconInbox = (p: P) => (
  <svg {...S(p)}>
    <polygon points="5 5 19 5 21 12 21 19 3 19 3 12" />
    <polyline points="3 12 8.5 12 10 15 14 15 15.5 12 21 12" />
  </svg>
);

export const IconShieldCheck = (p: P) => (
  <svg {...S(p)}>
    <polygon points="12 3 20 6 20 12 12 21 4 12 4 6" />
    <polyline points="8.5 12 11 14.5 15.5 9.5" />
  </svg>
);

export const IconCalendar = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="4" width="18" height="17" rx="2" />
    <line x1="8" y1="2" x2="8" y2="6" />
    <line x1="16" y1="2" x2="16" y2="6" />
    <line x1="3" y1="10" x2="21" y2="10" />
  </svg>
);

export const IconChartBar = (p: P) => (
  <svg {...S(p)}>
    <polyline points="3 3 3 21 21 21" />
    <line x1="8" y1="17" x2="8" y2="13" />
    <line x1="13" y1="17" x2="13" y2="6" />
    <line x1="18" y1="17" x2="18" y2="10" />
  </svg>
);

export const IconColumns3 = (p: P) => (
  <svg {...S(p)}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <line x1="9" y1="4" x2="9" y2="20" />
    <line x1="15" y1="4" x2="15" y2="20" />
  </svg>
);
