import { SignJWT } from 'jose';

const secret = new TextEncoder().encode(process.env.JWT_ACCESS_SECRET!);
const token = await new SignJWT({
  organizationId: '0e1991ee-96c4-41af-ab6c-e31abe5dc583', workspaceId: '1eea6c87-55cb-43d0-840d-985d4e7695c1', roleIds: [],
  isSuper: false, isOrgAdmin: true, canInvite: true, sessionId: 'f9af28bc-7305-4403-8fa9-5eb0ae4141d9',
}).setProtectedHeader({ alg: 'HS256', typ: 'JWT' }).setSubject('298adc67-6b99-4890-a419-664cd6669fe7').setIssuedAt().setExpirationTime('10m').sign(secret);

const base = 'http://localhost:5002/api/v1/workspaces/1eea6c87-55cb-43d0-840d-985d4e7695c1';
const [method, path, body] = process.argv.slice(2);
const res = await fetch(base + path, {
  method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ?? undefined,
});
const text = await res.text();
let out: unknown = text;
try { out = JSON.parse(text); } catch { /* not json */ }
console.log(`== ${method} ${path} → ${res.status}`);
console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 1).slice(0, Number(process.env.MAX ?? 4000)));
