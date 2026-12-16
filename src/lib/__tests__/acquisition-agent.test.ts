import { describe, it, expect, vi, beforeEach } from 'vitest';
import { scoreLead, acquisitionAgent } from '@/lib/agents/acquisition-agent';
import type { WaitlistLead } from '@/lib/agents/acquisition-agent';
import type { AgentRunContext } from '@/lib/agents/types';

// ─── Shared mock state (vi.hoisted so it's available in vi.mock factories) ────
type WaitlistRow = {
  email: string;
  business_name: string | null;
  city: string | null;
  vertical: string;
  referrer: string | null;
  created_at: string;
};

const mockState = vi.hoisted(() => ({
  rows: [] as WaitlistRow[],
  emailAdd: vi.fn(),
}));

// DB mock: returns mockState.rows for SELECT queries; not an InMemoryConnection
// so fetchUncontactedLeads proceeds through the real query path.
vi.mock('@/lib/db/connection', () => {
  class InMemoryConnection {}
  class FakeDb {
    async query(sql: string) {
      if (sql.includes('FROM waitlist')) return { rows: mockState.rows };
      return { rows: [] };
    }
  }
  return { InMemoryConnection, db: new FakeDb() };
});

// Email queue mock: captures add() calls so live-mode tests can assert on them.
vi.mock('@/lib/jobs/registry', () => ({
  emailQueue: { add: mockState.emailAdd },
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────
const NOW_MS = Date.now();
const NOW_ISO = new Date(NOW_MS).toISOString();
// 35 days > 30-day maxAgeDays default → triggers the -0.15 age penalty
const AGED_ISO = new Date(NOW_MS - 35 * 86_400_000).toISOString();

function lead(overrides: Partial<WaitlistLead> = {}): WaitlistLead {
  return { email: 'test@example.com', vertical: 'other', createdAt: NOW_ISO, ...overrides };
}

function row(overrides: Partial<WaitlistRow> & { email: string }): WaitlistRow {
  return {
    business_name: null,
    city: null,
    vertical: 'other',
    referrer: null,
    created_at: NOW_ISO,
    ...overrides,
  };
}

const DEFAULT_CTX: AgentRunContext = {
  live: false,
  config: { threshold: 0.55, maxActionsPerRun: 25, custom: { maxAgeDays: 30 } },
  now: NOW_ISO,
};

// ─── scoreLead ────────────────────────────────────────────────────────────────
describe('scoreLead', () => {
  it('base score = 0.30 for a fresh anonymous signup in a non-ICP vertical', () => {
    const { confidence } = scoreLead(lead(), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.30, 5);
  });

  it('+0.30 for a referred lead → 0.60', () => {
    const { confidence, reasons } = scoreLead(lead({ referrer: 'partner-site' }), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.60, 5);
    expect(reasons).toContain('referred');
  });

  it('+0.20 for ICP vertical (coffee_shops) → 0.50', () => {
    const { confidence, reasons } = scoreLead(lead({ vertical: 'coffee_shops' }), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.50, 5);
    expect(reasons).toContain('ICP vertical');
  });

  it('+0.10 for a named business → 0.40', () => {
    const { confidence, reasons } = scoreLead(lead({ businessName: 'Acme Roasters' }), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.40, 5);
    expect(reasons).toContain('named business');
  });

  it('+0.05 for a known city → 0.35', () => {
    const { confidence, reasons } = scoreLead(lead({ city: 'Denver' }), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.35, 5);
    expect(reasons).toContain('city known');
  });

  it('-0.15 for an aged lead (> 30 days) → 0.15', () => {
    const { confidence, reasons } = scoreLead(lead({ createdAt: AGED_ISO }), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.15, 5);
    expect(reasons.some(r => r.startsWith('aged'))).toBe(true);
  });

  it('maximum realistic score: referred + ICP + named + city + fresh = 0.95', () => {
    const { confidence } = scoreLead(
      lead({ referrer: 'partner', vertical: 'coffee_shops', businessName: 'Brew House', city: 'Austin' }),
      NOW_MS,
      30,
    );
    expect(confidence).toBeCloseTo(0.95, 5);
  });

  it('maximum score with aging: 0.95 − 0.15 = 0.80', () => {
    const { confidence } = scoreLead(
      lead({ referrer: 'partner', vertical: 'coffee_shops', businessName: 'Brew House', city: 'Austin', createdAt: AGED_ISO }),
      NOW_MS,
      30,
    );
    expect(confidence).toBeCloseTo(0.80, 5);
  });

  it('whitespace-only referrer does not count', () => {
    const { confidence } = scoreLead(lead({ referrer: '   ' }), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.30, 5);
  });

  it('score is clamped to [0, 1]', () => {
    // Current max is 0.95; verify defensive clamp keeps values in range.
    const { confidence } = scoreLead(
      lead({ referrer: 'p', vertical: 'coffee_shops', businessName: 'B', city: 'C' }),
      NOW_MS,
      30,
    );
    expect(confidence).toBeGreaterThanOrEqual(0);
    expect(confidence).toBeLessThanOrEqual(1);
  });

  it('custom maxAgeDays is respected — a 25-day-old lead is not penalised when cutoff is 30', () => {
    const twentyFiveDaysAgo = new Date(NOW_MS - 25 * 86_400_000).toISOString();
    const { confidence } = scoreLead(lead({ createdAt: twentyFiveDaysAgo }), NOW_MS, 30);
    expect(confidence).toBeCloseTo(0.30, 5); // no age penalty
  });

  it('custom maxAgeDays is respected — same lead IS penalised when cutoff is 20', () => {
    const twentyFiveDaysAgo = new Date(NOW_MS - 25 * 86_400_000).toISOString();
    const { confidence } = scoreLead(lead({ createdAt: twentyFiveDaysAgo }), NOW_MS, 20);
    expect(confidence).toBeCloseTo(0.15, 5); // age penalty applies
  });
});

// ─── threshold gate ───────────────────────────────────────────────────────────
describe('threshold gate', () => {
  it('anonymous base lead (0.30) is below the default threshold (0.55)', () => {
    const { confidence } = scoreLead(lead(), NOW_MS, 30);
    expect(confidence).toBeLessThan(0.55);
  });

  it('ICP vertical alone (0.50) is below the default threshold', () => {
    const { confidence } = scoreLead(lead({ vertical: 'coffee_shops' }), NOW_MS, 30);
    expect(confidence).toBeLessThan(0.55);
  });

  it('referred lead (0.60) is at or above the default threshold', () => {
    const { confidence } = scoreLead(lead({ referrer: 'partner' }), NOW_MS, 30);
    expect(confidence).toBeGreaterThanOrEqual(0.55);
  });

  it('ICP + businessName (0.60) crosses the default threshold', () => {
    const { confidence } = scoreLead(lead({ vertical: 'coffee_shops', businessName: 'Perk Cafe' }), NOW_MS, 30);
    expect(confidence).toBeGreaterThanOrEqual(0.55);
  });

  it('a high-confidence aged lead (0.80) stays above threshold', () => {
    const { confidence } = scoreLead(
      lead({ referrer: 'p', vertical: 'coffee_shops', businessName: 'B', city: 'C', createdAt: AGED_ISO }),
      NOW_MS,
      30,
    );
    expect(confidence).toBeGreaterThanOrEqual(0.55);
  });
});

// ─── run() — dry-run mode ─────────────────────────────────────────────────────
describe('acquisitionAgent.run() — dry-run', () => {
  beforeEach(() => {
    mockState.emailAdd.mockClear();
  });

  it('returns an empty decision list when no leads are present', async () => {
    mockState.rows = [];
    const decisions = await acquisitionAgent.run(DEFAULT_CTX);
    expect(decisions).toHaveLength(0);
  });

  it('all decisions have executed:false and no emails are enqueued regardless of confidence', async () => {
    mockState.rows = [
      // High-confidence (would act in live mode)
      row({ email: 'warm@example.com', business_name: 'Warm Cafe', city: 'Denver', vertical: 'coffee_shops', referrer: 'partner' }),
      // Low-confidence (below threshold)
      row({ email: 'cold@example.com', created_at: AGED_ISO }),
    ];

    const decisions = await acquisitionAgent.run(DEFAULT_CTX);

    expect(decisions).toHaveLength(2);
    expect(decisions.every(d => d.executed === false)).toBe(true);
    expect(mockState.emailAdd).not.toHaveBeenCalled();
  });

  it('every lead appears in the decision list — including sub-threshold leads', async () => {
    mockState.rows = [
      row({ email: 'above@example.com', vertical: 'coffee_shops', referrer: 'p' }),
      row({ email: 'below@example.com' }), // base score 0.30 < 0.55 threshold
    ];
    const decisions = await acquisitionAgent.run(DEFAULT_CTX);
    const targetIds = decisions.map(d => d.targetId);
    expect(targetIds).toContain('above@example.com');
    expect(targetIds).toContain('below@example.com');
  });

  it('decisions are sorted highest-confidence first', async () => {
    mockState.rows = [
      // DB order: low first
      row({ email: 'low@example.com' }),
      row({ email: 'high@example.com', business_name: 'Cafe', city: 'LA', vertical: 'coffee_shops', referrer: 'partner' }),
    ];
    const decisions = await acquisitionAgent.run(DEFAULT_CTX);
    expect(decisions[0].targetId).toBe('high@example.com');
    expect(decisions[0].confidence).toBeGreaterThan(decisions[1].confidence);
  });

  it('decision meta includes vertical, referred flag, and ageDays', async () => {
    mockState.rows = [
      row({ email: 'meta@example.com', vertical: 'coffee_shops', referrer: 'p', city: 'NYC', business_name: 'Drip Bar' }),
    ];
    const [decision] = await acquisitionAgent.run(DEFAULT_CTX);
    expect(decision.meta?.vertical).toBe('coffee_shops');
    expect(decision.meta?.referred).toBe(true);
    expect(typeof decision.meta?.ageDays).toBe('number');
  });
});

// ─── run() — live mode ────────────────────────────────────────────────────────
describe('acquisitionAgent.run() — live mode', () => {
  beforeEach(() => {
    mockState.emailAdd.mockClear();
  });

  it('high-confidence leads get executed:true and an email is enqueued', async () => {
    mockState.rows = [
      row({ email: 'warm@example.com', vertical: 'coffee_shops', referrer: 'partner', business_name: 'Cozy Cups' }),
    ];
    const ctx: AgentRunContext = { ...DEFAULT_CTX, live: true };
    const decisions = await acquisitionAgent.run(ctx);

    const warm = decisions.find(d => d.targetId === 'warm@example.com')!;
    expect(warm.executed).toBe(true);
    expect(mockState.emailAdd).toHaveBeenCalledOnce();
    const call = mockState.emailAdd.mock.calls[0][0];
    expect(call.type).toBe('drip');
    expect(call.to).toBe('warm@example.com');
    expect(typeof call.subject).toBe('string');
    expect(typeof call.html).toBe('string');
    expect(typeof call.text).toBe('string');
  });

  it('sub-threshold leads are not executed even in live mode', async () => {
    mockState.rows = [
      row({ email: 'cold@example.com' }), // base 0.30 < threshold 0.55
    ];
    const ctx: AgentRunContext = { ...DEFAULT_CTX, live: true };
    const decisions = await acquisitionAgent.run(ctx);

    expect(decisions[0].executed).toBe(false);
    expect(mockState.emailAdd).not.toHaveBeenCalled();
  });

  it('maxActionsPerRun cap is enforced — only the top N highest-confidence leads are executed', async () => {
    // 3 leads all above threshold; cap is 2 → only top 2 by confidence are executed
    mockState.rows = [
      // Scores: referred=0.60, ICP+business=0.60, referred+ICP=0.80
      row({ email: 'a@example.com', referrer: 'p' }),                                    // 0.60
      row({ email: 'b@example.com', vertical: 'coffee_shops', business_name: 'B' }),     // 0.60
      row({ email: 'c@example.com', referrer: 'p', vertical: 'coffee_shops' }),          // 0.80 → highest
    ];
    const ctx: AgentRunContext = {
      live: true,
      config: { threshold: 0.55, maxActionsPerRun: 2, custom: { maxAgeDays: 30 } },
      now: NOW_ISO,
    };
    const decisions = await acquisitionAgent.run(ctx);

    const executed = decisions.filter(d => d.executed);
    expect(executed).toHaveLength(2);
    // The highest-confidence lead must be among those executed
    expect(executed.some(d => d.targetId === 'c@example.com')).toBe(true);
    // The lowest gets left out
    const notExecuted = decisions.filter(d => !d.executed);
    expect(notExecuted).toHaveLength(1);
    expect(mockState.emailAdd).toHaveBeenCalledTimes(2);
  });
});
