import { AppError } from './app-error.js';

export class DomainError extends AppError {
  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message, 422, details);
  }
}
