import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';

import type { WorkspaceController } from '../controllers/workspace.controller.js';
import type { WorkspaceSettingsController } from '../controllers/workspace-settings.controller.js';
import type { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';
import {
  SETTINGS_SECTION_NAV_SLUG,
  navSlugForSettingsPage,
} from '../rbac/settings-nav-slugs.js';
import type { SettingsSection } from '../services/workspace-settings.types.js';

export class WorkspaceRoutes {
  readonly router: Router;

  constructor(
    controller: WorkspaceController,
    settingsController: WorkspaceSettingsController,
    requireAuth: RequireAuthMiddleware,
    permit: RequirePermissionFactory,
  ) {
    this.router = Router();
    this.router.use(requireAuth.handler);

    const read = permit.require('workspaces', AccessLevel.READ).handler;
    const write = permit.require('workspaces', AccessLevel.WRITE).handler;
    const update = permit.require('workspaces', AccessLevel.UPDATE).handler;
    const remove = permit.require('workspaces', AccessLevel.DELETE).handler;

    const settingsRead = (slug: string) => permit.require(slug, AccessLevel.READ).handler;
    const settingsUpdate = (slug: string) => permit.require(slug, AccessLevel.UPDATE).handler;

    this.router.get('/', read, controller.list);
    this.router.post('/', write, controller.create);

    this.router.get(
      '/:id/settings/profile',
      settingsRead('settings.general'),
      settingsController.getProfile,
    );
    this.router.get(
      '/:id/settings/usage',
      settingsRead('settings.plan'),
      settingsController.getUsage,
    );
    this.router.get(
      '/:id/settings/activity',
      settingsRead('settings.activity'),
      settingsController.listActivity,
    );
    this.router.get(
      '/:id/settings/logs',
      permit.requireAny(['settings.audit', 'settings.activity', 'settings.server-logs'], AccessLevel.READ).handler,
      settingsController.listLogs,
    );
    this.router.post(
      '/:id/settings/actions/test-slack',
      settingsUpdate('settings.integrations'),
      settingsController.testSlack,
    );
    this.router.get(
      '/:id/settings/exports',
      settingsRead('settings.export'),
      settingsController.listExports,
    );
    this.router.post(
      '/:id/settings/exports',
      settingsUpdate('settings.export'),
      settingsController.createExport,
    );
    this.router.get(
      '/:id/settings/exports/:jobId/download',
      settingsRead('settings.export'),
      settingsController.downloadExport,
    );
    this.router.get(
      '/:id/settings/api-keys',
      settingsRead('settings.authentication'),
      settingsController.listApiKeys,
    );
    this.router.post(
      '/:id/settings/api-keys',
      settingsUpdate('settings.authentication'),
      settingsController.createApiKey,
    );
    this.router.delete(
      '/:id/settings/api-keys/:keyId',
      settingsUpdate('settings.authentication'),
      settingsController.revokeApiKey,
    );
    this.router.get(
      '/:id/settings/custom-fields',
      settingsRead('settings.fields'),
      settingsController.listCustomFields,
    );
    this.router.post(
      '/:id/settings/custom-fields',
      settingsUpdate('settings.fields'),
      settingsController.createCustomField,
    );
    this.router.delete(
      '/:id/settings/custom-fields/:fieldId',
      settingsUpdate('settings.fields'),
      settingsController.deleteCustomField,
    );
    this.router.patch(
      '/:id/settings/:section',
      (req: Request, res: Response, next: NextFunction) => {
        const raw = req.params.section;
        const section = Array.isArray(raw) ? (raw[0] ?? '') : (raw ?? '');
        const slug =
          section in SETTINGS_SECTION_NAV_SLUG
            ? SETTINGS_SECTION_NAV_SLUG[section as SettingsSection]
            : navSlugForSettingsPage(section);
        settingsUpdate(slug)(req, res, next);
      },
      settingsController.patchSection,
    );

    this.router.get('/:id/members', settingsRead('settings.members'), controller.listMembers);
    this.router.get('/:id/products', read, controller.listProducts);
    this.router.put('/:id/products', update, controller.replaceProducts);
    this.router.get('/:id', read, controller.getById);
    this.router.patch('/:id', settingsUpdate('settings.general'), controller.update);
    this.router.delete('/:id', remove, controller.archive);
    this.router.post('/:id/actions/activate', read, controller.activate);
    this.router.post('/:id/actions/restore', update, controller.restore);
  }
}
