import { Router } from 'express';

import { App } from '../app.js';
import { RedisClient } from '../cache/redis-client.js';
import { NavSeeder } from '../catalog/nav-seeder.js';
import { OptionSeeder } from '../catalog/option-seeder.js';
import { PlatformBootstrap } from '../catalog/platform-bootstrap.js';
import { PlatformOwnerSeeder } from '../catalog/platform-owner-seeder.js';
import { RoleSeeder } from '../catalog/role-seeder.js';
import { OnboardingHoldMiddleware } from '../middleware/onboarding-hold.middleware.js';
import { EmployeeLinkService } from '../services/people/employee-link.service.js';
import { SystemClock } from '../common/clock.js';
import { PinoLogger } from '../common/logger.js';
import { AppConfig } from '../config/app-config.js';
import { AuthController } from '../controllers/auth.controller.js';
import { HealthController } from '../controllers/health.controller.js';
import { InvitationController } from '../controllers/invitation.controller.js';
import { MeNavController } from '../controllers/me-nav.controller.js';
import { NavController } from '../controllers/nav.controller.js';
import { OptionController } from '../controllers/option.controller.js';
import { OrganizationController } from '../controllers/organization.controller.js';
import { DocumentController } from '../controllers/document.controller.js';
import { WhiteboardController } from '../controllers/whiteboard.controller.js';
import { WorkspaceChatController } from '../controllers/workspace-chat.controller.js';
import { TeamController } from '../controllers/team.controller.js';
import { ProjectController } from '../controllers/project.controller.js';
import { RoleController } from '../controllers/role.controller.js';
import { UserGrantController } from '../controllers/user-grant.controller.js';
import { WorkspaceController } from '../controllers/workspace.controller.js';
import { WorkspaceSettingsController } from '../controllers/workspace-settings.controller.js';
import { Database } from '../database/database.js';
import { createRuntimeDataSource } from '../database/data-source.js';
import { createMailer } from '../mail/create-mailer.js';
import { AuthOtpMapper } from '../mappers/auth-otp.mapper.js';
import { InvitationMapper } from '../mappers/invitation.mapper.js';
import { MemberMapper } from '../mappers/member.mapper.js';
import { NavNodeMapper } from '../mappers/nav-node.mapper.js';
import { OrganizationMapper } from '../mappers/organization.mapper.js';
import { RoleMapper } from '../mappers/role.mapper.js';
import { SessionMapper } from '../mappers/session.mapper.js';
import { UserMapper } from '../mappers/user.mapper.js';
import { WorkspaceMapper } from '../mappers/workspace.mapper.js';
import { AuthenticateMiddleware } from '../middleware/authenticate.middleware.js';
import { ErrorHandlerMiddleware } from '../middleware/error-handler.middleware.js';
import { NotFoundMiddleware } from '../middleware/not-found.middleware.js';
import { RequestIdMiddleware } from '../middleware/request-id.middleware.js';
import { RequestLoggerMiddleware } from '../middleware/request-logger.middleware.js';
import { LogStore } from '../platform/logs/log-store.js';
import { RequireAuthMiddleware } from '../middleware/require-auth.middleware.js';
import { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { RequirePlatformOwnerMiddleware } from '../middleware/require-platform-owner.middleware.js';
import { PermissionService } from '../rbac/permission-service.js';
import { InvalidatePermissionsHandler } from '../rbac/invalidate-permissions.command.js';
import {
  DevelopmentInfrastructureFactory,
  TestInfrastructureFactory,
} from '../platform/infrastructure.factory.js';
import { AuthOtpRepository } from '../repositories/auth-otp.repository.js';
import { InvitationRepository } from '../repositories/invitation.repository.js';
import { MemberRepository } from '../repositories/member.repository.js';
import { NavNodeRepository } from '../repositories/nav-node.repository.js';
import { OrganizationRepository } from '../repositories/organization.repository.js';
import { RoleNavGrantRepository } from '../repositories/role-nav-grant.repository.js';
import { RoleRepository } from '../repositories/role.repository.js';
import { SessionRepository } from '../repositories/session.repository.js';
import { UserNavGrantRepository } from '../repositories/user-nav-grant.repository.js';
import { UserRepository } from '../repositories/user.repository.js';
import { WorkspaceRepository } from '../repositories/workspace.repository.js';
import { AuthRoutes } from '../routes/auth.routes.js';
import { HealthRoutes } from '../routes/health.routes.js';
import { InvitationRoutes } from '../routes/invitation.routes.js';
import { MeRoutes } from '../routes/me.routes.js';
import { OptionRoutes } from '../routes/option.routes.js';
import { OrganizationRoutes } from '../routes/organization.routes.js';
import { DocumentRoutes } from '../routes/document.routes.js';
import { WhiteboardRoutes } from '../routes/whiteboard.routes.js';
import { WorkspaceChatRoutes } from '../routes/workspace-chat.routes.js';
import { TeamRoutes } from '../routes/team.routes.js';
import { createPeopleRoutes } from './people.js';
import type { PeopleJobs } from '../routes/people/people.routes.js';
import { createFinanceModule, type FinanceModule } from './finance.js';
import { createManufacturingModule } from './manufacturing.js';
import { createSalesModule } from './sales.js';
import { createInsightsModule } from './insights.js';
import { createProjectAccountingModule } from './project-accounting.js';
import { createDealDeskModule } from './deal-desk.js';
import { createWorkCapabilityModule } from './work-capability.js';
import { createServiceModule } from './service.js';
import { createSuiteExpansionModule } from './suite-expansion.js';
import { createSupplyModule, type SupplyModule } from './supply.js';
import { SprintController } from '../controllers/sprint.controller.js';
import { SprintRoutes } from '../routes/sprint.routes.js';
import { CalendarRoutes } from '../routes/calendar.routes.js';
import { AutomationRoutes } from '../routes/automation.routes.js';
import { AutomationController } from '../controllers/automation.controller.js';
import { AutomationService } from '../services/automation.service.js';
import { AutomationPlatformController } from '../controllers/automation-platform.controller.js';
import { AutomationPlatformService } from '../services/automation-platform.service.js';
import { AutomationOpsController } from '../controllers/automation-ops.controller.js';
import { AutomationOpsService } from '../services/automation-ops.service.js';
import { AutomationScaleController } from '../controllers/automation-scale.controller.js';
import { AutomationScaleService } from '../services/automation-scale.service.js';
import { AutomationScheduler } from '../services/automation-scheduler.js';
import { RequireWorkspaceProductFactory } from '../middleware/require-workspace-product.middleware.js';
import { WorkspaceProductService } from '../services/workspace-product.service.js';
import { CrmRoutes } from '../routes/crm.routes.js';
import { CrmController } from '../controllers/crm.controller.js';
import { CrmContactService } from '../services/crm-contact.service.js';
import { CrmService } from '../services/crm.service.js';
import { CrmSalesController } from '../controllers/crm-sales.controller.js';
import { CrmAssistantService } from '../services/crm-assistant.service.js';
import { CrmSalesService } from '../services/crm-sales.service.js';
import { createCrmMarketingRouters } from './crm-marketing.js';
import { createGrowthRouters } from './growth.js';
import { createSuiteChannelRouters } from './suite-channels.js';
import { createSuitePlatformRouters } from './suite-platform.js';
import { createSuiteGrowthRouters } from './suite-growth.js';
import { createSuiteOfficeRouters } from './suite-office.js';
import { createSuiteReachRouters } from './suite-reach.js';
import { createSuiteStudioRouters } from './suite-studio.js';
import { createSuiteRetainRouters } from './suite-retain.js';
import { createSuiteOperateRouters } from './suite-operate.js';
import { createSuiteSettleRouters } from './suite-settle.js';
import { createSuiteAdvanceRouters } from './suite-advance.js';
import { createSuiteUnifyRouters } from './suite-unify.js';
import { createSuiteExtendRouters } from './suite-extend.js';
import { createSuiteScaleRouters } from './suite-scale.js';
import { createSuitePulseRouters } from './suite-pulse.js';
import { createSuiteRelayRouters } from './suite-relay.js';
import { createSuiteHarborRouters } from './suite-harbor.js';
import { createSuiteBeaconRouters } from './suite-beacon.js';
import { createSuiteRidgeRouters } from './suite-ridge.js';
import { createSuiteValeRouters } from './suite-vale.js';
import { createSuiteMoorRouters } from './suite-moor.js';
import { createSuiteCoveRouters } from './suite-cove.js';
import { createSuiteDuneRouters } from './suite-dune.js';
import { createSuiteCrestRouters } from './suite-crest.js';
import { createSuiteFjordRouters } from './suite-fjord.js';
import { createSuiteGlacierRouters } from './suite-glacier.js';
import { createSuiteMarshRouters } from './suite-marsh.js';
import { createSuiteDeltaRouters } from './suite-delta.js';
import { createSuiteMesaRouters } from './suite-mesa.js';
import { createSuiteCanyonRouters } from './suite-canyon.js';
import { createSuiteBluffRouters } from './suite-bluff.js';
import { createSuiteCliffRouters } from './suite-cliff.js';
import { createSuiteShoalRouters } from './suite-shoal.js';
import { CrmMarketingScheduler } from '../services/crm-marketing-scheduler.js';
import { CrmMarketingService } from '../services/crm-marketing.service.js';
import { CalendarController } from '../controllers/calendar.controller.js';
import { CalendarService } from '../services/calendar.service.js';
import { SprintService } from '../services/sprint.service.js';
import { ProjectRoutes } from '../routes/project.routes.js';
import { RbacRoutes } from '../routes/rbac.routes.js';
import { WorkspaceRoutes } from '../routes/workspace.routes.js';
import { Argon2PasswordHasher } from '../security/argon2-password-hasher.js';
import { JwtAccessToken } from '../security/jwt-access-token.js';
import { DocumentService } from '../services/document.service.js';
import { WhiteboardService } from '../services/whiteboard.service.js';
import { WorkspaceChatService } from '../services/workspace-chat.service.js';
import { TeamService } from '../services/team.service.js';
import { attachWorkspaceChatRealtime } from '../realtime/chat-gateway.js';
import { attachWhiteboardRealtime } from '../realtime/whiteboard-gateway.js';
import type { RecruitModule } from '../recruit/composition.js';
import { Server } from '../server.js';
import { AuthService } from '../services/auth.service.js';
import { MfaService } from '../services/mfa.service.js';
import { SsoService } from '../services/sso.service.js';
import { SsoController } from '../controllers/sso.controller.js';
import { HealthService } from '../services/health.service.js';
import { createProbeRouter, Lifecycle } from '../platform/observability/lifecycle.js';
import { Metrics } from '../platform/observability/metrics.js';
import { createMetricsRouter } from '../platform/observability/metrics.routes.js';
import { PgPoolSingleton } from '../platform/sql/pg-pool.js';
import { InvitationService } from '../services/invitation.service.js';
import { NavService } from '../services/nav.service.js';
import { OptionService } from '../services/option.service.js';
import { OrganizationService } from '../services/organization.service.js';
import { ProjectService } from '../services/project.service.js';
import { TaskService } from '../services/task.service.js';
import { RoleService } from '../services/role.service.js';
import { SessionCache } from '../services/session-cache.js';
import { UserGrantService } from '../services/user-grant.service.js';
import { WorkspaceSettingsService } from '../services/workspace-settings.service.js';
import { WorkspaceService } from '../services/workspace.service.js';
import { WorkspaceSettingsReader } from '../services/workspace-settings-reader.js';
import { WorkspacePolicyGuard } from '../services/workspace-policy-guard.js';
import { WorkspaceNotificationDispatch } from '../services/workspace-notification-dispatch.js';
import { WorkspaceCustomFieldValidator } from '../services/workspace-custom-field-validator.js';
import { PeopleNotifier } from '../services/people/people-notifier.js';
import { PeopleFileStore } from '../services/people/file-store.js';
import { createObjectStore } from '../storage/object-store.js';
import { objectStoreConfigFromApp } from '../storage/storage-config.js';
import { WorkspaceFileService } from '../services/workspace-file.service.js';
import { WorkspaceFileController } from '../controllers/workspace-file.controller.js';
import { WorkspaceFileRoutes } from '../routes/workspace-file.routes.js';
import { BillingService } from '../billing/billing.service.js';
import { createBillingRouters } from '../billing/billing.routes.js';
import { EntitlementService } from '../billing/entitlement.service.js';
import { BillingJobs } from '../billing/billing-jobs.js';
import { PayuClient, payuConfigFromEnv } from '../billing/payu.js';
import { EntitlementMiddleware } from '../middleware/entitlement.middleware.js';

/**
 * Composition root — the only place that knows how the graph is wired.
 * Controllers, services, and repositories never import concrete adapters
 * except through the ports they already depend on.
 */
export class CompositionRoot {
  private constructor(
    readonly server: Server,
    private readonly objectStore: ReturnType<typeof createObjectStore>,
    private readonly automationScheduler: AutomationScheduler,
    private readonly recruit: RecruitModule | null = null,
    private readonly supply: SupplyModule | null = null,
    private readonly finance: FinanceModule | null = null,
    private readonly peopleJobs: PeopleJobs | null = null,
    private readonly billingJobs: BillingJobs | null = null,
    private readonly workJobs: { start(): void; stop(): void } | null = null,
  ) {}

  static bootstrap(env: NodeJS.ProcessEnv = process.env): CompositionRoot {
    const config = AppConfig.load(env);
    const logger = PinoLogger.create(config);
    const clock = new SystemClock();
    const startedAt = clock.now();

    const dataSource = createRuntimeDataSource(config);
    const database = new Database(dataSource, logger);
    const redis = new RedisClient(config, logger);

    const userMapper = new UserMapper();
    const otpMapper = new AuthOtpMapper();
    const sessionMapper = new SessionMapper();
    const workspaceMapper = new WorkspaceMapper();
    const organizationMapper = new OrganizationMapper();
    const memberMapper = new MemberMapper();
    const roleMapper = new RoleMapper();
    const navNodeMapper = new NavNodeMapper();
    const invitationMapper = new InvitationMapper();
    const hasher = new Argon2PasswordHasher(logger);
    const mailer = createMailer(config, logger);

    const userRepository = new UserRepository(database, userMapper);
    const otpRepository = new AuthOtpRepository(database, otpMapper);
    const sessionRepository = new SessionRepository(database, sessionMapper);
    const workspaceRepository = new WorkspaceRepository(database, workspaceMapper);
    const organizationRepository = new OrganizationRepository(
      database,
      organizationMapper,
    );
    const memberRepository = new MemberRepository(database, memberMapper);
    const roleRepository = new RoleRepository(database, roleMapper);
    const navNodeRepository = new NavNodeRepository(database, navNodeMapper);
    const roleNavGrantRepository = new RoleNavGrantRepository(database);
    const userNavGrantRepository = new UserNavGrantRepository(database);
    const invitationRepository = new InvitationRepository(database, invitationMapper);

    const sessionCache = new SessionCache(redis, config);
    const platform =
      config.nodeEnv === 'test'
        ? new TestInfrastructureFactory(config, logger).create()
        : new DevelopmentInfrastructureFactory(config, logger, redis).create();
    platform.events.subscribe(async (event) => {
      if (event.type === 'permissions.invalidated') {
        platform.cache.clearLocal();
      }
      await platform.outbox.flush();
    });
    platform.commands.register(new InvalidatePermissionsHandler(redis, platform.outbox));
    const permissionService = new PermissionService(redis, platform);
    const navSeeder = new NavSeeder(clock, navNodeRepository);
    const roleSeeder = new RoleSeeder(
      clock,
      roleRepository,
      navNodeRepository,
      roleNavGrantRepository,
    );
    const platformOwnerSeeder = new PlatformOwnerSeeder(
      clock,
      config,
      logger,
      database,
      hasher,
      userRepository,
      organizationRepository,
      workspaceRepository,
      memberRepository,
      roleSeeder,
    );
    const optionSeeder = new OptionSeeder(database);
    const employeeLinks = new EmployeeLinkService(platform.sql);
    const entitlements = new EntitlementService(platform.sql, clock);
    const platformBootstrap = new PlatformBootstrap(
      logger,
      navSeeder,
      roleSeeder,
      platformOwnerSeeder,
      optionSeeder,
      employeeLinks,
      () => entitlements.ensureAllOrganizations(),
    );

    const healthService = new HealthService(clock, config, startedAt, [database, redis]);
    const lifecycle = new Lifecycle();
    const metrics = new Metrics({ service: config.serviceName });
    metrics.gauge('db_pool_connections', 'Postgres pool connections by state', () => {
      const p = PgPoolSingleton.stats();
      return p ? [{ labels: { state: 'total' }, value: p.total }, { labels: { state: 'idle' }, value: p.idle }, { labels: { state: 'waiting' }, value: p.waiting }, { labels: { state: 'max' }, value: p.max }] : [];
    }, ['state']);
    metrics.gauge('process_ready', '1 when the instance accepts traffic', () => (lifecycle.state === 'ready' ? 1 : 0));
    const observabilityMounts = [
      // First: every later request is timed (route templates are resolved when the response ends).
      { path: '/', router: Router().use(metrics.http()) },
      // Postgres is required to serve; Redis degrades gracefully (rate limits, rooms fail over).
      { path: '/health', router: createProbeRouter(lifecycle, { required: [database], optional: [redis] }) },
      { path: '/metrics', router: createMetricsRouter(metrics, { token: process.env.METRICS_TOKEN?.trim() || null, production: config.isProduction }) },
    ];
    const organizationService = new OrganizationService(
      clock,
      database,
      organizationRepository,
      userRepository,
      config.nodeEnv === 'development',
      entitlements,
    );
    const workspaceService = new WorkspaceService(
      clock,
      workspaceRepository,
      memberRepository,
      userRepository,
      organizationService,
      employeeLinks,
    );
    const workspaceSettingsService = new WorkspaceSettingsService(
      clock,
      platform.sql,
      workspaceService,
    );
    const logStore = new LogStore(platform.sql, logger);
    logger.attachSink((level, fields, message) => {
      logStore.captureApp(level, fields as Record<string, unknown>, message);
    });
    const roleService = new RoleService(
      clock,
      roleRepository,
      roleNavGrantRepository,
      navNodeRepository,
      userRepository,
      permissionService,
      userNavGrantRepository,
    );
    const navService = new NavService(
      clock,
      navNodeRepository,
      permissionService,
      roleSeeder,
      entitlements,
    );
    const userGrantService = new UserGrantService(
      clock,
      userNavGrantRepository,
      navNodeRepository,
      userRepository,
      permissionService,
    );
    const workspaceSettingsReader = new WorkspaceSettingsReader(platform.sql);
    const workspacePolicyGuard = new WorkspacePolicyGuard(sessionRepository, sessionCache);
    const workspaceNotifier = new PeopleNotifier(platform.outbox);
    const workspaceNotificationDispatch = new WorkspaceNotificationDispatch(
      workspaceSettingsReader,
      workspaceNotifier,
      mailer,
      logger,
    );
    const workspaceCustomFieldValidator = new WorkspaceCustomFieldValidator(platform.sql);

    const authService = new AuthService(
      clock,
      config,
      logger,
      database,
      hasher,
      mailer,
      new JwtAccessToken(config),
      userRepository,
      otpRepository,
      sessionRepository,
      organizationRepository,
      workspaceRepository,
      roleRepository,
      sessionCache,
      redis,
      platform.outbox,
      navSeeder,
      roleSeeder,
      workspaceSettingsReader,
      workspacePolicyGuard,
      new MfaService(platform.sql, redis, clock, `${config.authOtpPepper}:mfa`),
    );
    const invitationService = new InvitationService(
      clock,
      config,
      logger,
      database,
      hasher,
      mailer,
      invitationRepository,
      userRepository,
      organizationRepository,
      workspaceRepository,
      memberRepository,
      roleRepository,
      authService,
      platform.outbox,
      workspaceSettingsReader,
      workspacePolicyGuard,
      employeeLinks,
      entitlements,
    );

    const objectStore = createObjectStore(objectStoreConfigFromApp(config));
    const peopleFileStore = new PeopleFileStore(objectStore);
    const workspaceFileService = new WorkspaceFileService(platform.sql, objectStore);

    const optionService = new OptionService(platform.sql, permissionService);
    const whiteboardService = new WhiteboardService(platform.sql);
    const requireAuth = new RequireAuthMiddleware();
    const permit = new RequirePermissionFactory(permissionService);
    const requirePlatformOwner = new RequirePlatformOwnerMiddleware();

    const workspaceProductService = new WorkspaceProductService(platform.sql, entitlements);
    const payu = new PayuClient(payuConfigFromEnv(config.payu));
    const billingService = new BillingService(platform.sql, clock, config, entitlements, payu);
    const billingJobs = new BillingJobs(platform.sql, logger, entitlements);
    const billingRouters = createBillingRouters({
      billing: billingService,
      entitlements,
      requireAuth,
      requirePlatformOwner,
      frontendUrl: config.frontendUrl,
    });
    const entitlementGate = new EntitlementMiddleware(entitlements);
    const requireWorkspaceProduct = new RequireWorkspaceProductFactory(workspaceProductService);
    const apiPublicOrigin =
      (typeof process.env.API_PUBLIC_URL === 'string' && process.env.API_PUBLIC_URL.trim()) ||
      `http://localhost:${config.port}`;
    const automationService = new AutomationService(
      platform.sql,
      config.jwtAccessSecret,
      workspaceProductService,
      config.frontendUrl,
      apiPublicOrigin,
    );
    const automationScheduler = new AutomationScheduler(automationService, logger);
    const workspaceChatService = new WorkspaceChatService(platform.sql, workspaceNotifier, automationService);

    const peopleRoutes = createPeopleRoutes({
      sql: platform.sql,
      peopleFiles: peopleFileStore,
      permit,
      requireAuth,
      permissions: permissionService,
      mailer,
      config,
      logger,
      optionService,
      invitations: invitationService,
      outbox: platform.outbox,
      objects: objectStore,
    });
    const recruit = peopleRoutes.recruit;
    const peopleJobs = peopleRoutes.jobs;
    const workflows = peopleRoutes.workflows;
    if (workflows !== null) {
      invitationService.bindOnboarding((actor, workspaceId, employeeId) =>
        workflows.autoStartOnboarding(actor, workspaceId, employeeId),
      );
    }
    const onboardingHold = Router();
    onboardingHold.use(new OnboardingHoldMiddleware(employeeLinks).handler);
    recruit?.instrument(metrics);
    const supply = createSupplyModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      outbox: platform.outbox,
      files: peopleFileStore,
      mailer,
      logger,
      frontendUrl: config.frontendUrl,
      requireProduct: requireWorkspaceProduct,
      appEvents: automationService,
      identity: { users: userRepository, hasher, auth: authService, clock },
      redisUrl: config.redisUrl,
      orm: dataSource,
    });
    const finance = createFinanceModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
      approvals: supply.approvals,
      orm: dataSource,
    });
    const manufacturing = createManufacturingModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
      approvals: supply.approvals,
      notifier: supply.notifier,
    });
    const sales = createSalesModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
      purchaseOrders: supply.purchaseOrders,
      payments: { config, secretKey: `${config.authOtpPepper}:payments`, redisUrl: config.redisUrl },
      orm: dataSource,
    });
    const service = createServiceModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
      redisUrl: config.redisUrl,
      mailer,
      frontendUrl: config.frontendUrl,
      channelSecret: `${config.authOtpPepper}:service-channels`,
    });
    const suite = createSuiteExpansionModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
      redisUrl: config.redisUrl,
    });
    const insights = createInsightsModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
    });
    const projectAccounting = createProjectAccountingModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
    });
    const workCapability = createWorkCapabilityModule({
      dataSource,
      logger,
      requireAuth,
      permit,
      notifications: workspaceNotificationDispatch,
      hasher,
    });
    const marketing = new CrmMarketingService(
      platform.sql,
      mailer,
      config.frontendUrl,
      `${config.authOtpPepper}:marketing`,
    );
    const marketingScheduler = new CrmMarketingScheduler(marketing, logger);
    const marketingMounts = createCrmMarketingRouters({
      marketing,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    });
    const growthMounts = createGrowthRouters({
      orm: dataSource,
      logger,
      frontendUrl: config.frontendUrl,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteChannelMounts = createSuiteChannelRouters({
      orm: dataSource,
      logger,
      frontendUrl: config.frontendUrl,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suitePlatformMounts = createSuitePlatformRouters({
      orm: dataSource,
      logger,
      secretKey: `${config.authOtpPepper}:vault`,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteGrowthMounts = createSuiteGrowthRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteOfficeMounts = createSuiteOfficeRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteReachMounts = createSuiteReachRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteStudioMounts = createSuiteStudioRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteRetainMounts = createSuiteRetainRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteOperateMounts = createSuiteOperateRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteSettleMounts = createSuiteSettleRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteAdvanceMounts = createSuiteAdvanceRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteUnifyMounts = createSuiteUnifyRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteExtendMounts = createSuiteExtendRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteScaleMounts = createSuiteScaleRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suitePulseMounts = createSuitePulseRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteRelayMounts = createSuiteRelayRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteHarborMounts = createSuiteHarborRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteBeaconMounts = createSuiteBeaconRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteRidgeMounts = createSuiteRidgeRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteValeMounts = createSuiteValeRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteMoorMounts = createSuiteMoorRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteCoveMounts = createSuiteCoveRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteDuneMounts = createSuiteDuneRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteCrestMounts = createSuiteCrestRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteFjordMounts = createSuiteFjordRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteGlacierMounts = createSuiteGlacierRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteMarshMounts = createSuiteMarshRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteDeltaMounts = createSuiteDeltaRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteMesaMounts = createSuiteMesaRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteCanyonMounts = createSuiteCanyonRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteBluffMounts = createSuiteBluffRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteCliffMounts = createSuiteCliffRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const suiteShoalMounts = createSuiteShoalRouters({
      orm: dataSource,
      logger,
      requireAuth,
      permit,
      requireProduct: requireWorkspaceProduct,
    }).mounts;
    const dealDesk = createDealDeskModule({
      sql: platform.sql,
      permit,
      requireAuth,
      permissions: permissionService,
      logger,
      requireProduct: requireWorkspaceProduct,
      redisUrl: config.redisUrl,
    });

    const app = new App(
      config,
      new HealthRoutes(new HealthController(healthService)),
      new AuthRoutes(
        new AuthController(authService),
        requireAuth,
        new SsoController(
          new SsoService(
            config,
            logger,
            clock,
            platform.sql,
            database,
            redis,
            workspaceSettingsReader,
            organizationRepository,
            workspaceRepository,
            userRepository,
            roleRepository,
            memberRepository,
            hasher,
            authService,
            `${config.authOtpPepper}:sso`,
            entitlements,
          ),
        ),
      ),
      new OrganizationRoutes(
        new OrganizationController(organizationService),
        requireAuth,
      ),
      new WorkspaceRoutes(
        new WorkspaceController(workspaceService, authService, workspaceProductService),
        new WorkspaceSettingsController(workspaceSettingsService),
        requireAuth,
        permit,
      ),
      new RbacRoutes(
        new RoleController(roleService),
        new NavController(navService),
        new UserGrantController(userGrantService),
        requireAuth,
        permit,
        requirePlatformOwner,
      ),
      new InvitationRoutes(new InvitationController(invitationService), requireAuth),
      new ProjectRoutes(
        new ProjectController(
          new ProjectService(platform.sql, mailer, config, logger, optionService),
          new TaskService(
            platform.sql,
            optionService,
            workspaceSettingsReader,
            workspaceCustomFieldValidator,
            workspaceNotificationDispatch,
          ),
          automationService,
        ),
        requireAuth,
        permit,
      ),
      new DocumentRoutes(
        new DocumentController(new DocumentService(platform.sql, objectStore)),
        requireAuth,
        permit,
      ),
      new WhiteboardRoutes(
        new WhiteboardController(whiteboardService),
        requireAuth,
        permit,
      ),
      new WorkspaceChatRoutes(
        new WorkspaceChatController(workspaceChatService),
        requireAuth,
        permit,
      ),
      new WorkspaceFileRoutes(
        new WorkspaceFileController(workspaceFileService),
        requireAuth,
        permit,
      ),
      new TeamRoutes(
        new TeamController(new TeamService(platform.sql, mailer, config, logger, permissionService)),
        requireAuth,
        permit,
      ),
      new SprintRoutes(new SprintController(new SprintService(platform.sql)), requireAuth, permit),
      new CalendarRoutes(new CalendarController(new CalendarService(platform.sql)), requireAuth, permit),
      new CrmRoutes(
        new CrmController(new CrmService(platform.sql), new CrmContactService(platform.sql), automationService),
        new CrmSalesController(new CrmSalesService(platform.sql), new CrmAssistantService(platform.sql)),
        requireAuth,
        permit,
      ),
      (() => {
        const automationOps = new AutomationOpsService(platform.sql, workspaceProductService, automationService);
        automationService.bindOps(automationOps);
        const automationScale = new AutomationScaleService(platform.sql, workspaceProductService, automationService, automationOps);
        automationService.bindScale(automationScale);
        return new AutomationRoutes(
          new AutomationController(automationService),
          requireAuth,
          permit,
          requireWorkspaceProduct,
          new AutomationPlatformController(
            new AutomationPlatformService(
              platform.sql,
              workspaceProductService,
              automationService,
              apiPublicOrigin,
              config.frontendUrl,
            ),
          ),
          new AutomationOpsController(automationOps, automationService),
          new AutomationScaleController(automationScale),
        );
      })(),
      peopleRoutes,
      new OptionRoutes(new OptionController(optionService), requireAuth),
      new MeRoutes(new MeNavController(navService), requireAuth),
      new RequestIdMiddleware(),
      new RequestLoggerMiddleware(logger, logStore),
      new AuthenticateMiddleware(authService),
      new NotFoundMiddleware(),
      new ErrorHandlerMiddleware(logger, config),
      [
        ...observabilityMounts,
        { path: '/api/v1', router: Router().use(entitlementGate.handler) },
        { path: '/api/v1/billing', router: billingRouters.staff },
        { path: '/api/v1/public/billing', router: billingRouters.public },
        { path: '/api/v1', router: onboardingHold },
        ...(recruit?.publicMounts ?? []),
        ...supply.mounts,
        ...finance.mounts,
        ...manufacturing.mounts,
        ...sales.mounts,
        ...service.mounts,
        ...suite.mounts,
        ...insights.mounts,
        ...projectAccounting.mounts,
        ...dealDesk.mounts,
        ...workCapability.mounts,
        ...suiteChannelMounts,
        ...suitePlatformMounts,
        ...suiteGrowthMounts,
        ...suiteOfficeMounts,
        ...suiteReachMounts,
        ...suiteStudioMounts,
        ...suiteRetainMounts,
        ...suiteOperateMounts,
        ...suiteSettleMounts,
        ...suiteAdvanceMounts,
        ...suiteUnifyMounts,
        ...suiteExtendMounts,
        ...suiteScaleMounts,
        ...suitePulseMounts,
        ...suiteRelayMounts,
        ...suiteHarborMounts,
        ...suiteBeaconMounts,
        ...suiteRidgeMounts,
        ...suiteValeMounts,
        ...suiteMoorMounts,
        ...suiteCoveMounts,
        ...suiteDuneMounts,
        ...suiteCrestMounts,
        ...suiteFjordMounts,
        ...suiteGlacierMounts,
        ...suiteMarshMounts,
        ...suiteDeltaMounts,
        ...suiteMesaMounts,
        ...suiteCanyonMounts,
        ...suiteBluffMounts,
        ...suiteCliffMounts,
        ...suiteShoalMounts,
        ...marketingMounts,
        ...growthMounts,
      ],
    );

    return new CompositionRoot(
      new Server(app, config, logger, database, redis, platform, platformBootstrap, (httpServer) => {
        const io = attachWhiteboardRealtime(httpServer, {
          corsOrigin: config.corsOrigin,
          authenticate: (token) => authService.resolveAccessToken(token),
          canJoin: async (userId, workspaceId, boardId) =>
            (await entitlements.isWorkspaceLicensed(workspaceId, 'wrk')) &&
            (await whiteboardService.canJoin(userId, workspaceId, boardId)),
          roleFor: (userId, workspaceId, boardId) => whiteboardService.collabRole(userId, workspaceId, boardId),
          displayName: (userId) => whiteboardService.displayName(userId),
        });
        attachWorkspaceChatRealtime(io, {
          isWorkspaceMember: async (workspaceId, userId) =>
            (await entitlements.isWorkspaceLicensed(workspaceId, 'wrk')) &&
            (await workspaceChatService.isWorkspaceMember(workspaceId, userId)),
          isChannelMember: (workspaceId, channelId, userId) =>
            workspaceChatService.isChannelMember(workspaceId, channelId, userId),
          displayName: (userId) => workspaceChatService.displayName(userId),
          channelAudience: (channelId) => workspaceChatService.channelAudience(channelId),
        });
        recruit?.attachRealtime(io, (token) => authService.resolveAccessToken(token));
      }, lifecycle),
      objectStore,
      automationScheduler,
      recruit,
      supply,
      finance,
      peopleJobs,
      billingJobs,
      {
        start() {
          workCapability.start();
          marketingScheduler.start();
        },
        stop() {
          workCapability.stop();
          marketingScheduler.stop();
        },
      },
    );
  }

  async start(): Promise<void> {
    await this.objectStore.ensureReady();
    this.automationScheduler.start();
    await this.server.start();
    const recruit = this.recruit;
    if (recruit) {
      recruit.start();
      this.server.onShutdown('recruit', () => recruit.stop());
    }
    this.supply?.start();
    this.finance?.start();
    const peopleJobs = this.peopleJobs;
    if (peopleJobs) {
      peopleJobs.start();
      this.server.onShutdown('people-jobs', async () => peopleJobs.stop());
    }
    this.billingJobs?.start();
    if (this.billingJobs) this.server.onShutdown('billing-jobs', async () => this.billingJobs?.stop());
    this.workJobs?.start();
    if (this.workJobs) this.server.onShutdown('work-jobs', async () => this.workJobs?.stop());
  }
}
