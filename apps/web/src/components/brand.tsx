// Brand: "two leaves and a bud", the tea plucking standard, as the mark.
// The terrace band is the signature graphic: contour-lined tea terraces in the signature gradient.

export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id="lm-g" x1="0" y1="1" x2="1" y2="0">
          <stop offset="0" stopColor="#04301f" />
          <stop offset="0.55" stopColor="#13955f" />
          <stop offset="1" stopColor="#7fdca4" />
        </linearGradient>
        <linearGradient id="lm-b" x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" stopColor="#f2a45a" />
          <stop offset="1" stopColor="#f3d27a" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill="url(#lm-g)" />
      {/* left leaf */}
      <path d="M15.4 24.5C9.6 24.2 6.9 19.6 7.4 13.9c4.9.6 8.6 3.9 8 10.6Z" fill="#fff" fillOpacity=".92" />
      {/* right leaf */}
      <path d="M16.6 24.5c5.8-.3 8.5-4.9 8-10.6-4.9.6-8.6 3.9-8 10.6Z" fill="#fff" fillOpacity=".72" />
      {/* bud */}
      <path d="M16 18.6c-2-1.7-2.4-5.3 0-9.6 2.4 4.3 2 7.9 0 9.6Z" fill="url(#lm-b)" />
      <path d="M16 25.5v-6" stroke="#fff" strokeOpacity=".9" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

/** Contour-lined terrace band: stacked curved strata of the signature gradient. */
export function TerraceBand({ className = "", id = "tb" }: { className?: string; id?: string }) {
  const contours = Array.from({ length: 16 }, (_, i) => i);
  return (
    <svg className={className} viewBox="0 0 1200 420" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}-g`} x1="0" y1="0" x2="1" y2="0.25">
          <stop offset="0" stopColor="#04301f" />
          <stop offset="0.18" stopColor="#08603f" />
          <stop offset="0.36" stopColor="#13955f" />
          <stop offset="0.5" stopColor="#4cc98a" />
          <stop offset="0.6" stopColor="#a8e6b9" />
          <stop offset="0.73" stopColor="#f3d27a" />
          <stop offset="0.87" stopColor="#f2a45a" />
          <stop offset="1" stopColor="#e9744e" />
        </linearGradient>
        <linearGradient id={`${id}-shade`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.18" />
        </linearGradient>
        <clipPath id={`${id}-clip`}>
          <path d="M0 372 C 300 344, 560 236, 800 160 S 1100 56, 1200 22 L1200 318 C 1000 352, 700 396, 400 410 S 100 420, 0 420 Z" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${id}-clip)`}>
        <rect width="1200" height="420" fill={`url(#${id}-g)`} />
        <rect width="1200" height="420" fill={`url(#${id}-shade)`} />
        {contours.map((i) => {
          const y = 60 + i * 24;
          return (
            <path
              key={i}
              d={`M-20 ${y + 210} C 240 ${y + 150 - i * 2}, 520 ${y + 70}, 780 ${y + 40} S 1100 ${y - 14}, 1220 ${y - 34}`}
              fill="none"
              stroke="#fff"
              strokeOpacity={0.1 + (i % 4 === 0 ? 0.14 : 0)}
              strokeWidth={i % 4 === 0 ? 1.4 : 0.8}
            />
          );
        })}
        {/* tea rows: short dashes riding the terraces */}
        {contours.slice(0, 12).map((i) => {
          const y = 72 + i * 24;
          return (
            <path
              key={`r${i}`}
              d={`M-20 ${y + 210} C 240 ${y + 150 - i * 2}, 520 ${y + 70}, 780 ${y + 40} S 1100 ${y - 14}, 1220 ${y - 34}`}
              fill="none"
              stroke="#04301f"
              strokeOpacity="0.16"
              strokeWidth="5"
              strokeDasharray="2 9"
              strokeLinecap="round"
            />
          );
        })}
      </g>
    </svg>
  );
}
