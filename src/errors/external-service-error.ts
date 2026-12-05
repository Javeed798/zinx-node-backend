import { AppError } from './app-error.js';

export class ExternalServiceError extends AppError {
  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, 502, details);
  }
}
