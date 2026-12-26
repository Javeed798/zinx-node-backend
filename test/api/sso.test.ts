import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignedXml } from 'xml-crypto';

import { createHarness, type Harness } from './harness.js';

let h: Harness;
let defaultWorkspace: string;
let urls: { samlEntityId: string; samlAcsUrl: string; oidcRedirectUri: string };

const IDP_ENTITY = 'https://idp.e2e.test/saml';
const DOMAIN = 'sso.e2e.test';
let idpKey: string;
let idpCert: string;

beforeAll(async () => {
  h = await createHarness();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zinx-sso-'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=idp.e2e.test',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
  ], { stdio: 'ignore' });
  idpKey = fs.readFileSync(path.join(dir, 'key.pem'), 'utf8');
  idpCert = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');

  const ws = await h.db.query<{ id: string }>(
    `SELECT id FROM core_workspaces WHERE organization_id = $1 AND deleted_at IS NULL ORDER BY is_default DESC, created_at ASC LIMIT 1`,
    [h.organizationId],
  );
  defaultWorkspace = ws.rows[0]!.id;
  urls = (await h.as(h.admin).get('/api/v1/auth/sso/config')).body;
});

afterAll(async () => {
  if (h && defaultWorkspace) {
    await h.as(h.admin).patch(`/api/v1/workspaces/${defaultWorkspace}/settings/security`, {
      saml: { enabled: false, enforceDomains: [] },
      oidc: { enabled: false, enforceDomains: [] },
    });
  }
  await h?.close();
});

async function security(patch: Record<string, unknown>) {
  const res = await h.as(h.admin).patch(`/api/v1/workspaces/${defaultWorkspace}/settings/security`, patch);
  expect(res.status).toBe(200);
}

async function raw(method: string, url: string, body?: string, headers: Record<string, string> = {}) {
  return fetch(`${h.baseUrl}${url}`, { method, body, headers, redirect: 'manual' });
}

