'use client';

import { useEffect, useState } from 'react';
import { signinSiteKey } from './SignInBotCheck';

/**
 * #1175 S5: route mode (Waaiio's sign-in route, the bot check and the pause)
 * is used only when this build has the sign-in site key AND the server says
 * the route is ready. Otherwise the page keeps today's behaviour. If the
 * server cannot be asked but the site key is built in, route mode is used
 * (no silent fallback once the setting exists).
 *
 * routeMode is null while the server is being asked.
 */
export function useSigninRouteMode(): { routeMode: boolean | null; forwardCaptcha: boolean } {
  const [state, setState] = useState<{ routeMode: boolean | null; forwardCaptcha: boolean }>({ routeMode: null, forwardCaptcha: false });
  useEffect(() => {
    const siteKey = signinSiteKey();
    if (!siteKey) { setState({ routeMode: false, forwardCaptcha: false }); return; }
    let cancelled = false;
    fetch('/api/auth/sign-in', { method: 'GET', cache: 'no-store' })
      .then(r => r.json())
      .then((d: { ready?: boolean; forwardCaptcha?: boolean }) => {
        if (!cancelled) setState({ routeMode: d.ready === true, forwardCaptcha: d.forwardCaptcha === true });
      })
      .catch(() => { if (!cancelled) setState({ routeMode: true, forwardCaptcha: false }); });
    return () => { cancelled = true; };
  }, []);
  return state;
}
