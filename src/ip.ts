// Plain checks so the module also runs in the browser (no `net`).

export function isIPv4(s: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  // Leading zeros are rejected: engines disagree on whether 010 is octal.
  return m.slice(1).every((p) => (p.length === 1 || p[0] !== '0') && Number(p) <= 255);
}

export function isIPv6(s: string): boolean {
  if (!/^[0-9A-Fa-f:.]+$/.test(s)) return false;
  const halves = s.split('::');
  if (halves.length > 2) return false;
  const compressed = halves.length === 2;
  const groups = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const head = groups(halves[0]);
  const tail = compressed ? groups(halves[1]) : [];

  // An embedded IPv4 may only be the very last part of the address.
  const count = (list: string[], v4AllowedAtEnd: boolean): number => {
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      const g = list[i];
      if (g.includes('.')) {
        if (!(v4AllowedAtEnd && i === list.length - 1) || !isIPv4(g)) return -1;
        n += 2;
      } else if (/^[0-9A-Fa-f]{1,4}$/.test(g)) {
        n += 1;
      } else {
        return -1;
      }
    }
    return n;
  };

  const h = count(head, !compressed);
  const t = count(tail, true);
  if (h < 0 || t < 0) return false;
  return compressed ? h + t <= 7 : h === 8;
}

/** Returns 4, 6, or 0 like Node's net.isIP. Accepts any value so callers need not check the type. */
export function isIP(s: unknown): 0 | 4 | 6 {
  if (typeof s !== 'string') return 0;
  if (isIPv4(s)) return 4;
  if (isIPv6(s)) return 6;
  return 0;
}

/** True for `addr/prefix` with a prefix inside the address family's range. */
export function isCidr(s: unknown): boolean {
  if (typeof s !== 'string') return false;
  const slash = s.indexOf('/');
  if (slash === -1 || slash !== s.lastIndexOf('/')) return false;
  const version = isIP(s.slice(0, slash));
  const prefix = s.slice(slash + 1);
  if (!version || !/^(0|[1-9]\d{0,2})$/.test(prefix)) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}
