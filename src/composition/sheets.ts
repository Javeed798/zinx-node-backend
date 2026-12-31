import type { UnitOfWork } from '../platform/sql/unit-of-work.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { SheetController } from '../controllers/sheet.controller.js';
import { SheetRoutes } from '../routes/sheet.routes.js';
import { SheetService } from '../services/sheet.service.js';

export function createSheetsModule(deps: {
  sql: UnitOfWork;
  requireAuth: RequireAuthMiddleware;
  permit: RequirePermissionFactory;
}) {
  const routes = new SheetRoutes(new SheetController(new SheetService(deps.sql)), deps.requireAuth, deps.permit);
  return {
    mounts: [{ path: '/api/v1/workspaces/:workspaceId/sheets', router: routes.router }],
  };
}
