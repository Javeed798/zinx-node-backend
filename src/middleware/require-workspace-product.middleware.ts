import type { NextFunction, Request, Response } from 'express';

import type { ProductKey } from '../catalog/product-modules.js';
import { AuthorizationError } from '../errors/authorization-error.js';
import { parseUuidParam } from '../http/request-params.js';
import type { WorkspaceProductService } from '../services/workspace-product.service.js';

export class RequireWorkspaceProductFactory {
  constructor(private readonly products: WorkspaceProductService) {}

  require(productKey: ProductKey) {
    const handler = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
      const param = req.params.workspaceId ?? req.params.id;
      const workspaceId = parseUuidParam(param, 'workspaceId');
      const enabled = await this.products.isEnabled(workspaceId, productKey);
      if (!enabled) {
        next(new AuthorizationError('PRODUCT_DISABLED', 'This product module is not enabled for the workspace.'));
        return;
      }
      next();
    };
    return { handler };
  }
}
