import React, { useEffect, useState } from 'react';

const PASTEL_PALETTES = [
  'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/60 dark:text-indigo-200',
  'bg-sky-100 text-sky-700 dark:bg-sky-900/60 dark:text-sky-200',
  'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/60 dark:text-emerald-200',
  'bg-violet-100 text-violet-700 dark:bg-violet-900/60 dark:text-violet-200',
  'bg-amber-100 text-amber-800 dark:bg-amber-900/60 dark:text-amber-200',
  'bg-rose-100 text-rose-700 dark:bg-rose-900/60 dark:text-rose-200',
  'bg-teal-100 text-teal-700 dark:bg-teal-900/60 dark:text-teal-200',
  'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-200',
];

function stableHash(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return h;
}

const SIZE_CLASSES: Record<'xs' | 'sm' | 'md' | 'lg' | 'xl', string> = {
  xs: 'h-6 w-6 text-[10px]',
  sm: 'h-7 w-7 text-xs',
  md: 'h-9 w-9 text-xs',
  lg: 'h-12 w-12 text-base',
  xl: 'h-20 w-20 text-2xl',
};

export interface UserAvatarProps {
  userId?: string;
  displayName: string;
  avatarUrl?: string | null;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  className?: string;
}

/**
 * Circular user avatar displaying uploaded photo or deterministic initial + calm low-saturation tint.
 */
export const UserAvatar: React.FC<UserAvatarProps> = ({
  userId,
  displayName,
  avatarUrl,
  size = 'md',
  className = '',
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [avatarUrl]);

  const trimmed = String(displayName || '?').trim();
  const initial = Array.from(trimmed)[0]?.toUpperCase() || '?';
  const palette = PASTEL_PALETTES[stableHash(userId || trimmed) % PASTEL_PALETTES.length];
  const sizeCls = SIZE_CLASSES[size];

  if (avatarUrl && !imgFailed) {
    return (
      <img
        src={avatarUrl}
        alt={trimmed}
        onError={() => setImgFailed(true)}
        className={`rounded-full object-cover shrink-0 ring-1 ring-black/5 dark:ring-white/10 bg-slate-100 ${sizeCls} ${className}`}
      />
    );
  }

  return (
    <span
      aria-label={trimmed}
      className={`inline-flex items-center justify-center rounded-full font-bold select-none shrink-0 ring-1 ring-black/5 dark:ring-white/10 ${palette} ${sizeCls} ${className}`}
    >
      {initial}
    </span>
  );
};
