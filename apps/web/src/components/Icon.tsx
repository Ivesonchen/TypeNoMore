/**
 * Inline SVG icon set. We avoid Google Fonts (Material Symbols, Inter, etc.)
 * to keep the renderer offline-friendly and the CSP locked down to `'self'`
 * — pulling icon glyphs over the network would require adding
 * `font-src https://fonts.gstatic.com` to `tauri.conf.json#app.security.csp`.
 *
 * Paths are simplified Material Symbols Outlined glyphs, copyright Google,
 * licensed Apache 2.0. Keep `viewBox="0 0 24 24"` and rely on currentColor.
 */

import type { SVGProps } from 'react';

type IconProps = Omit<SVGProps<SVGSVGElement>, 'viewBox' | 'children'> & {
  size?: number;
  /** Sets stroke-width if the icon uses stroke. Filled icons ignore this. */
  strokeWidth?: number;
};

function base({ size = 20, ...rest }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    'aria-hidden': true,
    focusable: false as const,
    ...rest,
  };
}

export function MicIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M12 14a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v5a3 3 0 0 0 3 3Zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2Z" />
    </svg>
  );
}

export function MicOffIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M19 11h-1.7a5.4 5.4 0 0 1-.3 1.85l1.46 1.46A7 7 0 0 0 19 11Zm-7 1.6L8.4 9.1V11a3.6 3.6 0 0 0 3.6 3.6c.13 0 .25-.01.37-.04ZM4.41 3.13 3 4.54 8 9.54V11a4 4 0 0 0 4 4 4 4 0 0 0 .76-.08l1.43 1.43A6.94 6.94 0 0 1 11 17.92V21h2v-3.08a7 7 0 0 0 3.42-1.36L19.46 20l1.41-1.41ZM15 6a3 3 0 0 0-6 0v.7l6 6V6Z" />
    </svg>
  );
}

export function SettingsIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M19.14 12.94c.04-.31.06-.62.06-.94 0-.32-.02-.63-.06-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.5.5 0 0 0-.6-.22l-2.39.96a7.03 7.03 0 0 0-1.62-.94l-.36-2.54a.5.5 0 0 0-.5-.41h-3.84a.5.5 0 0 0-.5.41l-.36 2.54c-.59.24-1.13.55-1.62.94l-2.39-.96a.5.5 0 0 0-.6.22L2.74 8.87a.49.49 0 0 0 .12.61l2.03 1.58c-.04.31-.06.62-.06.94 0 .32.02.63.06.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.14.24.43.34.7.22l2.39-.96c.5.39 1.04.7 1.62.94l.36 2.54c.04.25.25.41.5.41h3.84c.25 0 .46-.16.5-.41l.36-2.54c.59-.24 1.13-.55 1.62-.94l2.39.96c.27.12.56.02.7-.22l1.92-3.32a.49.49 0 0 0-.12-.61l-2.03-1.58ZM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2Z" />
    </svg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41Z" />
    </svg>
  );
}

export function ChevronDownIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41Z" />
    </svg>
  );
}

export function GitHubIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.55v-1.93c-3.2.7-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.47.11-3.06 0 0 .97-.31 3.18 1.18.92-.26 1.91-.39 2.89-.39.98 0 1.97.13 2.89.39 2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.77.11 3.06.74.81 1.19 1.84 1.19 3.1 0 4.42-2.69 5.4-5.25 5.68.41.35.78 1.04.78 2.11v3.13c0 .31.21.66.79.55C20.21 21.38 23.5 17.07 23.5 12 23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

export function PlayCircleIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm-2 14V8l6 4-6 4Z" />
    </svg>
  );
}

export function StopCircleIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm4 13a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v6Z" />
    </svg>
  );
}

export function CheckCircleIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm-2 14.59L5.41 12l1.42-1.41L10 13.76l7.18-7.18L18.59 8 10 16.59Z" />
    </svg>
  );
}

export function MinimizeIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M5 11h14v2H5z" />
    </svg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z" />
    </svg>
  );
}

export function ExpandIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M4 20h6v-2H6v-4H4v6Zm0-10h2V6h4V4H4v6Zm14 10v-6h-2v4h-4v2h6Zm-2-16v4h2V4h-6v2h4Z" />
    </svg>
  );
}

export function CollapseIcon(props: IconProps) {
  return (
    <svg {...base(props)} fill="currentColor">
      <path d="M4 14h6v6H8v-4H4v-2Zm10 0h6v2h-4v4h-2v-6ZM10 4v6H4V8h4V4h2Zm10 6h-6V4h2v4h4v2Z" />
    </svg>
  );
}
