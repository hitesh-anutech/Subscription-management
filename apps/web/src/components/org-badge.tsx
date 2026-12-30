import { cn } from '@/lib/cn';

// Fixed colour per organization, so the same company looks the same on every screen.
const ORG_COLORS: [match: string, classes: string][] = [
  ['excel',                  'bg-sky-100 text-sky-800 border-sky-300'],
  ['sriganga technologies',  'bg-orange-100 text-orange-800 border-orange-300'],
  ['sriganga cloud',         'bg-fuchsia-100 text-fuchsia-800 border-fuchsia-300'],
  ['delfos',                 'bg-teal-100 text-teal-800 border-teal-300'],
];

// Any organization added later gets one of these, picked from its name.
const FALLBACK_COLORS = [
  'bg-lime-100 text-lime-800 border-lime-300',
  'bg-indigo-100 text-indigo-800 border-indigo-300',
  'bg-stone-200 text-stone-800 border-stone-400',
];

function orgColor(name: string): string {
  const key = name.toLowerCase();
  const fixed = ORG_COLORS.find(([match]) => key.includes(match));
  if (fixed) return fixed[1];
  const hash = [...key].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
}

export function OrgBadge({ name, className }: { name: string; className?: string }) {
  return (
    <span
      className={cn(
        'inline-block max-w-full truncate align-middle text-[9px] leading-[13px] font-medium px-1.5 rounded border',
        orgColor(name),
        className,
      )}
    >
      {name}
    </span>
  );
}
