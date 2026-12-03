import type { FiregoatApi, FiregoatFriction, FiregoatFrictionBoard, FiregoatFrictionDetail, FiregoatInsight, FiregoatRun, FiregoatFeedback } from './types.ts';

/** An in-memory Firegoat that honors the list endpoints' ordering, cursor and limit rules. */
export class FakeFiregoat implements FiregoatApi {
  runs: FiregoatRun[] = [];
  insights: FiregoatInsight[] = [];
  /** All-time friction items. The 7-day board is derived from their hits. */
  friction: FakeFriction[] = [];
  feedback: FiregoatFeedback[] = [];
  now = new Date('2026-12-02T12:00:00.000Z');
  calls: string[] = [];
  failing = new Set<'runs' | 'insights' | 'friction' | 'feedback'>();

  async listCompletedRuns({ completedSince, limit }: { completedSince: string; limit: number }): Promise<FiregoatRun[]> {
    this.calls.push(`runs:${completedSince}:${limit}`);
    if (this.failing.has('runs')) throw new Error('runs unavailable');
    return this.runs
      .filter(run => run.completedAt !== null && run.completedAt >= completedSince)
      .sort((a, b) => a.completedAt!.localeCompare(b.completedAt!) || a.runId.localeCompare(b.runId))
      .slice(0, limit)
      .map(run => structuredClone(run));
  }

  async listInsights({ updatedSince, limit }: { updatedSince: string; limit: number }): Promise<FiregoatInsight[]> {
    this.calls.push(`insights:${updatedSince}:${limit}`);
    if (this.failing.has('insights')) throw new Error('insights unavailable');
    return this.insights
      .filter(insight => insight.updatedAt >= updatedSince)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id))
      .slice(0, limit)
      .map(insight => structuredClone(insight));
  }

  async listFriction({ period }: { period?: '7d' }): Promise<FiregoatFrictionBoard> {
    this.calls.push(`friction:${period ?? 'all'}`);
    if (this.failing.has('friction')) throw new Error('friction unavailable');
    if (!period) return { cards: this.friction.map(card => listed(card, card.hits)) };

    const from = new Date(this.now.getTime() - 7 * 24 * 60 * 60_000).toISOString();
    const cards: FiregoatFriction[] = [];
    for (const card of this.friction) {
      const hits = card.hits.filter(hit => hit.date >= from);
      if (hits.length === 0) continue;
      const dates = hits.map(hit => hit.date).sort();
      cards.push(listed({ ...card, firstSeen: dates[0]!, lastSeen: dates[dates.length - 1]! }, hits));
    }
    return { cards };
  }

  async listFeedback({ limit, offset }: { limit: number; offset: number }): Promise<FiregoatFeedback[]> {
    this.calls.push(`feedback:${offset}:${limit}`);
    if (this.failing.has('feedback')) throw new Error('feedback unavailable');
    return [...this.feedback]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))
      .slice(offset, offset + limit)
      .map(item => structuredClone(item));
  }

  async getReport(slug: string): Promise<unknown> {
    const found = this.runs.find(run => run.report?.slug === slug);
    if (!found) throw new Error(`Firegoat GET /reports/${slug} failed with 404`);
    return structuredClone(found.report);
  }

  async getFriction(frictionId: string): Promise<FiregoatFrictionDetail> {
    this.calls.push(`friction-item:${frictionId}`);
    const found = this.friction.find(card => card.id === frictionId);
    if (!found) throw new Error(`Firegoat GET /friction/${frictionId} failed with 404`);
    const { runsHit: _, ...item } = found;
    return structuredClone({ item });
  }

  at(offsetMinutes: number): string {
    return new Date(this.now.getTime() + offsetMinutes * 60_000).toISOString();
  }

  advance(minutes: number): Date {
    this.now = new Date(this.now.getTime() + minutes * 60_000);
    return this.now;
  }
}

/** A friction item with its hits, which Firegoat only returns for one item at a time. */
export type FakeFriction = FiregoatFriction & FiregoatFrictionDetail['item'];

/** A card as the board lists it: no hits, only how many runs hit it. */
function listed(card: FakeFriction, hits: FakeFriction['hits']): FiregoatFriction {
  const { hits: _, ...rest } = card;
  return structuredClone({ ...rest, runsHit: new Set(hits.map(hit => hit.slug)).size });
}

export const PROMPT = { id: 'prompt-1', title: 'Getting Started', domain: 'mastra.ai' };

export function run(runId: string, completedAt: string, overrides: Partial<FiregoatRun> = {}): FiregoatRun {
  return {
    runId,
    status: 'completed',
    outcome: 'succeeded',
    reportSlug: `report-${runId}`,
    completedAt,
    failureReason: null,
    retriedAs: null,
    runUrl: `https://firegoat.ai/evals/mastra.ai/runs/${runId}`,
    harness: 'claude-code',
    model: 'claude-haiku-4-5-20251001',
    triggerType: 'manual',
    prompt: { ...PROMPT, parentPromptId: null },
    report: {
      slug: `report-${runId}`,
      url: `https://firegoat.ai/evals/mastra.ai/report-${runId}`,
      status: 'published',
      nullNotice: null,
      reward: { count: { passed: 8, total: 8 } },
      metrics: { time: '3m 12s', cost: '$0.41', errors: 0 },
    },
    ...overrides,
  };
}

export function insight(id: string, createdAt: string, overrides: Partial<FiregoatInsight> = {}): FiregoatInsight {
  return {
    id,
    title: `Insight ${id}`,
    content: 'Document the required env var.',
    effort: 'low',
    estimatedImpact: 'Saves a retry per run',
    status: 'open',
    sourceRunSlug: 'report-a',
    sourcePrompt: PROMPT,
    createdAt,
    updatedAt: createdAt,
    duplicateOf: null,
    regressionOf: null,
    frictionIds: [],
    ...overrides,
  };
}

export function friction(id: string, hitDates: string[], overrides: Partial<FakeFriction> = {}): FakeFriction {
  const dates = [...hitDates].sort();
  return {
    id,
    title: `Friction ${id}`,
    severity: 'major',
    cause: 'provider',
    status: 'open',
    prompts: [PROMPT],
    firstSeen: dates[0]!,
    lastSeen: dates[dates.length - 1]!,
    runsHit: dates.length,
    hits: dates.map((date, index) => ({ slug: `report-${id}-${index}`, date, prompt: PROMPT, model: null, harness: null })),
    ...overrides,
  };
}

/** Record another run hitting an existing all-time friction item. */
export function hit(card: FakeFriction, date: string): void {
  card.hits.push({ slug: `report-${card.id}-${card.hits.length}`, date, prompt: PROMPT, model: null, harness: null });
  card.lastSeen = date;
  card.runsHit = card.hits.length;
}

export function feedback(id: string, createdAt: string, overrides: Partial<FiregoatFeedback> = {}): FiregoatFeedback {
  return {
    id,
    title: `Feedback ${id}`,
    body: 'The docs page for structured output 404s.',
    meta: { agent: 'claude-code', model: 'claude-haiku-4-5-20251001', feedbackType: 'bug' },
    status: 'open',
    createdAt,
    ...overrides,
  };
}
