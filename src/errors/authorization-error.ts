import { AppError } from './app-error.js';

export class AuthorizationError extends AppError {
  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, 403, details);
  }
}
