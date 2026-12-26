import { describe, expect, test } from 'bun:test';
import { readViewConfig } from '../src/omp/settings.ts';
import { defaultConfig } from '../src/view.ts';

describe('readViewConfig', () => {
  test('uses every default when nothing is configured', () => {
    expect(readViewConfig({})).toEqual(defaultConfig);
  });

  test('reads all five settings at once', () => {
    expect(
      readViewConfig({
        OMP_CONTEXT_RECENT_STEPS: '0',
        OMP_CONTEXT_VISIBLE_SUMMARIES: '5',
        OMP_CONTEXT_REMINDER_STEPS: '7',
        OMP_CONTEXT_THRESHOLD_RATIO: '0.5',
        OMP_CONTEXT_THRESHOLD_TOKENS: '1000',
      }),
    ).toEqual({
      recentSteps: 0,
      visibleSummaries: 5,
      reminderSteps: 7,
      thresholdRatio: 0.5,
      thresholdTokens: 1000,
    });
  });

  test('falls back per field so one bad setting does not reset the rest', () => {
    expect(
      readViewConfig({
        OMP_CONTEXT_RECENT_STEPS: 'nope',
        OMP_CONTEXT_VISIBLE_SUMMARIES: '12',
        OMP_CONTEXT_REMINDER_STEPS: '0',
        OMP_CONTEXT_THRESHOLD_RATIO: '50%',
        OMP_CONTEXT_THRESHOLD_TOKENS: '4096',
      }),
    ).toEqual({
      ...defaultConfig,
      visibleSummaries: 12,
      thresholdTokens: 4096,
    });
  });

  test('accepts an explicit zero recent-step budget', () => {
    expect(readViewConfig({ OMP_CONTEXT_RECENT_STEPS: '0' }).recentSteps).toBe(0);
  });

  test('rejects zero or negative counts for the other integer settings', () => {
    expect(readViewConfig({ OMP_CONTEXT_VISIBLE_SUMMARIES: '0' }).visibleSummaries).toBe(
      defaultConfig.visibleSummaries,
    );
    expect(readViewConfig({ OMP_CONTEXT_VISIBLE_SUMMARIES: '-1' }).visibleSummaries).toBe(
      defaultConfig.visibleSummaries,
    );
    expect(readViewConfig({ OMP_CONTEXT_REMINDER_STEPS: '0' }).reminderSteps).toBe(
      defaultConfig.reminderSteps,
    );
    expect(readViewConfig({ OMP_CONTEXT_THRESHOLD_TOKENS: '0' }).thresholdTokens).toBe(
      defaultConfig.thresholdTokens,
    );
    expect(readViewConfig({ OMP_CONTEXT_THRESHOLD_TOKENS: '-5' }).thresholdTokens).toBe(
      defaultConfig.thresholdTokens,
    );
  });

  test('rejects malformed integers and whitespace', () => {
    for (const value of ['', ' ', ' 5', '5 ', '+5', '-0', '1.5', '1e3', '0x10', 'NaN', 'Infinity']) {
      expect(readViewConfig({ OMP_CONTEXT_VISIBLE_SUMMARIES: value }).visibleSummaries).toBe(
        defaultConfig.visibleSummaries,
      );
      expect(readViewConfig({ OMP_CONTEXT_RECENT_STEPS: value }).recentSteps).toBe(
        defaultConfig.recentSteps,
      );
    }
  });

  test('rejects integers that cannot be represented exactly', () => {
    expect(
      readViewConfig({ OMP_CONTEXT_THRESHOLD_TOKENS: '9007199254740993' }).thresholdTokens,
    ).toBe(defaultConfig.thresholdTokens);
    expect(readViewConfig({ OMP_CONTEXT_VISIBLE_SUMMARIES: '1'.repeat(400) }).visibleSummaries).toBe(
      defaultConfig.visibleSummaries,
    );
  });

  test('reads a ratio as a decimal between zero and one', () => {
    expect(readViewConfig({ OMP_CONTEXT_THRESHOLD_RATIO: '1' }).thresholdRatio).toBe(1);
    expect(readViewConfig({ OMP_CONTEXT_THRESHOLD_RATIO: '0.25' }).thresholdRatio).toBe(0.25);
    expect(readViewConfig({ OMP_CONTEXT_THRESHOLD_RATIO: '.5' }).thresholdRatio).toBe(0.5);
  });

  test('rejects ratios outside the open-closed range', () => {
    for (const value of ['0', '0.0', '-0.1', '1.0001', '2', 'abc', '', ' ', '0.5 ', '1/2']) {
      expect(readViewConfig({ OMP_CONTEXT_THRESHOLD_RATIO: value }).thresholdRatio).toBe(
        defaultConfig.thresholdRatio,
      );
    }
  });

  test('ignores unrelated environment entries', () => {
    expect(
      readViewConfig({
        OMP_CONTEXT_RECENT_STEPS: '10',
        PATH: '/bin',
        OMP_CONTEXT_THRESHOLD_RATIO: undefined,
      }),
    ).toEqual({ ...defaultConfig, recentSteps: 10 });
  });
});
