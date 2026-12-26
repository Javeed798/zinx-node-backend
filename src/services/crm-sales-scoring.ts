import type { DealSignalRow, LeadSignalRow } from '../repositories/crm-sales.repository.js';

export type Signal = { label: string; impact: number; detail: string };

export type DealHealth = {
  score: number;
  grade: 'healthy' | 'at_risk' | 'critical';
  signals: Signal[];
  nextBestAction: { title: string; kind: 'call' | 'email' | 'meeting' | 'task'; reason: string };
  daysInStage: number;
  daysSinceActivity: number | null;
};

export type LeadScore = {
  score: number;
  grade: 'hot' | 'warm' | 'cold';
  factors: Signal[];
  nextBestAction: { title: string; kind: 'call' | 'email' | 'task'; reason: string };
};

const DAY_MS = 86_400_000;

function daysBetween(from: string | null, now: Date): number | null {
  if (!from) return null;
  const ms = now.getTime() - new Date(from).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / DAY_MS)) : null;
}

function clamp(n: number, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

/**
 * Relationship / deal health in the spirit of Dynamics 365 "deal insights":
 * engagement recency, stage aging, close-date hygiene and buying signals.
 */
export function scoreDeal(deal: DealSignalRow, now = new Date()): DealHealth {
  const signals: Signal[] = [];
  let score = 70;

  const sinceActivity = daysBetween(deal.lastActivityAt, now);
  if (sinceActivity === null) {
    signals.push({ label: 'No engagement logged', impact: -20, detail: 'No calls, emails or meetings recorded yet.' });
    score -= 20;
  } else if (sinceActivity > 21) {
    signals.push({ label: 'Gone quiet', impact: -20, detail: `Last engagement ${sinceActivity} days ago.` });
    score -= 20;
  } else if (sinceActivity > 10) {
    signals.push({ label: 'Engagement slowing', impact: -10, detail: `Last engagement ${sinceActivity} days ago.` });
    score -= 10;
  } else {
    signals.push({ label: 'Recently engaged', impact: 10, detail: `Last engagement ${sinceActivity} day(s) ago.` });
    score += 10;
  }

  if (deal.completedActivities30d >= 4) {
    signals.push({ label: 'High activity', impact: 8, detail: `${deal.completedActivities30d} activities in the last 30 days.` });
    score += 8;
  }

  const daysInStage = daysBetween(deal.stageEnteredAt, now) ?? 0;
  if (daysInStage > 45) {
    signals.push({ label: 'Stuck in stage', impact: -15, detail: `${daysInStage} days in ${deal.stageName}.` });
    score -= 15;
  } else if (daysInStage > 21) {
    signals.push({ label: 'Stage aging', impact: -7, detail: `${daysInStage} days in ${deal.stageName}.` });
    score -= 7;
  }

  if (!deal.expectedCloseDate) {
    signals.push({ label: 'No close date', impact: -10, detail: 'Set an estimated close date to forecast this deal.' });
    score -= 10;
  } else {
    const daysToClose = Math.floor((new Date(`${deal.expectedCloseDate}T00:00:00`).getTime() - now.getTime()) / DAY_MS);
    if (daysToClose < 0) {
      signals.push({ label: 'Close date passed', impact: -15, detail: `Expected close was ${-daysToClose} day(s) ago.` });
      score -= 15;
    } else if (daysToClose <= 14 && deal.probability < 50) {
      signals.push({
        label: 'Closing soon, early stage',
        impact: -8,
        detail: `Closes in ${daysToClose} day(s) but only ${deal.probability}% likely.`,
      });
      score -= 8;
    }
  }

  if (deal.overdueActivities > 0) {
    signals.push({ label: 'Overdue follow-ups', impact: -8, detail: `${deal.overdueActivities} open activity(ies) past due.` });
    score -= 8;
  }
  if (deal.openActivities === 0) {
    signals.push({ label: 'No next activity', impact: -6, detail: 'Nothing scheduled on this deal.' });
    score -= 6;
  }
  if (deal.closeDatePushes >= 2) {
    const impact = deal.closeDatePushes >= 3 ? -12 : -7;
    signals.push({ label: 'Close date slipping', impact, detail: `Pushed out ${deal.closeDatePushes} times.` });
    score += impact;
  }

  if (deal.stakeholders === 0) {
    if (!deal.contactId) {
      signals.push({ label: 'No stakeholder', impact: -8, detail: 'Nobody from the buying side is on this deal.' });
      score -= 8;
    } else if (deal.stageOrder >= 2) {
      signals.push({ label: 'Single-threaded', impact: -6, detail: 'Only one contact; map the buying committee.' });
      score -= 6;
    }
  } else {
    if (deal.stakeholders >= 3) {
      signals.push({ label: 'Multi-threaded', impact: 6, detail: `${deal.stakeholders} stakeholders mapped.` });
      score += 6;
    } else if (deal.stakeholders === 1) {
      signals.push({ label: 'Single-threaded', impact: -6, detail: 'Only one stakeholder mapped.' });
      score -= 6;
    }
    if (deal.champions > 0) {
      signals.push({ label: 'Champion identified', impact: 8, detail: 'An internal advocate is backing this deal.' });
      score += 8;
    } else if (deal.probability >= 40) {
      signals.push({ label: 'No champion', impact: -6, detail: 'Late-stage deal without an internal advocate.' });
      score -= 6;
    }
    if (deal.deciders === 0 && deal.probability >= 40) {
      signals.push({ label: 'Decision maker unknown', impact: -8, detail: 'No decision maker or economic buyer mapped.' });
      score -= 8;
    }
    if (deal.blockers > 0) {
      signals.push({ label: 'Blocker present', impact: -10, detail: `${deal.blockers} stakeholder(s) opposed or negative.` });
      score -= 10;
    }
  }
  if (deal.quoteStatus === 'accepted') {
    signals.push({ label: 'Quote accepted', impact: 15, detail: 'The customer accepted a quote.' });
    score += 15;
  } else if (deal.quoteStatus === 'sent') {
    signals.push({ label: 'Quote out', impact: 6, detail: 'A quote is with the customer.' });
    score += 6;
  } else if (deal.quoteStatus === 'rejected') {
    signals.push({ label: 'Quote rejected', impact: -10, detail: 'Latest quote was rejected.' });
    score -= 10;
  }
  if (deal.forecastCategory === 'commit') {
    signals.push({ label: 'Committed', impact: 5, detail: 'Owner committed this deal in the forecast.' });
    score += 5;
  }

  const final = clamp(score);
  const grade = final >= 65 ? 'healthy' : final >= 40 ? 'at_risk' : 'critical';
  return {
    score: final,
    grade,
    signals: signals.sort((a, b) => a.impact - b.impact),
    nextBestAction: dealNextAction(deal, sinceActivity, daysInStage),
    daysInStage,
    daysSinceActivity: sinceActivity,
  };
}

function dealNextAction(
  deal: DealSignalRow,
  sinceActivity: number | null,
  daysInStage: number,
): DealHealth['nextBestAction'] {
  if (deal.expectedCloseDate && new Date(`${deal.expectedCloseDate}T23:59:59`) < new Date()) {
    return { title: 'Confirm timeline and update close date', kind: 'call', reason: 'The expected close date has passed.' };
  }
  if (deal.overdueActivities > 0) {
    return { title: 'Clear overdue follow-ups', kind: 'task', reason: 'Open activities are past due.' };
  }
  if (sinceActivity === null || sinceActivity > 10) {
    return { title: `Re-engage ${deal.companyName ?? 'the customer'}`, kind: 'call', reason: 'No recent engagement.' };
  }
  if (deal.quoteStatus === 'sent') {
    return { title: 'Follow up on the sent quote', kind: 'email', reason: 'A quote is awaiting a decision.' };
  }
  if (!deal.quoteStatus && deal.probability >= 50) {
    return { title: 'Prepare and send a quote', kind: 'task', reason: 'Deal is late-stage with no quote.' };
  }
  if (daysInStage > 21) {
    return { title: 'Book a meeting to advance the stage', kind: 'meeting', reason: `Deal has been in ${deal.stageName} for ${daysInStage} days.` };
  }
  if (deal.blockers > 0) {
    return { title: 'Address the blocker’s concerns', kind: 'meeting', reason: 'A stakeholder is opposed to this deal.' };
  }
  if (!deal.contactId && deal.stakeholders === 0) {
    return { title: 'Identify the decision maker', kind: 'task', reason: 'No stakeholder linked.' };
  }
  if (deal.probability >= 40 && deal.stakeholders > 0 && deal.deciders === 0) {
    return { title: 'Get access to the decision maker', kind: 'meeting', reason: 'No decision maker mapped on a late-stage deal.' };
  }
  if (deal.closeDatePushes >= 2) {
    return { title: 'Re-qualify timeline and compelling event', kind: 'call', reason: `Close date pushed ${deal.closeDatePushes} times.` };
  }
  return { title: deal.nextStep?.trim() || 'Schedule the next touchpoint', kind: 'email', reason: 'Keep momentum.' };
}

const SENIOR_TITLE = /\b(ceo|cto|cfo|coo|cmo|cio|chief|founder|co-founder|owner|president|vp|vice president|head|director|partner|md|managing)\b/i;
const MID_TITLE = /\b(manager|lead|principal|senior|sr\.?|architect|consultant)\b/i;
const FREE_MAIL = /@(gmail|yahoo|hotmail|outlook|icloud|aol|proton|live)\./i;

/** Transparent, rules-based lead score (0–100) with explainable factors. */
export function scoreLead(lead: LeadSignalRow, now = new Date()): LeadScore {
  const factors: Signal[] = [];
  const add = (label: string, impact: number, detail: string) => {
    if (impact !== 0) factors.push({ label, impact, detail });
  };

  if (lead.email) {
    if (FREE_MAIL.test(lead.email)) add('Personal email', 4, 'Reachable, but not a business domain.');
    else add('Business email', 12, 'Corporate email domain.');
  } else add('No email', -5, 'No email address captured.');
  if (lead.phone) add('Phone captured', 8, 'Direct line available.');

  if (lead.jobTitle && SENIOR_TITLE.test(lead.jobTitle)) add('Decision maker', 20, lead.jobTitle);
  else if (lead.jobTitle && MID_TITLE.test(lead.jobTitle)) add('Influencer', 10, lead.jobTitle);
  else if (lead.jobTitle) add('Job title known', 4, lead.jobTitle);

  if (lead.companyName) add('Company identified', 8, lead.companyName);
  if (lead.industry) add('Industry known', 4, lead.industry);

  const source = (lead.source ?? '').toLowerCase();
  if (/referr|partner/.test(source)) add('High-intent source', 15, lead.source ?? '');
  else if (/web|inbound|form|demo|contact/.test(source)) add('Inbound source', 10, lead.source ?? '');
  else if (/event|webinar|trade/.test(source)) add('Event source', 7, lead.source ?? '');
  else if (source) add('Outbound source', 3, lead.source ?? '');

  const engagement = Math.min(15, lead.activityCount * 5);
  if (engagement > 0) add('Engagement', engagement, `${lead.activityCount} activity(ies) logged.`);

  if (lead.status === 'qualified') add('Qualified', 15, 'Marked as qualified.');
  else if (lead.status === 'working' || lead.status === 'contacted') add('In conversation', 5, `Status: ${lead.status}.`);
  else if (lead.status === 'nurture') add('Nurture', -10, 'Not ready to buy.');
  else if (lead.status === 'unqualified') add('Unqualified', -30, 'Marked as unqualified.');

  const age = daysBetween(lead.createdAt, now) ?? 0;
  if (age <= 7) add('Fresh lead', 6, `Created ${age} day(s) ago.`);
  const lastTouch = daysBetween(lead.lastActivityAt ?? lead.lastContactedAt, now);
  if (lastTouch !== null && lastTouch > 30) add('Going cold', -10, `No touch for ${lastTouch} days.`);

  const score = clamp(10 + factors.reduce((sum, f) => sum + f.impact, 0));
  const grade = score >= 70 ? 'hot' : score >= 40 ? 'warm' : 'cold';

  let nextBestAction: LeadScore['nextBestAction'];
  if (lead.status === 'qualified') {
    nextBestAction = { title: 'Convert to an opportunity', kind: 'task', reason: 'Lead is qualified.' };
  } else if (lead.activityCount === 0) {
    nextBestAction = lead.phone
      ? { title: 'Place an intro call', kind: 'call', reason: 'No engagement yet and a phone number is on file.' }
      : { title: 'Send an intro email', kind: 'email', reason: 'No engagement yet.' };
  } else if (lastTouch !== null && lastTouch > 7) {
    nextBestAction = { title: 'Follow up', kind: 'email', reason: `Last touch ${lastTouch} days ago.` };
  } else {
    nextBestAction = { title: 'Qualify budget, authority, need and timing', kind: 'call', reason: 'Lead is engaged.' };
  }

  return { score, grade, factors: factors.sort((a, b) => b.impact - a.impact), nextBestAction };
}
