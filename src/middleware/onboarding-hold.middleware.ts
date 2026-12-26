import type { NextFunction, Request, Response } from 'express';

import { AuthorizationError } from '../errors/authorization-error.js';
import type { EmployeeLinkService } from '../services/people/employee-link.service.js';

const WORKSPACE_PATH = /^\/api\/v1\/workspaces\/([0-9a-f-]{36})(\/.*)?$/i;

/** What a person still in onboarding may reach: their own onboarding, profile, documents and notices. */
const OPEN_DURING_ONBOARDING = [
  /^\/people\/onboarding\/(mine|processes\/[^/]+|tasks\/)/,
  /^\/people\/employees\/me$/,
  /^\/people\/documents(\/|$)/,
  /^\/people\/notifications(\/|$)/,
];

/**
 * A newly invited person can sign in, but until their onboarding is completed
 * (HR marks the process complete, which activates the employee) every other
 * workspace API answers 403 ONBOARDING_REQUIRED. The frontend sends them to
 * their onboarding page.
 */
export class OnboardingHoldMiddleware {
  constructor(private readonly links: EmployeeLinkService) {}

  handler = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const actor = req.context?.actor ?? null;
      if (actor === null || actor.isSuper || actor.isOrgAdmin) {
        next();
        return;
      }

      const match = WORKSPACE_PATH.exec(req.originalUrl.split('?')[0] ?? '');
      if (match === null) {
        next();
        return;
      }

      const workspaceId = match[1] ?? '';
      const rest = match[2] ?? '';
      if (rest === '' || rest === '/') {
        next();
        return;
      }
      if (OPEN_DURING_ONBOARDING.some((pattern) => pattern.test(rest))) {
        next();
        return;
      }
      // Workspace settings are read by the shell itself; writes stay blocked.
      if (req.method === 'GET' && /^\/(settings|members)(\/|$)/.test(rest)) {
        next();
        return;
      }

      if (await this.links.onboardingHold(actor.userId, workspaceId)) {
        next(
          new AuthorizationError(
            'ONBOARDING_REQUIRED',
            'Finish your onboarding before using the rest of the workspace',
          ),
        );
        return;
      }

      next();
    } catch (error) {
      next(error);
    }
  };
}
