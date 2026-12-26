import { describe, expect, it } from 'vitest';

import { featureForApiPath, featureForNavSlug, lockedFeature, planAllows } from '../src/billing/plan-features.js';

describe('plan features', () => {
  it('keeps core Work and CRM screens on Starter and opens the rest on Growth', () => {
    expect(lockedFeature('starter', featureForNavSlug('work.projects'))).toBeNull();
    expect(lockedFeature('starter', featureForNavSlug('work.gantt'))?.minPlan).toBe('growth');
    expect(lockedFeature('starter', featureForNavSlug('crm.overview.home'))).toBeNull();
    expect(lockedFeature('starter', featureForNavSlug('crm.revenue.quotes'))?.label).toBe('Quotes');
    expect(lockedFeature('growth', featureForNavSlug('work.gantt'))).toBeNull();
    expect(lockedFeature('growth', featureForNavSlug('crm.analytics.sales'))?.minPlan).toBe('scale');
    expect(planAllows('scale', 'growth')).toBe(true);
  });

  it('keeps Growth People and Sales cores open and locks Scale screens', () => {
    expect(lockedFeature('growth', featureForNavSlug('people.employees'))).toBeNull();
    expect(lockedFeature('growth', featureForNavSlug('people.payroll'))?.minPlan).toBe('scale');
    expect(lockedFeature('growth', featureForNavSlug('sales.orders'))).toBeNull();
    expect(lockedFeature('growth', featureForNavSlug('sales.deliveries'))?.minPlan).toBe('scale');
    expect(lockedFeature('growth', featureForNavSlug('insights.dashboards'))).toBeNull();
    expect(lockedFeature('growth', featureForNavSlug('insights.goals'))?.minPlan).toBe('scale');
    expect(lockedFeature('scale', featureForNavSlug('people.payroll'))).toBeNull();
  });

  it('blocks dedicated APIs without closing shared file and timesheet calls', () => {
    const workspace = '11111111-1111-1111-1111-111111111111';
    expect(lockedFeature('starter', featureForApiPath(`/api/v1/workspaces/${workspace}/sprints`))?.label).toBe('Sprints');
    expect(lockedFeature('starter', featureForApiPath(`/api/v1/workspaces/${workspace}/crm/quotes`))?.label).toBe('Quotes');
    expect(featureForApiPath(`/api/v1/workspaces/${workspace}/files`)).toBeNull();
    expect(featureForApiPath(`/api/v1/workspaces/${workspace}/people/timesheets`)).toBeNull();
    expect(lockedFeature('growth', featureForApiPath(`/api/v1/workspaces/${workspace}/people/payroll`))?.label).toBe('Payroll');
    expect(lockedFeature('growth', featureForApiPath(`/api/v1/workspaces/${workspace}/sales/deliveries`))?.label).toBe('Deliveries');
    expect(lockedFeature('enterprise', featureForApiPath(`/api/v1/workspaces/${workspace}/sprints`))).toBeNull();
  });
});
