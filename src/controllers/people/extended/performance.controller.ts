import type { Request, Response } from 'express';

import { exportQuerySchema } from '../../../dtos/people/extended/common.schema.js';
import {
  createFeedbackBodySchema,
  createGoalBodySchema,
  createReviewBodySchema,
  feedbackListQuerySchema,
  goalListQuerySchema,
  reviewDecisionSchema,
  reviewListQuerySchema,
  updateGoalBodySchema,
  updateReviewBodySchema,
} from '../../../dtos/people/extended/performance.schema.js';
import { actorOf } from '../../../http/actor.js';
import { readPage } from '../../../http/page.js';
import type {
  FeedbackService,
  GoalService,
  ReviewService,
} from '../../../services/people/extended/performance.service.js';
import { BaseController } from '../../base.controller.js';
import { idParam, parse, workspaceParam } from '../leave-parse.js';

export class ReviewController extends BaseController {
  constructor(private readonly reviews: ReviewService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reviews.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.reviews.list(
        actorOf(req),
        workspaceParam(req),
        parse(reviewListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reviews.get(actorOf(req), workspaceParam(req), idParam(req, 'reviewId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.reviews.create(actorOf(req), workspaceParam(req), parse(createReviewBodySchema, req.body)),
    );
  };

  update = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.reviews.update(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'reviewId'),
        parse(updateReviewBodySchema, req.body),
      ),
    );
  };

  submit = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reviews.submit(actorOf(req), workspaceParam(req), idParam(req, 'reviewId')));
  };

  approve = async (req: Request, res: Response): Promise<void> => {
    parse(reviewDecisionSchema, req.body ?? {});
    this.ok(res, await this.reviews.approve(actorOf(req), workspaceParam(req), idParam(req, 'reviewId')));
  };

  reject = async (req: Request, res: Response): Promise<void> => {
    parse(reviewDecisionSchema, req.body ?? {});
    this.ok(res, await this.reviews.reject(actorOf(req), workspaceParam(req), idParam(req, 'reviewId')));
  };

  cancel = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reviews.cancel(actorOf(req), workspaceParam(req), idParam(req, 'reviewId')));
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.reviews.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.reviews.export(actorOf(req), workspaceParam(req), parse(exportQuerySchema, req.query)),
    );
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.reviews.remove(actorOf(req), workspaceParam(req), idParam(req, 'reviewId'));
    this.noContent(res);
  };
}

export class GoalController extends BaseController {
  constructor(private readonly goals: GoalService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.goals.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.goals.list(
        actorOf(req),
        workspaceParam(req),
        parse(goalListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.goals.get(actorOf(req), workspaceParam(req), idParam(req, 'goalId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.goals.create(actorOf(req), workspaceParam(req), parse(createGoalBodySchema, req.body)),
    );
  };

  update = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.goals.update(
        actorOf(req),
        workspaceParam(req),
        idParam(req, 'goalId'),
        parse(updateGoalBodySchema, req.body),
      ),
    );
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.goals.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.goals.export(actorOf(req), workspaceParam(req), parse(exportQuerySchema, req.query)));
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.goals.remove(actorOf(req), workspaceParam(req), idParam(req, 'goalId'));
    this.noContent(res);
  };
}

export class FeedbackController extends BaseController {
  constructor(private readonly feedback: FeedbackService) {
    super();
  }

  overview = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.feedback.overview(actorOf(req), workspaceParam(req)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    this.ok(
      res,
      await this.feedback.list(
        actorOf(req),
        workspaceParam(req),
        parse(feedbackListQuerySchema, req.query),
        readPage(req.query),
      ),
    );
  };

  get = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.feedback.get(actorOf(req), workspaceParam(req), idParam(req, 'feedbackId')));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    this.created(
      res,
      await this.feedback.create(actorOf(req), workspaceParam(req), parse(createFeedbackBodySchema, req.body)),
    );
  };

  analytics = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.feedback.analytics(actorOf(req), workspaceParam(req)));
  };

  export = async (req: Request, res: Response): Promise<void> => {
    this.ok(res, await this.feedback.export(actorOf(req), workspaceParam(req), parse(exportQuerySchema, req.query)));
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    await this.feedback.remove(actorOf(req), workspaceParam(req), idParam(req, 'feedbackId'));
    this.noContent(res);
  };
}
