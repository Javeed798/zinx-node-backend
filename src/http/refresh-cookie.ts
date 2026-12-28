import type { Request, Response } from 'express';

import type { AppConfig } from '../config/app-config.js';

export const REFRESH_COOKIE = 'zinx.refresh';

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const [rawKey, ...rest] = part.trim().split('=');
    if (rawKey === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

export function readRefreshToken(req: Request, bodyToken?: string): string | null {
  const fromBody = bodyToken?.trim();
  if (fromBody) return fromBody;
  return readCookie(req.headers.cookie, REFRESH_COOKIE);
}

export function setRefreshCookie(res: Response, token: string, config: AppConfig): void {
  const parts = [
    `${REFRESH_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/api/v1/auth',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${config.authRefreshTtlSeconds}`,
  ];
  if (config.isProduction || config.frontendUrl.startsWith('https://')) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

export function clearRefreshCookie(res: Response, config: AppConfig): void {
  const parts = [
    `${REFRESH_COOKIE}=`,
    'Path=/api/v1/auth',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (config.isProduction || config.frontendUrl.startsWith('https://')) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}
