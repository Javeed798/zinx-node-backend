import { Router, type Request, type RequestHandler, type Response } from 'express';

import { actorOf } from '../http/actor.js';
import { parseUuidParam } from '../http/request-params.js';
import type { RequirePermissionFactory } from '../middleware/require-permission.middleware.js';
import { AccessLevel } from '../rbac/access-level.js';
import type { Actor } from '../types/actor.js';
import type { WorkforceAnalyticsService } from './analytics.service.js';
import type { CoreHrService } from './core.service.js';
import type { GrowthHrService } from './growth.service.js';
import { HR_SLUGS, parse } from './kit.js';
import type { LifecycleHrService } from './lifecycle.service.js';
import type { PayHrService } from './pay.service.js';
import type { RelationsHrService } from './relations.service.js';
import * as s from './schemas.js';

export type HrServices = {
  core: CoreHrService;
  lifecycle: LifecycleHrService;
  growth: GrowthHrService;
  relations: RelationsHrService;
  pay: PayHrService;
  analytics: WorkforceAnalyticsService;
};

type Ctx = { actor: Actor; ws: string; req: Request; id: (name?: string) => string; body: unknown; query: unknown };
type Handler = (ctx: Ctx) => Promise<unknown>;

const selfOrId = (req: Request, name: string): string | 'me' => (req.params[name] === 'me' ? 'me' : parseUuidParam(req.params[name], name));

/**
 * `/people/hr/*`: the HR suite. Every route is gated on its module slug (READ to look, WRITE to
 * act); services then apply HR / manager / self rules.
 */
export class HrSuiteRoutes {
  readonly router: Router;

  constructor(
    private readonly svc: HrServices,
    private readonly permit: RequirePermissionFactory,
  ) {
    this.router = Router({ mergeParams: true });
    this.core();
    this.lifecycle();
    this.growth();
    this.relations();
    this.pay();
    this.analytics();
  }

  private route(method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, slug: string, level: number, handler: Handler, status = 200): void {
    const run: RequestHandler = async (req: Request, res: Response) => {
      const ctx: Ctx = {
        actor: actorOf(req),
        ws: parseUuidParam(req.params.workspaceId, 'workspaceId'),
        req,
        id: (name = 'id') => parseUuidParam(req.params[name], name),
        body: req.body ?? {},
        query: req.query,
      };
      const result = await handler(ctx);
      if (result === undefined) res.status(204).end();
      else res.status(status).json(result);
    };
    this.router[method](`/hr${path}`, this.permit.require(slug, level).handler, run);
  }

  private read(path: string, slug: string, handler: Handler) {
    this.route('get', path, slug, AccessLevel.READ, handler);
  }

  private write(method: 'post' | 'put' | 'patch' | 'delete', path: string, slug: string, handler: Handler, status = 200) {
    this.route(method, path, slug, AccessLevel.WRITE, handler, status);
  }

