import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';

export function generateOtpDigits(length: number): string {
  let code = '';

  for (let i = 0; i < length; i += 1) {
    code += String(randomInt(0, 10));
  }

  return code;
}

export function hashOtp(code: string, pepper: string): string {
  return createHmac('sha256', pepper).update(code).digest('hex');
}

export function otpEquals(leftHash: string, rightHash: string): boolean {
  const a = Buffer.from(leftHash);
  const b = Buffer.from(rightHash);

  if (a.length !== b.length) {
    return false;
  }

  return timingSafeEqual(a, b);
}
