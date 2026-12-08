// The page's sign-in. The sign-in link (/auth/login?token=…&next=…), which the service answers
// with this page only when its token is right, hands the token to this page's own storage, and
// the page sends it with each request itself (api.ts). Browsers keep a page's storage apart by
// port, while a cookie for 127.0.0.1 would go to every port of 127.0.0.1 the browser opens.
// main.tsx imports this module first, so the address is settled before any module reads it.

const KEY = 'asterism.uiToken';

if (location.pathname === '/auth/login') {
  const query = new URLSearchParams(location.search);
  const token = query.get('token');
  if (token) {
    try {
      localStorage.setItem(KEY, token);
    } catch {
      // Storage turned off: the page then says it is not signed in.
    }
  }
  // The page asked for, without the token in the address. replaceState refuses another
  // origin, so "next" cannot lead away from this site.
  const next = query.get('next') ?? '/';
  try {
    history.replaceState(null, '', next.startsWith('/') ? next : '/');
  } catch {
    history.replaceState(null, '', '/');
  }
}

/** The UI token this page signed in with, if it did. */
export function uiToken(): string | undefined {
  try {
    return localStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
}