  private core() {
    const { core } = this.svc;
    const S = HR_SLUGS;
    this.read('/custom-fields', S.customFields, (c) => core.listFields(c.actor, c.ws));
    this.write('post', '/custom-fields', S.customFields, (c) => core.createField(c.actor, c.ws, parse(s.customFieldBody, c.body)), 201);
    this.write('patch', '/custom-fields/:id', S.customFields, (c) => core.updateField(c.actor, c.ws, c.id(), parse(s.customFieldPatch, c.body)));
    this.read('/employees/:employeeId/custom-fields', S.customFields, (c) => core.getValues(c.actor, c.ws, c.id('employeeId')));
    this.write('put', '/employees/:employeeId/custom-fields', S.customFields, (c) =>
      core.setValues(c.actor, c.ws, c.id('employeeId'), parse(s.customValuesBody, c.body).values),
    );
    this.read('/employees/:employeeId/personal', S.changeRequests, (c) => core.getPersonal(c.actor, c.ws, c.id('employeeId')));
    this.write('put', '/employees/:employeeId/personal', S.changeRequests, (c) => core.setPersonal(c.actor, c.ws, c.id('employeeId'), parse(s.personalBody, c.body)));

    this.read('/change-requests', S.changeRequests, (c) => core.listChangeRequests(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/change-requests', S.changeRequests, (c) => core.requestChange(c.actor, c.ws, parse(s.changeRequestBody, c.body)), 201);
    this.write('post', '/change-requests/:id/approve', S.changeRequests, (c) => core.approveChange(c.actor, c.ws, c.id(), parse(s.reviewBody, c.body).note));
    this.write('post', '/change-requests/:id/reject', S.changeRequests, (c) => core.rejectChange(c.actor, c.ws, c.id(), parse(s.rejectBody, c.body).reason));
    this.write('post', '/change-requests/:id/cancel', S.changeRequests, (c) => core.cancelChange(c.actor, c.ws, c.id()));

    this.read('/bulk-updates', S.bulk, (c) => core.bulkHistory(c.actor, c.ws));
    this.write('post', '/bulk-updates', S.bulk, (c) => core.bulkUpdate(c.actor, c.ws, parse(s.bulkBody, c.body)));
    this.read('/celebrations', S.celebrations, (c) => core.celebrations(c.actor, c.ws, parse(s.celebrationsQuery, c.query)));
    this.read('/search', S.search, (c) => core.search(c.actor, c.ws, parse(s.searchQuery, c.query)));
    this.read('/audit', S.audit, (c) => core.audit(c.actor, c.ws, null, parse(s.auditQuery, c.query)));
    this.read('/employees/:employeeId/audit', S.audit, (c) => core.audit(c.actor, c.ws, c.id('employeeId'), parse(s.auditQuery, c.query)));
  }

  private lifecycle() {
    const { lifecycle: l } = this.svc;
    const S = HR_SLUGS;
    this.read('/preboarding', S.preboarding, (c) => l.upcomingJoiners(c.actor, c.ws));
    this.read('/preboarding/me', S.preboarding, (c) => l.getPack(c.actor, c.ws, 'me'));
    this.write('put', '/preboarding/me/checklist', S.preboarding, (c) => {
      const body = parse(s.checklistToggle, c.body);
      return l.toggleChecklist(c.actor, c.ws, body.index, body.done);
    });
    this.read('/preboarding/:employeeId', S.preboarding, (c) => l.getPack(c.actor, c.ws, c.id('employeeId')));
    this.write('put', '/preboarding/:employeeId', S.preboarding, (c) => l.savePack(c.actor, c.ws, c.id('employeeId'), parse(s.welcomePackBody, c.body)));

    this.read('/buddies', S.buddies, (c) => l.listBuddies(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/buddies', S.buddies, (c) => l.assignBuddy(c.actor, c.ws, parse(s.buddyBody, c.body)), 201);
    this.write('patch', '/buddies/:id', S.buddies, (c) => l.updateBuddy(c.actor, c.ws, c.id(), parse(s.buddyPatch, c.body)));
    this.read('/buddies/:id/checkins', S.buddies, (c) => l.checkins(c.actor, c.ws, c.id()));
    this.write('post', '/buddies/:id/checkins', S.buddies, (c) => l.addCheckin(c.actor, c.ws, c.id(), parse(s.checkinBody, c.body)), 201);

    this.read('/exit-interviews', S.exitInterviews, (c) => l.listExitInterviews(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/exit-interviews', S.exitInterviews, (c) => l.scheduleExitInterview(c.actor, c.ws, parse(s.exitInterviewBody, c.body)), 201);
    this.write('post', '/exit-interviews/:id/complete', S.exitInterviews, (c) =>
      l.completeExitInterview(c.actor, c.ws, c.id(), parse(s.exitInterviewComplete, c.body)),
    );
    this.write('post', '/exit-interviews/:id/decline', S.exitInterviews, (c) => l.declineExitInterview(c.actor, c.ws, c.id()));

    this.read('/settlements', S.settlements, (c) => l.listSettlements(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/settlements', S.settlements, (c) => l.draftSettlement(c.actor, c.ws, parse(s.settlementBody, c.body)), 201);
    this.read('/settlements/:id', S.settlements, (c) => l.getSettlement(c.actor, c.ws, c.id()));
    this.write('put', '/settlements/:id', S.settlements, (c) => l.updateSettlement(c.actor, c.ws, c.id(), parse(s.settlementPatch, c.body)));
    this.write('post', '/settlements/:id/recompute', S.settlements, (c) => l.recomputeSettlement(c.actor, c.ws, c.id()));
    for (const [action, to] of [
      ['submit', 'submitted'],
      ['approve', 'approved'],
      ['pay', 'paid'],
      ['cancel', 'cancelled'],
    ] as const) {
      this.write('post', `/settlements/:id/${action}`, S.settlements, (c) => l.transitionSettlement(c.actor, c.ws, c.id(), to, parse(s.reviewBody, c.body).note));
    }
    this.write('post', '/settlements/:id/reject', S.settlements, (c) => l.transitionSettlement(c.actor, c.ws, c.id(), 'rejected', parse(s.rejectBody, c.body).reason));

    this.write('put', '/workflow-links/template-tasks/:id', 'people.onboarding', (c) => l.linkTemplateTask(c.actor, c.ws, c.id(), parse(s.taskLinkBody, c.body)));
    this.write('put', '/workflow-links/tasks/:id', 'people.onboarding', (c) => l.linkTask(c.actor, c.ws, c.id(), parse(s.taskLinkBody, c.body)));
  }

  private growth() {
    const { growth: g } = this.svc;
    const S = HR_SLUGS;
    this.read('/one-on-ones', S.oneOnOnes, (c) => g.listOneOnOnes(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/one-on-ones', S.oneOnOnes, (c) => g.scheduleOneOnOne(c.actor, c.ws, parse(s.oneOnOneBody, c.body)), 201);
    this.write('patch', '/one-on-ones/:id', S.oneOnOnes, (c) => g.updateOneOnOne(c.actor, c.ws, c.id(), parse(s.oneOnOnePatch, c.body)));

    this.read('/recognition', S.recognition, (c) => g.recognitionFeed(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/recognition', S.recognition, (c) => g.recognize(c.actor, c.ws, parse(s.recognitionBody, c.body)), 201);
    this.write('post', '/recognition/:id/cheer', S.recognition, (c) => g.toggleCheer(c.actor, c.ws, c.id()));
    this.write('delete', '/recognition/:id', S.recognition, async (c) => {
      await g.removeRecognition(c.actor, c.ws, c.id());
    });

    this.read('/skills', S.skills, (c) => g.skills(c.actor, c.ws));
    this.read('/skills/matrix', S.skills, (c) => g.matrix(c.actor, c.ws, parse(s.matrixQuery, c.query)));
    this.write('post', '/skills', S.skills, (c) => g.createSkill(c.actor, c.ws, parse(s.skillBody, c.body)), 201);
    this.write('post', '/skills/requirements', S.skills, (c) => g.setRequirement(c.actor, c.ws, parse(s.requirementBody, c.body)));
    this.write('delete', '/skills/requirements/:id', S.skills, async (c) => {
      await g.removeRequirement(c.actor, c.ws, c.id());
    });
    this.write('delete', '/skills/:id', S.skills, async (c) => {
      await g.deleteSkill(c.actor, c.ws, c.id());
    });
    this.read('/employees/:employeeId/skills', S.skills, (c) => g.getEmployeeSkills(c.actor, c.ws, c.id('employeeId')));
    this.write('put', '/employees/:employeeId/skills', S.skills, (c) =>
      g.setEmployeeSkill(c.actor, c.ws, selfOrId(c.req, 'employeeId'), parse(s.employeeSkillBody, c.body)),
    );
    this.write('delete', '/employees/:employeeId/skills/:skillId', S.skills, async (c) => {
      await g.removeEmployeeSkill(c.actor, c.ws, selfOrId(c.req, 'employeeId'), c.id('skillId'));
    });

    this.read('/succession', S.succession, (c) => g.listPlans(c.actor, c.ws));
    this.write('post', '/succession', S.succession, (c) => g.savePlan(c.actor, c.ws, null, parse(s.successionBody, c.body)), 201);
    this.write('patch', '/succession/:id', S.succession, (c) => g.savePlan(c.actor, c.ws, c.id(), parse(s.successionPatch, c.body)));
    this.read('/succession/:id/suggestions', S.succession, (c) => g.suggestions(c.actor, c.ws, c.id()));
    this.write('post', '/succession/:id/candidates', S.succession, (c) => g.addCandidate(c.actor, c.ws, c.id(), parse(s.candidateBody, c.body)));
    this.write('delete', '/succession/:id/candidates/:employeeId', S.succession, async (c) => {
      await g.removeCandidate(c.actor, c.ws, c.id(), c.id('employeeId'));
    });

    this.read('/assignment-rules', S.assignments, (c) => g.listRules(c.actor, c.ws));
    this.write('post', '/assignment-rules', S.assignments, (c) => g.saveRule(c.actor, c.ws, null, parse(s.ruleBody, c.body)), 201);
    this.write('patch', '/assignment-rules/:id', S.assignments, (c) => g.saveRule(c.actor, c.ws, c.id(), parse(s.rulePatch, c.body)));
    this.write('post', '/assignment-rules/:id/run', S.assignments, (c) => g.runRule(c.actor, c.ws, c.id()));
    this.read('/assignments/mine', 'people.ess', (c) => g.myAssignments(c.actor, c.ws));
  }

  private relations() {
    const { relations: r } = this.svc;
    const S = HR_SLUGS;
    this.read('/cases', S.cases, (c) => r.listCases(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/cases', S.cases, (c) => r.openCase(c.actor, c.ws, parse(s.caseBody, c.body)), 201);
    this.read('/cases/:id', S.cases, (c) => r.getCase(c.actor, c.ws, c.id()));
    this.write('patch', '/cases/:id', S.cases, (c) => r.updateCase(c.actor, c.ws, c.id(), parse(s.casePatch, c.body)));
    this.write('post', '/cases/:id/notes', S.cases, (c) => r.addCaseNote(c.actor, c.ws, c.id(), parse(s.caseNoteBody, c.body)), 201);

    this.read('/letter-templates', S.letters, (c) => r.listTemplates(c.actor, c.ws));
    this.write('post', '/letter-templates', S.letters, (c) => r.saveTemplate(c.actor, c.ws, null, parse(s.letterTemplateBody, c.body)), 201);
    this.write('post', '/letter-templates/defaults', S.letters, (c) => r.installDefaultTemplates(c.actor, c.ws));
    this.write('patch', '/letter-templates/:id', S.letters, (c) => r.saveTemplate(c.actor, c.ws, c.id(), parse(s.letterTemplatePatch, c.body)));
    this.read('/letters', S.letters, (c) => r.listLetters(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/letters/preview', S.letters, (c) => r.previewLetter(c.actor, c.ws, parse(s.issueLetterBody, c.body)));
    this.write('post', '/letters', S.letters, (c) => r.issueLetter(c.actor, c.ws, parse(s.issueLetterBody, c.body)), 201);
    this.write('post', '/letters/:id/revoke', S.letters, async (c) => {
      await r.revokeLetter(c.actor, c.ws, c.id());
    });
    this.write('post', '/compliance/scan-documents', 'people.compliance-home', (c) => r.scanExpiringDocuments(c.actor, c.ws, parse(s.expiryScanBody, c.body)));
  }

  private pay() {
    const { pay: p } = this.svc;
    const S = HR_SLUGS;
    this.read('/loans', S.loans, (c) => p.listLoans(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/loans', S.loans, (c) => p.requestLoan(c.actor, c.ws, parse(s.loanBody, c.body)), 201);
    this.write('post', '/loans/collect', S.loans, (c) => p.collect(c.actor, c.ws, parse(s.collectBody, c.body)));
    this.read('/loans/:id', S.loans, (c) => p.getLoan(c.actor, c.ws, c.id()));
    this.write('post', '/loans/:id/approve', S.loans, (c) => p.approveLoan(c.actor, c.ws, c.id(), parse(s.loanApproveBody, c.body)));
    this.write('post', '/loans/:id/reject', S.loans, (c) => p.rejectLoan(c.actor, c.ws, c.id(), parse(s.rejectBody, c.body).reason));
    this.write('post', '/loans/:id/cancel', S.loans, (c) => p.cancelLoan(c.actor, c.ws, c.id()));

    this.read('/pay-grades', S.payGrades, (c) => p.listGrades(c.actor, c.ws));
    this.read('/pay-grades/compa-ratio', S.payGrades, (c) => p.compaRatio(c.actor, c.ws));
    this.write('post', '/pay-grades', S.payGrades, (c) => p.saveGrade(c.actor, c.ws, null, parse(s.payGradeBody, c.body)), 201);
    this.write('put', '/pay-grades/designations', S.payGrades, (c) => p.mapDesignation(c.actor, c.ws, parse(s.gradeMapBody, c.body)));
    this.write('put', '/pay-grades/:id', S.payGrades, (c) => p.saveGrade(c.actor, c.ws, c.id(), parse(s.payGradeBody, c.body)));
    this.write('delete', '/pay-grades/:id', S.payGrades, async (c) => {
      await p.deleteGrade(c.actor, c.ws, c.id());
    });

    this.read('/travel', S.travel, (c) => p.listTravel(c.actor, c.ws, parse(s.listQuery, c.query)));
    this.write('post', '/travel', S.travel, (c) => p.requestTravel(c.actor, c.ws, parse(s.travelBody, c.body)), 201);
    this.write('post', '/travel/:id/approve', S.travel, (c) => p.decideTravel(c.actor, c.ws, c.id(), true, parse(s.reviewBody, c.body).note));
    this.write('post', '/travel/:id/reject', S.travel, (c) => p.decideTravel(c.actor, c.ws, c.id(), false, parse(s.rejectBody, c.body).reason));
    this.write('post', '/travel/:id/cancel', S.travel, (c) => p.cancelTravel(c.actor, c.ws, c.id()));
    this.write('post', '/travel/:id/complete', S.travel, (c) => p.completeTravel(c.actor, c.ws, c.id(), parse(s.travelCompleteBody, c.body)));

    this.read('/payslips/mine', S.payslips, (c) => p.payslips(c.actor, c.ws, 'me'));
    this.read('/payslips/employee/:employeeId', S.payslips, (c) => p.payslips(c.actor, c.ws, c.id('employeeId')));
    this.read('/payslips/:id', S.payslips, (c) => p.payslip(c.actor, c.ws, c.id()));
  }

  private analytics() {
    const { analytics: a } = this.svc;
    const S = HR_SLUGS;
    this.read('/analytics/workforce', S.workforce, (c) => a.workforce(c.actor, c.ws, parse(s.analyticsQuery, c.query)));
    this.read('/analytics/span-of-control', S.workforce, (c) => a.spanOfControl(c.actor, c.ws));
    this.read('/headcount-budgets', S.budgets, (c) => a.budgets(c.actor, c.ws, parse(s.budgetQuery, c.query)));
    this.write('put', '/headcount-budgets', S.budgets, (c) => a.saveBudget(c.actor, c.ws, parse(s.budgetBody, c.body)));
    this.write('delete', '/headcount-budgets/:id', S.budgets, async (c) => {
      await a.deleteBudget(c.actor, c.ws, c.id());
    });
  }
}
