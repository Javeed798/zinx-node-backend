import type { Response } from 'express';

export abstract class BaseController {
  protected ok<T>(res: Response, body: T): void {
    res.status(200).json(body);
  }

  protected created<T>(res: Response, body: T): void {
    res.status(201).json(body);
  }

  protected accepted<T>(res: Response, body: T): void {
    res.status(202).json(body);
  }

  protected noContent(res: Response): void {
    res.status(204).send();
  }

  protected send<T>(res: Response, status: number, body: T): void {
    res.status(status).json(body);
  }
}
