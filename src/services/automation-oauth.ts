/** Apply stored HTTP credentials, including OAuth2 access tokens. */
export async function applyHttpCredential(
  headers: Record<string, string>,
  cred: Record<string, unknown> | null | undefined,
): Promise<void> {
  if (!cred) return;
  if (cred.type === 'apiKey' && typeof cred.headerName === 'string' && typeof cred.apiKey === 'string') {
    headers[cred.headerName] = cred.apiKey;
    return;
  }
  if (cred.type === 'basic' && typeof cred.username === 'string' && typeof cred.password === 'string') {
    headers.Authorization = `Basic ${Buffer.from(`${cred.username}:${cred.password}`).toString('base64')}`;
    return;
  }
  if (cred.type === 'oauth2') {
    const token = await oauthAccessToken(cred);
    if (token) headers.Authorization = `Bearer ${token}`;
  }
}

export async function oauthAccessToken(cred: Record<string, unknown>): Promise<string | null> {
  const existing = typeof cred.accessToken === 'string' ? cred.accessToken : '';
  const expiresAt = typeof cred.expiresAt === 'string' ? Date.parse(cred.expiresAt) : NaN;
  const fresh = existing && (!Number.isFinite(expiresAt) || expiresAt - Date.now() > 30_000);
  if (fresh) return existing;

  const tokenUrl = typeof cred.tokenUrl === 'string' ? cred.tokenUrl : '';
  const clientId = typeof cred.clientId === 'string' ? cred.clientId : '';
  const clientSecret = typeof cred.clientSecret === 'string' ? cred.clientSecret : '';
  const refreshToken = typeof cred.refreshToken === 'string' ? cred.refreshToken : '';
  if (!tokenUrl.startsWith('http://') && !tokenUrl.startsWith('https://')) return existing || null;

  const body = new URLSearchParams();
  if (refreshToken) {
    body.set('grant_type', 'refresh_token');
    body.set('refresh_token', refreshToken);
  } else if (clientId && clientSecret) {
    body.set('grant_type', 'client_credentials');
  } else {
    return existing || null;
  }
  if (clientId) body.set('client_id', clientId);
  if (clientSecret) body.set('client_secret', clientSecret);
  if (typeof cred.scopes === 'string' && cred.scopes.trim()) body.set('scope', cred.scopes.trim());

  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string };
  return typeof json.access_token === 'string' ? json.access_token : existing || null;
}
