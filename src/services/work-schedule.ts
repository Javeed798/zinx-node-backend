const DAY = 86_400_000;

export type ScheduleNode = {
  id: string;
  startOn: string | null;
  dueOn: string | null;
  dependsOn: string[];
};

export type CriticalPathRow = {
  id: string;
  durationDays: number;
  slackDays: number;
  critical: boolean;
};

export function durationDays(startOn: string | null, dueOn: string | null) {
  if (!startOn && !dueOn) return 1;
  const start = startOn ?? dueOn!;
  const due = dueOn ?? startOn!;
  return Math.max(1, Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY) + 1);
}

export function slipDays(currentDue: string | null, baselineDue: string | null) {
  if (!currentDue || !baselineDue) return 0;
  return Math.round((Date.parse(`${currentDue}T00:00:00Z`) - Date.parse(`${baselineDue}T00:00:00Z`)) / DAY);
}

export function plannedPercent(today: string, startOn: string | null, dueOn: string | null) {
  if (!startOn && !dueOn) return 0;
  const start = startOn ?? dueOn!;
  const due = dueOn ?? startOn!;
  if (today <= start) return 0;
  if (today >= due) return 100;
  const span = durationDays(start, due);
  const elapsed = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY) + 1;
  return Math.max(0, Math.min(100, Math.round((elapsed / span) * 100)));
}

export function criticalPath(nodes: ScheduleNode[]): Map<string, CriticalPathRow> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  for (const node of nodes) {
    preds.set(node.id, node.dependsOn.filter((id) => byId.has(id) && id !== node.id));
    succs.set(node.id, []);
  }
  for (const node of nodes) {
    for (const pred of preds.get(node.id) ?? []) {
      succs.get(pred)?.push(node.id);
    }
  }

  const indegree = new Map(nodes.map((node) => [node.id, (preds.get(node.id) ?? []).length]));
  const queue = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).map((node) => node.id);
  const order: string[] = [];
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const next of succs.get(id) ?? []) {
      const nextDegree = (indegree.get(next) ?? 1) - 1;
      indegree.set(next, nextDegree);
      if (nextDegree === 0) queue.push(next);
    }
  }
  for (const node of nodes) {
    if (!order.includes(node.id)) order.push(node.id);
  }

  const earliestFinish = new Map<string, number>();
  for (const id of order) {
    const node = byId.get(id)!;
    const duration = durationDays(node.startOn, node.dueOn);
    const start = Math.max(0, ...(preds.get(id) ?? []).map((pred) => earliestFinish.get(pred) ?? 0));
    earliestFinish.set(id, start + duration);
  }
  const projectFinish = Math.max(0, ...[...earliestFinish.values()]);
  const latestStart = new Map<string, number>();
  for (const id of [...order].reverse()) {
    const node = byId.get(id)!;
    const duration = durationDays(node.startOn, node.dueOn);
    const successors = succs.get(id) ?? [];
    const finish =
      successors.length === 0
        ? projectFinish
        : Math.min(...successors.map((next) => latestStart.get(next) ?? projectFinish));
    latestStart.set(id, finish - duration);
  }

  const result = new Map<string, CriticalPathRow>();
  for (const node of nodes) {
    const duration = durationDays(node.startOn, node.dueOn);
    const earliestStart = (earliestFinish.get(node.id) ?? duration) - duration;
    const slack = Math.max(0, (latestStart.get(node.id) ?? earliestStart) - earliestStart);
    result.set(node.id, { id: node.id, durationDays: duration, slackDays: slack, critical: slack === 0 });
  }
  return result;
}
