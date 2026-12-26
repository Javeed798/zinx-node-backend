import cors from 'cors';
import express, { type Express, type Router } from 'express';
import helmet from 'helmet';

import type { AppConfig } from './config/app-config.js';
import type { AuthenticateMiddleware } from './middleware/authenticate.middleware.js';
import type { ErrorHandlerMiddleware } from './middleware/error-handler.middleware.js';
import type { NotFoundMiddleware } from './middleware/not-found.middleware.js';
import type { RequestIdMiddleware } from './middleware/request-id.middleware.js';
import type { RequestLoggerMiddleware } from './middleware/request-logger.middleware.js';
import type { AuthRoutes } from './routes/auth.routes.js';
import type { HealthRoutes } from './routes/health.routes.js';
import type { InvitationRoutes } from './routes/invitation.routes.js';
import type { MeRoutes } from './routes/me.routes.js';
import type { OptionRoutes } from './routes/option.routes.js';
import type { OrganizationRoutes } from './routes/organization.routes.js';
import type { DocumentRoutes } from './routes/document.routes.js';
import type { WhiteboardRoutes } from './routes/whiteboard.routes.js';
import type { WorkspaceChatRoutes } from './routes/workspace-chat.routes.js';
import type { WorkspaceFileRoutes } from './routes/workspace-file.routes.js';
import type { ProjectRoutes } from './routes/project.routes.js';
import type { TeamRoutes } from './routes/team.routes.js';
import type { SprintRoutes } from './routes/sprint.routes.js';
import type { CalendarRoutes } from './routes/calendar.routes.js';
import type { AutomationRoutes } from './routes/automation.routes.js';
import type { CrmRoutes } from './routes/crm.routes.js';
import type { PeopleRoutes } from './routes/people/people.routes.js';
import type { RbacRoutes } from './routes/rbac.routes.js';
import type { WorkspaceRoutes } from './routes/workspace.routes.js';

export class App {
  readonly instance: Express;

  constructor(
    config: AppConfig,
    healthRoutes: HealthRoutes,
    authRoutes: AuthRoutes,
    organizationRoutes: OrganizationRoutes,
    workspaceRoutes: WorkspaceRoutes,
    rbacRoutes: RbacRoutes,
    invitationRoutes: InvitationRoutes,
    projectRoutes: ProjectRoutes,
    documentRoutes: DocumentRoutes,
    whiteboardRoutes: WhiteboardRoutes,
    workspaceChatRoutes: WorkspaceChatRoutes,
    workspaceFileRoutes: WorkspaceFileRoutes,
    teamRoutes: TeamRoutes,
    sprintRoutes: SprintRoutes,
    calendarRoutes: CalendarRoutes,
    crmRoutes: CrmRoutes,
    automationRoutes: AutomationRoutes,
    peopleRoutes: PeopleRoutes,
    optionRoutes: OptionRoutes,
    meRoutes: MeRoutes,
    requestIdMiddleware: RequestIdMiddleware,
    requestLoggerMiddleware: RequestLoggerMiddleware,
    authenticateMiddleware: AuthenticateMiddleware,
    notFoundMiddleware: NotFoundMiddleware,
    errorHandlerMiddleware: ErrorHandlerMiddleware,
    extraMounts: readonly { path: string; router: Router }[] = [],
  ) {
    this.instance = express();
    this.mountMiddleware(
      config,
      requestIdMiddleware,
      requestLoggerMiddleware,
      authenticateMiddleware,
    );
    // Before the `/api/v1` routers, which apply staff auth to everything beneath them.
    for (const mount of extraMounts) this.instance.use(mount.path, mount.router);
    this.mountRoutes(
      healthRoutes,
      authRoutes,
      organizationRoutes,
      workspaceRoutes,
      rbacRoutes,
      invitationRoutes,
      projectRoutes,
      documentRoutes,
      whiteboardRoutes,
      workspaceChatRoutes,
      workspaceFileRoutes,
      teamRoutes,
      sprintRoutes,
      calendarRoutes,
      crmRoutes,
      automationRoutes,
      peopleRoutes,
      optionRoutes,
      meRoutes,
    );
    this.mountErrorHandlers(notFoundMiddleware, errorHandlerMiddleware);
  }

