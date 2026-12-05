import { Router } from 'express';

import type {
  FeedbackController,
  GoalController,
  ReviewController,
} from '../../controllers/people/extended/performance.controller.js';
import type { RequirePermissionFactory } from '../../middleware/require-permission.middleware.js';
import { AccessLevel } from '../../rbac/access-level.js';
import {
  FEEDBACK_SLUG,
  GOALS_SLUG,
  REVIEWS_SLUG,
} from '../../services/people/extended/performance.service.js';

/** Reviews, goals and feedback under `/people`. */
export class PerformanceRoutes {
  readonly router: Router;

  constructor(reviews: ReviewController, goals: GoalController, feedback: FeedbackController, permit: RequirePermissionFactory) {
    this.router = Router({ mergeParams: true });
    const r = this.router;

    const reviewRead = permit.require(REVIEWS_SLUG, AccessLevel.READ).handler;
    const reviewHr = permit.require(REVIEWS_SLUG, AccessLevel.UPDATE).handler;
    r.get('/reviews/overview', reviewRead, reviews.overview);
    r.get('/reviews/analytics', reviewRead, reviews.analytics);
    r.get('/reviews/export', reviewRead, reviews.export);
    r.get('/reviews', reviewRead, reviews.list);
    r.post('/reviews', reviewRead, reviews.create);
    r.get('/reviews/:reviewId', reviewRead, reviews.get);
    r.patch('/reviews/:reviewId', reviewRead, reviews.update);
    r.post('/reviews/:reviewId/submit', reviewRead, reviews.submit);
    r.post('/reviews/:reviewId/approve', reviewRead, reviews.approve);
    r.post('/reviews/:reviewId/reject', reviewRead, reviews.reject);
    r.post('/reviews/:reviewId/cancel', reviewRead, reviews.cancel);
    r.delete('/reviews/:reviewId', reviewHr, reviews.remove);

    const goalRead = permit.require(GOALS_SLUG, AccessLevel.READ).handler;
    const goalHr = permit.require(GOALS_SLUG, AccessLevel.UPDATE).handler;
    r.get('/goals/overview', goalRead, goals.overview);
    r.get('/goals/analytics', goalRead, goals.analytics);
    r.get('/goals/export', goalRead, goals.export);
    r.get('/goals', goalRead, goals.list);
    r.post('/goals', goalRead, goals.create);
    r.get('/goals/:goalId', goalRead, goals.get);
    r.patch('/goals/:goalId', goalRead, goals.update);
    r.delete('/goals/:goalId', goalHr, goals.remove);

    const fbRead = permit.require(FEEDBACK_SLUG, AccessLevel.READ).handler;
    const fbHr = permit.require(FEEDBACK_SLUG, AccessLevel.UPDATE).handler;
    r.get('/feedback/overview', fbRead, feedback.overview);
    r.get('/feedback/analytics', fbRead, feedback.analytics);
    r.get('/feedback/export', fbRead, feedback.export);
    r.get('/feedback', fbRead, feedback.list);
    r.post('/feedback', fbRead, feedback.create);
    r.get('/feedback/:feedbackId', fbRead, feedback.get);
    r.delete('/feedback/:feedbackId', fbHr, feedback.remove);
  }
}
