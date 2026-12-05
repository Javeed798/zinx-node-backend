import { AppError } from './app-error.js';

export class AuthenticationError extends AppError {
  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, 401, details);
  }
}
