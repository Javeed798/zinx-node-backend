import { AppError } from './app-error.js';

export class NotFoundError extends AppError {
  constructor(resource: string, id?: string) {
    super('NOT_FOUND', `${resource} not found`, 404, {
      resource,
      ...(id === undefined ? {} : { id }),
    });
  }
}
