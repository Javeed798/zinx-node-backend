import { AppError } from './app-error.js';

export class ValidationError extends AppError {
  constructor(details: Record<string, unknown> = {}) {
    super('VALIDATION_FAILED', 'Request body is invalid', 422, details);
  }
}