function samlResponse(input: { inResponseTo: string; nameId: string; email: string; audience?: string; tamper?: (xml: string) => string }) {
  const now = new Date();
  const later = new Date(now.getTime() + 5 * 60_000).toISOString();
  const instant = now.toISOString();
  const assertionId = `_a${randomUUID().replace(/-/g, '')}`;
  const assertion =
    `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" Version="2.0" IssueInstant="${instant}">` +
    `<saml:Issuer>${IDP_ENTITY}</saml:Issuer>` +
    `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${input.nameId}</saml:NameID>` +
    `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
    `<saml:SubjectConfirmationData InResponseTo="${input.inResponseTo}" NotOnOrAfter="${later}" Recipient="${urls.samlAcsUrl}"/>` +
    `</saml:SubjectConfirmation></saml:Subject>` +
    `<saml:Conditions NotBefore="${instant}" NotOnOrAfter="${later}"><saml:AudienceRestriction><saml:Audience>${input.audience ?? urls.samlEntityId}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
    `<saml:AuthnStatement AuthnInstant="${instant}" SessionIndex="${assertionId}"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>` +
    `<saml:AttributeStatement>` +
    `<saml:Attribute Name="email"><saml:AttributeValue>${input.email}</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="firstName"><saml:AttributeValue>Sam</saml:AttributeValue></saml:Attribute>` +
    `<saml:Attribute Name="lastName"><saml:AttributeValue>Ell</saml:AttributeValue></saml:Attribute>` +
    `</saml:AttributeStatement></saml:Assertion>`;

  const sig = new SignedXml({ privateKey: idpKey, publicCert: idpCert });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
    transforms: ['http://www.w3.org/2000/09/xmldsig#enveloped-signature', 'http://www.w3.org/2001/10/xml-exc-c14n#'],
  });
  sig.canonicalizationAlgorithm = 'http://www.w3.org/2001/10/xml-exc-c14n#';
  sig.signatureAlgorithm = 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256';
  sig.computeSignature(assertion, {
    location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: 'after' },
  });
  let signed = sig.getSignedXml();
  if (input.tamper) signed = input.tamper(signed);

  const response =
    `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ` +
    `ID="_r${randomUUID().replace(/-/g, '')}" Version="2.0" IssueInstant="${instant}" Destination="${urls.samlAcsUrl}" InResponseTo="${input.inResponseTo}">` +
    `<saml:Issuer>${IDP_ENTITY}</saml:Issuer>` +
    `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
    signed +
    `</samlp:Response>`;
  return Buffer.from(response).toString('base64');
}

async function startSaml(next = '/home') {
  const res = await raw('GET', `/api/v1/auth/sso/start?provider=saml&next=${encodeURIComponent(next)}`);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  expect(location.origin + location.pathname).toBe('https://idp.e2e.test/sso');
  const request = inflateRawSync(Buffer.from(location.searchParams.get('SAMLRequest')!, 'base64')).toString('utf8');
  return { requestId: /ID="([^"]+)"/.exec(request)![1]!, relayState: location.searchParams.get('RelayState')! };
}

async function postAcs(SAMLResponse: string, RelayState: string) {
  const res = await raw('POST', '/api/v1/auth/sso/saml/acs', new URLSearchParams({ SAMLResponse, RelayState }).toString(), {
    'content-type': 'application/x-www-form-urlencoded',
  });
  expect(res.status).toBe(303);
  return new URL(res.headers.get('location')!);
}

async function exchange(location: URL) {
  expect(location.pathname).toBe('/sso/callback');
  return h.anon.post('/api/v1/auth/sso/exchange', { code: location.searchParams.get('code') });
}

describe('SAML sign-in', () => {
  beforeAll(async () => {
    await security({
      saml: { enabled: true, entityId: IDP_ENTITY, ssoUrl: 'https://idp.e2e.test/sso', certificate: idpCert, enforceDomains: [DOMAIN], jitProvisioning: true },
    });
  });

  it('is discovered by email domain', async () => {
    const res = await h.anon.get(`/api/v1/auth/sso/discover?email=${encodeURIComponent(`x@${DOMAIN}`)}`);
    expect(res.body).toEqual({ provider: 'saml', required: true });
    const other = await h.anon.get(`/api/v1/auth/sso/discover?email=${encodeURIComponent('x@elsewhere.e2e.test')}`);
    expect(other.body.required).toBe(false);
  });

  it('publishes service provider metadata', async () => {
    const res = await raw('GET', '/api/v1/auth/sso/saml/metadata');
    expect(res.status).toBe(200);
    const xml = await res.text();
    expect(xml).toContain(urls.samlAcsUrl);
    expect(xml).toContain(`entityID="${urls.samlEntityId}"`);
  });

  it('creates an account just in time and signs it in', async () => {
    const email = `jit-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const { requestId, relayState } = await startSaml('/org/x/projects');
    const location = await postAcs(samlResponse({ inResponseTo: requestId, nameId: `idp-${email}`, email }), relayState);
    expect(location.searchParams.get('next')).toBe('/org/x/projects');
    const session = await exchange(location);
    expect(session.status).toBe(200);
    expect(session.body.user).toMatchObject({ email, firstName: 'Sam', lastName: 'Ell' });
    expect((await h.as(session.body.accessToken).get('/api/v1/auth/me')).status).toBe(200);

    const again = await exchange(location);
    expect(again.status).toBe(401);
  });

  it('signs an existing colleague into their own account', async () => {
    const colleague = await h.seedUser({ label: 'sso-existing', roles: ['member'], login: false });
    const { requestId, relayState } = await startSaml();
    const location = await postAcs(samlResponse({ inResponseTo: requestId, nameId: `nid-${colleague.id}`, email: colleague.email }), relayState);
    const session = await exchange(location);
    expect(session.status).toBe(200);
    expect(session.body.user.id).toBe(colleague.id);
  });

  it('rejects an assertion changed after signing', async () => {
    const { requestId, relayState } = await startSaml();
    const location = await postAcs(
      samlResponse({
        inResponseTo: requestId,
        nameId: 'tamper',
        email: `victim@${DOMAIN}`,
        tamper: (xml) => xml.replace(`victim@${DOMAIN}`, h.admin.email),
      }),
      relayState,
    );
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('sso_error')).toBeTruthy();
  });

  it('rejects a response signed by another key', async () => {
    const realKey = idpKey;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zinx-sso-evil-'));
    execFileSync('openssl', ['genrsa', '-out', path.join(dir, 'k.pem'), '2048'], { stdio: 'ignore' });
    idpKey = fs.readFileSync(path.join(dir, 'k.pem'), 'utf8');
    try {
      const { requestId, relayState } = await startSaml();
      const location = await postAcs(samlResponse({ inResponseTo: requestId, nameId: 'evil', email: h.admin.email }), relayState);
      expect(location.pathname).toBe('/login');
    } finally {
      idpKey = realKey;
    }
  });

  it('refuses a replayed response and one it never asked for', async () => {
    const email = `replay-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const first = await startSaml();
    const response = samlResponse({ inResponseTo: first.requestId, nameId: `r-${email}`, email });
    expect((await postAcs(response, first.relayState)).pathname).toBe('/sso/callback');

    const second = await startSaml();
    expect((await postAcs(response, second.relayState)).pathname).toBe('/login');

    const unsolicited = samlResponse({ inResponseTo: '_never-requested', nameId: `u-${email}`, email });
    expect((await postAcs(unsolicited, (await startSaml()).relayState)).pathname).toBe('/login');
  });

  it('rejects an assertion meant for another service', async () => {
    const { requestId, relayState } = await startSaml();
    const location = await postAcs(
      samlResponse({ inResponseTo: requestId, nameId: 'aud', email: `aud@${DOMAIN}`, audience: 'https://other-sp.e2e.test' }),
      relayState,
    );
    expect(location.pathname).toBe('/login');
  });

  it('does not create accounts outside the enforced domains', async () => {
    const { requestId, relayState } = await startSaml();
    const location = await postAcs(samlResponse({ inResponseTo: requestId, nameId: 'outside', email: 'stranger@elsewhere.e2e.test' }), relayState);
    expect(location.pathname).toBe('/login');
    const rows = await h.db.query(`SELECT 1 FROM core_users WHERE email = 'stranger@elsewhere.e2e.test'`);
    expect(rows.rowCount).toBe(0);
  });
});

describe('OpenID Connect sign-in', () => {
  let idp: Server;
  let issuer: string;
  let privateKey: CryptoKey;
  const codes = new Map<string, { nonce: string; challenge: string; email: string }>();
  let lastSecret: string | null = null;
  let nextEmail = '';

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey as CryptoKey;
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'e2e', alg: 'RS256', use: 'sig' };
    idp = createServer((req, res) => {
      const url = new URL(req.url!, issuer);
      if (url.pathname === '/.well-known/openid-configuration') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }));
        return;
      }
      if (url.pathname === '/jwks') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', async () => {
          const form = new URLSearchParams(body);
          lastSecret = form.get('client_secret');
          const grant = codes.get(form.get('code') ?? '');
          const verifier = form.get('code_verifier') ?? '';
          if (!grant || createHash('sha256').update(verifier).digest('base64url') !== grant.challenge) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          codes.delete(form.get('code')!);
          const idToken = await new SignJWT({ email: grant.email, email_verified: true, given_name: 'Olive', family_name: 'Dee', nonce: grant.nonce })
            .setProtectedHeader({ alg: 'RS256', kid: 'e2e' })
            .setIssuer(issuer)
            .setAudience('e2e-client')
            .setSubject(`sub-${grant.email}`)
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(privateKey);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ id_token: idToken, access_token: 'x', token_type: 'Bearer' }));
        });
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => idp.listen(0, '127.0.0.1', () => resolve()));
    issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
    await security({
      saml: { enabled: false },
      oidc: { enabled: true, issuer, clientId: 'e2e-client', enforceDomains: [DOMAIN], jitProvisioning: true },
    });
  });

  afterAll(async () => {
    await security({ oidc: { enabled: false } });
    await new Promise<void>((resolve) => idp.close(() => resolve()));
  });

  async function authorize() {
    const res = await raw('GET', '/api/v1/auth/sso/start?provider=oidc&next=/dashboard');
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location')!);
    expect(location.origin).toBe(issuer);
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    const code = randomUUID();
    codes.set(code, { nonce: location.searchParams.get('nonce')!, challenge: location.searchParams.get('code_challenge')!, email: nextEmail });
    return { code, state: location.searchParams.get('state')! };
  }

  it('signs in with the code flow and PKCE, sending the stored client secret', async () => {
    const secret = await h.as(h.admin).put('/api/v1/auth/sso/oidc-secret', { clientSecret: 's3cret-value' });
    expect(secret.body).toEqual({ oidcClientSecretSet: true });
    expect((await h.as(h.admin).get('/api/v1/auth/sso/config')).body.oidcClientSecretSet).toBe(true);
    expect((await h.as(h.member).put('/api/v1/auth/sso/oidc-secret', { clientSecret: 'x' })).status).toBe(403);

    nextEmail = `oidc-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const { code, state } = await authorize();
    const cb = await raw('GET', `/api/v1/auth/sso/oidc/callback?code=${code}&state=${state}`);
    expect(cb.status).toBe(302);
    const location = new URL(cb.headers.get('location')!);
    expect(location.pathname).toBe('/sso/callback');
    expect(location.searchParams.get('next')).toBe('/dashboard');
    expect(lastSecret).toBe('s3cret-value');
    const session = await exchange(location);
    expect(session.status).toBe(200);
    expect(session.body.user).toMatchObject({ email: nextEmail, firstName: 'Olive', lastName: 'Dee' });
  });

  it('refuses a callback whose state it never issued', async () => {
    nextEmail = `forged-${randomUUID().slice(0, 8)}@${DOMAIN}`;
    const { code } = await authorize();
    const cb = await raw('GET', `/api/v1/auth/sso/oidc/callback?code=${code}&state=${'f'.repeat(43)}`);
    expect(new URL(cb.headers.get('location')!).pathname).toBe('/login');
  });

  it('passes the identity provider error back to the login page', async () => {
    const { state } = await authorize();
    const cb = await raw('GET', `/api/v1/auth/sso/oidc/callback?error=access_denied&error_description=User%20cancelled&state=${state}`);
    const location = new URL(cb.headers.get('location')!);
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('sso_error')).toBe('User cancelled');
  });
});
