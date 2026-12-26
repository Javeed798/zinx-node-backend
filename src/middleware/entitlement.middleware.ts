import type { NextFunction, Request, Response } from 'express';

import type { EntitlementService } from '../billing/entitlement.service.js';
import { featureForApiPath, lockedFeature } from '../billing/plan-features.js';
import { billingEscape, entitlementTarget } from '../billing/product-routes.js';
import { AuthorizationError } from '../errors/authorization-error.js';

export class EntitlementMiddleware {
  constructor(private readonly entitlements: EntitlementService) {}

  handler = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
      const actor = req.context.actor;
      if (!actor) {
        next();
        return;
      }
      if (actor.isSuper) {
        next();
        return;
      }
      const path = req.originalUrl.split('?')[0] ?? req.path;
      if (billingEscape(path, req.method)) {
        next();
        return;
      }
      const target = entitlementTarget(path, actor.workspaceId);
      if (!target) {
        next();
        return;
      }
      const workspaceId = target.workspaceId;
      if (workspaceId) {
        const snap = await this.entitlements.requireWorkspaceAccess(workspaceId);
        if (target.productKey && !snap.products.includes(target.productKey)) {
          throw new AuthorizationError('PRODUCT_DISABLED', 'This module is not included in the current plan', {
            productKey: target.productKey,
            planId: snap.planId,
          });
        }
        const feature = lockedFeature(snap.planId, featureForApiPath(path));
        if (feature) {
          throw new AuthorizationError('FEATURE_DISABLED', `${feature.label} is not included in the current plan`, {
            feature: feature.label,
            minPlan: feature.minPlan,
            planId: snap.planId,
          });
        }
        next();
        return;
      }
      if (actor.organizationId) {
        await this.entitlements.requireAccess(actor.organizationId);
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
