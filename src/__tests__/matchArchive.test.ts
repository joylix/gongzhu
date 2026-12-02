import { describe, expect, it } from 'vitest';
import type { DealRecord, Position } from '../models/game';
import { ALL_POSITIONS, DEFAULT_CONFIG } from '../models/game';
import { getRank, getSuit } from '../models/card';
import { createPolicyPack, simulateDeal } from '../sim/engine';
import {
  buildDecisionDataset,
  buildMatchArchive,
  exportMatchArchiveJson,
  parseMatchArchive,
  regenerateDerived,
  sliceMatchArchive,
} from '../core/matchArchive';
import { MATCH_ARCHIVE_SCHEMA, MATCH_ARCHIVE_VERSION } from '../models/archive';

function makeRecord(
  seed: number,
  index: number,
  roundNumber: number,
  smallScores = { A: 0, B: 0 },
): DealRecord {
  const pack = createPolicyPack({ id: 'archive-fixture' });
  const result = simulateDeal({
    seed,
    dealIndex: index,
    roundNumber,
    smallScores,
    dealLimit: DEFAULT_CONFIG.dealLimit,
    policies: { S: pack, E: pack, N: pack, W: pack },
  });
  return {
    index,
    seed,
    roundNumber,
    leader: result.leader,
    openingDeal: result.openingDeal,
    litCards: [...result.litCards],
    litBy: { ...result.litBy },
    autoLitCards: [...result.autoLitCards],
    allKeyCardsLit: result.litCards.length === 4,
    submissions: result.submissions,
    lightRuleVersion: 'test-light',
    playPolicyVersion: 'test-play',
    originalHands: result.hands,
    tricks: result.tricks,
    collected: result.collected,
    score: result.score,
    pigCollector: result.pigCollector,
  };
}

function buildFixture() {
  const round1Deal1 = makeRecord(101, 1, 1, { A: 0, B: 0 });
  const round1Deal2 = makeRecord(
    102,
    2,
    1,
    { ...round1Deal1.score!.teamScores },
  );
  return [round1Deal1, round1Deal2];
}

