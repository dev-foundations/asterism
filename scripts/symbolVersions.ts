// What a Linux binary needs from the system, checked against the oldest system it must load
// on. package-linux.ts lists the symbol versions of pty.node with `objdump -T` (lines such as
// GLIBC_2.17 or GLIBCXX_3.4.22) and refuses a build that needs more than the floors.

/** The newest symbol versions pty.node may need: glibc 2.28 and GCC 8's libstdc++ (RHEL 8). */
export const PTY_FLOORS: Record<string, string> = { GLIBC: '2.28', GLIBCXX: '3.4.25', CXXABI: '1.3.11' };

/** -1, 0 or 1, comparing dotted versions numerically (2.28 < 2.3 is false). */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

/**
 * The newest version needed of each library. Throws when one is newer than its floor, when a
 * library has no floor, and when no glibc version is listed at all: every binary built against
 * glibc needs some, so an empty list means the listing failed, not that the binary is fine.
 */
export function newestSymbolVersions(versions: string[], floors: Record<string, string>): Record<string, string> {
  const newest: Record<string, string> = {};
  for (const v of versions) {
    const m = /^([A-Z]+)_([\d.]+)$/.exec(v);
    if (!m) continue;
    const lib = m[1]!;
    const ver = m[2]!;
    if (!floors[lib]) throw new Error(`needs an unexpected symbol version ${v}`);
    if (!newest[lib] || compareVersions(ver, newest[lib]) > 0) newest[lib] = ver;
  }
  if (!newest.GLIBC) throw new Error('lists no GLIBC_ symbol version: listing its symbols failed, so what it needs is unknown');
  for (const [lib, ver] of Object.entries(newest)) {
    if (compareVersions(ver, floors[lib]!) > 0) throw new Error(`needs ${lib}_${ver}, newer than the supported ${lib}_${floors[lib]}`);
  }
  return newest;
}