  private mountMiddleware(
    config: AppConfig,
    requestIdMiddleware: RequestIdMiddleware,
    requestLoggerMiddleware: RequestLoggerMiddleware,
    authenticateMiddleware: AuthenticateMiddleware,
  ): void {
    this.instance.disable('x-powered-by');
    // Behind a load balancer, `req.ip` must be the client, not the proxy, or per-IP limits and
    // audit IPs collapse onto one address. TRUST_PROXY: hop count, `true`, or a subnet list.
    const trustProxy = process.env.TRUST_PROXY?.trim();
    if (trustProxy) this.instance.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === 'true' ? true : trustProxy);
    this.instance.use(helmet());
    this.instance.use(
      cors({
        origin: config.corsOrigin.split(',').map((origin) => origin.trim()).filter(Boolean),
        credentials: true,
      }),
    );
    // Payment webhooks are signed over the exact bytes received, so those requests keep their raw body.
    this.instance.use(
      express.json({
        limit: '20mb',
        verify: (req, _res, buf) => {
          if (req.url?.startsWith('/api/v1/public/payments/webhooks/')) (req as typeof req & { rawBody?: Buffer }).rawBody = Buffer.from(buf);
        },
      }),
    );
    this.instance.use(requestIdMiddleware.handler);
    this.instance.use(requestLoggerMiddleware.handler);
    this.instance.use(authenticateMiddleware.handler);
  }

  private mountRoutes(
    healthRoutes: HealthRoutes,
    authRoutes: AuthRoutes,
    organizationRoutes: OrganizationRoutes,
    workspaceRoutes: WorkspaceRoutes,
    rbacRoutes: RbacRoutes,
    invitationRoutes: InvitationRoutes,
    projectRoutes: ProjectRoutes,
    documentRoutes: DocumentRoutes,
    whiteboardRoutes: WhiteboardRoutes,
    workspaceChatRoutes: WorkspaceChatRoutes,
    workspaceFileRoutes: WorkspaceFileRoutes,
    teamRoutes: TeamRoutes,
    sprintRoutes: SprintRoutes,
    calendarRoutes: CalendarRoutes,
    crmRoutes: CrmRoutes,
    automationRoutes: AutomationRoutes,
    peopleRoutes: PeopleRoutes,
    optionRoutes: OptionRoutes,
    meRoutes: MeRoutes,
  ): void {
    this.instance.use('/health', healthRoutes.router);
    this.instance.use('/api/v1/auth', authRoutes.router);
    this.instance.use('/api/v1/organizations', organizationRoutes.router);
    this.instance.use('/api/v1/workspaces/:workspaceId/people', peopleRoutes.router);
    this.instance.use('/api/v1/workspaces/:workspaceId/crm', crmRoutes.router);
    this.instance.use('/api/v1/workspaces/:workspaceId/automations', automationRoutes.router);
    this.instance.use('/api/v1/workspaces', workspaceRoutes.router);
    this.instance.use('/api/v1/rbac', rbacRoutes.router);
    this.instance.use('/api/v1/invitations', invitationRoutes.router);
    this.instance.use('/api/v1', whiteboardRoutes.publicRouter);
    this.instance.use('/api/v1', teamRoutes.publicRouter);
    this.instance.use('/api/v1', projectRoutes.router);
    this.instance.use('/api/v1', documentRoutes.router);
    this.instance.use('/api/v1', whiteboardRoutes.router);
    this.instance.use('/api/v1', workspaceChatRoutes.router);
    this.instance.use('/api/v1', workspaceFileRoutes.router);
    this.instance.use('/api/v1', teamRoutes.router);
    this.instance.use('/api/v1', sprintRoutes.router);
    this.instance.use('/api/v1', calendarRoutes.router);
    this.instance.use('/api/v1/options', optionRoutes.router);
    this.instance.use('/api/v1/me', meRoutes.router);
  }

  private mountErrorHandlers(
    notFoundMiddleware: NotFoundMiddleware,
    errorHandlerMiddleware: ErrorHandlerMiddleware,
  ): void {
    this.instance.use(notFoundMiddleware.handler);
    this.instance.use(errorHandlerMiddleware.handler);
  }
}