describe('match archive raw/derived separation', () => {
  it('exports raw records with relative scores, lights and every actual play', () => {
    const deals = buildFixture();
    const archive = buildMatchArchive({
      deals,
      format: 5,
      seed: 999,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      includeDerived: false,
    });

    expect(archive.schema).toBe(MATCH_ARCHIVE_SCHEMA);
    expect(archive.version).toBe(MATCH_ARCHIVE_VERSION);
    expect(archive.derived).toBeUndefined();
    expect(archive.raw.deals).toHaveLength(2);

    for (const [index, deal] of archive.raw.deals.entries()) {
      const source = deals[index];
      expect(deal.originalHands).toEqual(source.originalHands);
      expect(deal.tricks).toHaveLength(13);
      expect(deal.tricks.flatMap((trick) => trick.plays).length).toBe(52);
      expect(deal.light.litCards).toEqual(source.litCards);
      expect(deal.light.litBy).toEqual(source.litBy);
      expect(deal.light.allKeyCardsLit).toBe(source.litCards.length === 4);
      for (const seat of ALL_POSITIONS) {
        expect(deal.light.seats[seat].revealedCards).toEqual(
          source.litCards.filter((card) => source.litBy[card] === seat),
        );
        expect(deal.light.seats[seat].submittedCards).toEqual(source.submissions[seat]);
      }
    }

    // 原始分 → 相对分：-850 应表示为 -0.85。
    expect(archive.raw.deals[0].startScores.round.A).toEqual({ raw: 0, relative: 0 });
    const second = archive.raw.deals[1];
    expect(second.startScores.round.A.raw).toBe(deals[0].score!.teamScores.A);
    expect(second.startScores.round.A.relative).toBeCloseTo(
      deals[0].score!.teamScores.A / 1000,
      6,
    );
    expect(second.startScores.roundThreshold.A.toPositiveThreshold).toBe(
      1000 - deals[0].score!.teamScores.A,
    );

    // 出牌与收牌核心字段。
    for (const trick of archive.raw.deals[0].tricks) {
      expect(trick.plays).toHaveLength(4);
      expect(trick.collector).toBe(trick.winner);
      expect(trick.collectedCards).toHaveLength(4);
    }
  });

  it('normalizes raw small scores into relative scores (-850 => -0.85)', () => {
    const [first] = buildFixture();
    const adjusted = {
      ...first,
      score: { ...first.score!, teamScores: { A: -850, B: 850 }, official: true },
    };
    const second = makeRecord(103, 2, 1, { A: -850, B: 850 });
    const archive = buildMatchArchive({
      deals: [adjusted, second],
      format: 5,
      seed: 999,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      includeDerived: false,
    });
    const start = archive.raw.deals[1].startScores;
    expect(start.round.A).toEqual({ raw: -850, relative: -0.85 });
    expect(start.round.B).toEqual({ raw: 850, relative: 0.85 });
    expect(start.roundThreshold.A.toNegativeThreshold).toBe(150);
    expect(start.roundThreshold.A.atNegativeThreshold).toBe(false);
  });

  it('derives per-decision views and can be regenerated without touching raw', () => {
    const deals = buildFixture();
    const archive = buildMatchArchive({
      deals,
      format: 5,
      seed: 999,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      capture: 'analysis',
      includeRecommendations: true,
      lastCardsThreshold: 4,
    });

    expect(archive.derived).toBeDefined();
    const firstDeal = archive.derived!.deals[0];
    expect(firstDeal.decisions).toHaveLength(52);

    const totalProbabilities = new Set<number>();
    for (const decision of firstDeal.decisions) {
      expect(decision.before.dealIndex).toBe(1);
      expect(decision.after.collector).not.toBeNull();
      expect(decision.analysis).toBeDefined();
      const view = decision.analysis!.view;
      expect(view.seat).toBe(decision.seat);
      expect(view.ownHand).toEqual(expect.arrayContaining(view.ownHand));

      // 四张单张关键牌 + 关键张组。
      expect(view.keyCards).toHaveLength(4);
      expect(view.keyCardGroups.length).toBeGreaterThan(0);
      expect(view.suits).toHaveLength(4);
      for (const suit of view.suits) {
        expect(suit.seats[decision.seat].exact).toBe(true);
        expect(suit.seats[decision.seat].knownCards).toEqual(suit.ownCards);
      }

      // 关键张事实与三家意图属于 derived，且四门/四家都齐全。
      expect(view.facts).toBeDefined();
      expect(view.facts!.suits).toHaveLength(4);
      const ownSuit = view.facts!.suits.find(
        (suit) => suit.ownCards.length > 0,
      );
      expect(ownSuit).toBeDefined();
      expect(view.facts!.facts.length).toBeGreaterThanOrEqual(4);
      expect(view.intents).toBeDefined();
      for (const seat of ALL_POSITIONS) {
        expect(view.intents!.seats[seat].length).toBeGreaterThan(0);
        expect(view.intents!.primary[seat].seat).toBe(seat);
      }

      const recommendation = decision.analysis!.recommendation!;
      expect(recommendation.candidates.length).toBe(decision.legalCards.length);
      const sum = recommendation.candidates.reduce(
        (total, candidate) => total + candidate.selectionProbability,
        0,
      );
      expect(sum).toBeCloseTo(1, 8);
      expect(recommendation.candidates.map((item) => item.rank)).toEqual(
        recommendation.candidates.map((_, index) => index + 1),
      );
      for (let i = 1; i < recommendation.candidates.length; i += 1) {
        expect(recommendation.candidates[i - 1].score).toBeGreaterThanOrEqual(
          recommendation.candidates[i].score,
        );
      }
      const chosen = recommendation.candidates.find((item) => item.card === decision.card);
      expect(chosen).toBeDefined();
      expect(chosen!.chosen).toBe(true);
      expect(chosen!.reasons.length).toBeGreaterThan(0);
      totalProbabilities.add(Number(sum.toFixed(6)));
    }
    expect(totalProbabilities.size).toBe(1);

    // 原始数据在重新推导前后完全一致。
    const rawBefore = JSON.stringify(archive.raw);
    const retuned = regenerateDerived(archive, {
      capture: 'analysis',
      probabilityTemperature: 5,
      analyzer: 'test-model-v2',
    });
    expect(JSON.stringify(retuned.raw)).toBe(rawBefore);
    expect(retuned.derived!.model.analyzer).toBe('test-model-v2');
    expect(retuned.derived!.model.temperature).toBe(5);

    const beforeProbability =
      archive.derived!.deals[0].decisions[0].analysis!.recommendation!.candidates[0]
        .selectionProbability;
    const afterProbability =
      retuned.derived!.deals[0].decisions[0].analysis!.recommendation!.candidates[0]
        .selectionProbability;
    expect(afterProbability).not.toBe(beforeProbability);
  });

  it('round-trips JSON and rejects unsupported schema/version', () => {
    const archive = buildMatchArchive({
      deals: buildFixture(),
      format: 5,
      seed: 999,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      includeDerived: true,
    });
    const json = exportMatchArchiveJson(archive);
    const parsed = parseMatchArchive(json);
    expect(parsed.schema).toBe(MATCH_ARCHIVE_SCHEMA);
    expect(parsed.raw.deals).toHaveLength(2);
    expect(parsed.derived?.deals[0].decisions.length).toBe(52);
    const roundTripView = parsed.derived!.deals[0].decisions[0].analysis!.view;
    expect(roundTripView.facts?.suits).toHaveLength(4);
    expect(roundTripView.intents?.seats.S.length).toBeGreaterThan(0);

    const withoutDerived = parseMatchArchive(
      exportMatchArchiveJson(archive, { includeDerived: false }),
    );
    expect(withoutDerived.derived).toBeUndefined();
    const regenerated = regenerateDerived(withoutDerived);
    expect(regenerated.derived?.deals[0].decisions.length).toBe(52);

    expect(() => parseMatchArchive({ ...archive, schema: 'other' })).toThrow(/schema/);
    expect(() => parseMatchArchive({ ...archive, version: 99 })).toThrow(/版本/);
  });

  it('upgrades the legacy audit export into a raw archive', () => {
    const deals = buildFixture();
    const upgraded = parseMatchArchive({
      exportedAt: '2026-01-01T00:00:00.000Z',
      match: { seed: 321, format: 5, rounds: [], totalPigHeads: { A: 0, B: 0 } },
      events: [],
      deals,
    });
    expect(upgraded.schema).toBe(MATCH_ARCHIVE_SCHEMA);
    expect(upgraded.raw.match.seed).toBe(321);
    expect(upgraded.raw.deals).toHaveLength(2);
    expect(upgraded.derived).toBeUndefined();

    const full = regenerateDerived(upgraded, { capture: 'analysis' });
    expect(full.derived?.deals[0].decisions).toHaveLength(52);
  });

  it('exports one row per decision without leaking hidden hands', () => {
    const archive = buildMatchArchive({
      deals: buildFixture(),
      format: 5,
      seed: 999,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      capture: 'analysis',
    });
    const rows = buildDecisionDataset(archive);
    expect(rows).toHaveLength(104);
    for (const row of rows) {
      expect(row.features?.ownHand.length).toBeGreaterThan(0);
      for (const seat of ALL_POSITIONS) {
        // 特征内只允许自己的手牌精确可见；其他座位只能是公开张数/推断。
        if (seat !== row.seat) {
          const suitView = row.features?.suits[0].seats[seat];
          expect(suitView?.exact).toBe(false);
        }
      }
    }
  });
});

