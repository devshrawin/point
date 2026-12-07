type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | EventListener | undefined>;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') node.className = String(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'text') node.textContent = String(v);
    else node.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c) node.append(c);
  return node;
}

/** Below this many metres distances are shown in m, from here on in km (so nothing reads "1000 m"). One boundary for every formatter. */
export const KM_FROM_M = 995;

export function formatDistance(m: number): string {
  if (!Number.isFinite(m)) return '?';
  m = Math.max(0, m);
  if (m < KM_FROM_M) return `${Math.round(m)} m`;
  return m < 9995 ? `${(m / 1000).toFixed(2)} km` : `${(m / 1000).toFixed(1)} km`;
}

const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
export const compassPoint = (deg: number): string => POINTS[Math.round(deg / 45) % 8];

export const signed = (v: number, digits = 1): string => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`;
