import nodemailer from 'nodemailer';

export type SmtpCred = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  fromEmail: string;
  fromName: string;
};

export function smtpCredFromSecret(secret: Record<string, unknown> | null): SmtpCred | null {
  if (!secret || secret.type !== 'smtp') return null;
  const host = typeof secret.host === 'string' ? secret.host : '';
  const user = typeof secret.user === 'string' ? secret.user : '';
  const password = typeof secret.password === 'string' ? secret.password : '';
  const fromEmail = typeof secret.fromEmail === 'string' ? secret.fromEmail : user;
  if (!host || !fromEmail) return null;
  return {
    host,
    port: typeof secret.port === 'number' ? secret.port : Number(secret.port ?? 587),
    secure: secret.secure === true,
    user,
    password,
    fromEmail,
    fromName: typeof secret.fromName === 'string' ? secret.fromName : 'Holqen Automations',
  };
}

export async function sendSmtpMail(
  cred: SmtpCred,
  input: { to: string; subject: string; text: string; html?: string },
): Promise<{ messageId: string }> {
  const transport = nodemailer.createTransport({
    host: cred.host,
    port: cred.port,
    secure: cred.secure,
    auth: cred.user ? { user: cred.user, pass: cred.password } : undefined,
  });
  const info = await transport.sendMail({
    from: cred.fromName ? `"${cred.fromName}" <${cred.fromEmail}>` : cred.fromEmail,
    to: input.to,
    subject: input.subject,
    text: input.text,
    html: input.html,
  });
  return { messageId: String(info.messageId ?? '') };
}

export async function testSmtpConnection(cred: SmtpCred): Promise<void> {
  const transport = nodemailer.createTransport({
    host: cred.host,
    port: cred.port,
    secure: cred.secure,
    auth: cred.user ? { user: cred.user, pass: cred.password } : undefined,
  });
  await transport.verify();
}