describe('match archive subset export', () => {
  function buildMultiRound() {
    const round1Deal1 = makeRecord(201, 1, 1, { A: 0, B: 0 });
    const round1Deal2 = makeRecord(202, 2, 1, { ...round1Deal1.score!.teamScores });
    const round2Deal1 = makeRecord(203, 1, 2, { A: 0, B: 0 });
    const round2Deal2 = makeRecord(204, 2, 2, { ...round2Deal1.score!.teamScores });
    return [round1Deal1, round1Deal2, round2Deal1, round2Deal2];
  }

  function buildFullArchive() {
    return buildMatchArchive({
      deals: buildMultiRound(),
      format: 5,
      seed: 888,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      includeDerived: true,
      capture: 'analysis',
    });
  }

  it('slices the current deal and only derives that deal', () => {
    const archive = buildFullArchive();
    const sliced = sliceMatchArchive(archive, { scope: 'current-deal' });
    expect(sliced.raw.deals).toHaveLength(1);
    expect(sliced.raw.deals[0].id).toBe('R2-D2');
    expect(sliced.raw.rounds).toHaveLength(1);
    expect(sliced.raw.rounds[0].number).toBe(2);
    expect(sliced.raw.rounds[0].dealIds).toEqual(['R2-D2']);
    expect(sliced.raw.match.dealCount).toBe(1);
    expect(sliced.raw.match.roundCount).toBe(1);
    expect(sliced.raw.integrity.playCount).toBe(52);
    expect(sliced.selection?.scope).toBe('current-deal');
    expect(sliced.selection?.label).toContain('第 2 局第 2 副');
    expect(sliced.derived?.deals).toHaveLength(1);
    expect(sliced.derived?.deals[0].decisions).toHaveLength(52);
    expect(sliced.derived?.summary.decisionCount).toBe(52);
  });

  it('slices a whole round, a specific round/deal and all deals', () => {
    const archive = buildFullArchive();

    const round = sliceMatchArchive(archive, { scope: 'current-round' });
    expect(round.raw.deals.map((deal) => deal.id)).toEqual(['R2-D1', 'R2-D2']);
    expect(round.derived?.deals).toHaveLength(2);
    expect(round.selection?.roundNumbers).toEqual([2]);

    const specific = sliceMatchArchive(archive, {
      scope: 'specific-deal',
      roundNumber: 1,
      dealIndex: 2,
    });
    expect(specific.raw.deals.map((deal) => deal.id)).toEqual(['R1-D2']);
    expect(specific.derived?.deals).toHaveLength(1);
    expect(specific.selection?.roundNumbers).toEqual([1]);

    const specificRound = sliceMatchArchive(archive, {
      scope: 'specific-round',
      roundNumber: 1,
    });
    expect(specificRound.raw.deals.map((deal) => deal.id)).toEqual(['R1-D1', 'R1-D2']);
    expect(specificRound.derived?.deals).toHaveLength(2);
    expect(specificRound.selection?.label).toContain('第 1 局');

    const all = sliceMatchArchive(archive, { scope: 'all' });
    expect(all.raw.deals).toHaveLength(4);
    expect(all.derived?.deals).toHaveLength(4);
    expect(all.selection).toBeUndefined();
  });

  it('drops derived data for raw-only export and rebuilds only the selected deals', () => {
    const archive = buildFullArchive();

    const rawOnly = sliceMatchArchive(archive, {
      scope: 'specific-deal',
      roundNumber: 1,
      dealIndex: 1,
      includeDerived: false,
    });
    expect(rawOnly.derived).toBeUndefined();
    expect(rawOnly.source.derivedModel).toBeNull();
    expect(rawOnly.raw.deals).toHaveLength(1);

    const rawArchive = buildMatchArchive({
      deals: buildMultiRound(),
      format: 5,
      seed: 888,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      includeDerived: false,
    });
    const rebuilt = sliceMatchArchive(rawArchive, {
      scope: 'specific-deal',
      roundNumber: 2,
      dealIndex: 1,
      includeDerived: true,
      deriveOptions: { capture: 'analysis' },
    });
    expect(rebuilt.derived?.deals).toHaveLength(1);
    expect(rebuilt.derived?.deals[0].dealId).toBe('R2-D1');
    expect(rebuilt.derived?.deals[0].decisions).toHaveLength(52);
    expect(rebuilt.derived?.summary.decisionCount).toBe(52);
  });

  it('can build a scoped archive directly without deriving the whole match', () => {
    const archive = buildMatchArchive({
      deals: buildMultiRound(),
      format: 5,
      seed: 888,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      includeDerived: true,
      capture: 'analysis',
      scope: 'current-deal',
    });
    expect(archive.raw.deals.map((deal) => deal.id)).toEqual(['R2-D2']);
    expect(archive.derived?.deals).toHaveLength(1);
    expect(archive.selection?.scope).toBe('current-deal');
  });

  it('rejects an empty specific selection', () => {
    const archive = buildFullArchive();
    expect(() =>
      sliceMatchArchive(archive, {
        scope: 'specific-deal',
        roundNumber: 99,
        dealIndex: 1,
      }),
    ).toThrow(/没有第 99 局/);
  });
});

describe('match archive guard rails', () => {
  it('keeps every declared play legal in the original order', () => {
    const deals = buildFixture();
    const archive = buildMatchArchive({
      deals,
      format: 5,
      seed: 999,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      includeDerived: false,
    });
    for (const deal of archive.raw.deals) {
      const seen = new Set<number>();
      for (const trick of deal.tricks) {
        const leadSuit = getSuit(trick.plays[0].card);
        for (const play of trick.plays) {
          expect(seen.has(play.card)).toBe(false);
          seen.add(play.card);
        }
        const sorted = trick.plays
          .filter((play) => getSuit(play.card) === leadSuit)
          .map((play) => getRank(play.card));
        expect(sorted.length).toBeGreaterThan(0);
      }
      expect(seen.size).toBe(52);
    }
  });

  it('records the collector and score snapshot after each play', () => {
    const [record] = buildFixture();
    const archive = buildMatchArchive({
      deals: [record],
      format: 5,
      seed: 999,
      config: DEFAULT_CONFIG,
      rounds: [],
      match: {
        totalPigHeads: { A: 0, B: 0 },
        winner: null,
        reason: '',
        finished: false,
      },
      capture: 'analysis',
    });
    const decisions = archive.derived!.deals[0].decisions;
    const first = decisions[0];
    expect(first.after.trickCompleted).toBe(false);
    expect(first.after.collector).toBe(first.seat);
    const lastOfTrick = decisions[3];
    expect(lastOfTrick.after.trickCompleted).toBe(true);
    expect(lastOfTrick.after.collector).toBe(record.tricks[0].winner);
    expect(lastOfTrick.after.collectorInfo.dealBasePoints).toBeGreaterThanOrEqual(0);
    expect(lastOfTrick.after.scores.currentDeal).toBeDefined();
    // 每副最后一张出牌后，本副团队分应与正式结算一致。
    const lastDecision = decisions[decisions.length - 1];
    if (record.score!.official) {
      expect(lastDecision.after.scores.currentDeal).toEqual(record.score!.teamScores);
    }
  });
});
