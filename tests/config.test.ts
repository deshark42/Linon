import { describe, expect, test } from 'bun:test';
import { readViewConfig } from '../packages/omp/src/settings.ts';
import { defaultConfig } from '@linon/core/view';

describe('readViewConfig', () => {
  test('uses every default when nothing is configured', () => {
    expect(readViewConfig({})).toEqual(defaultConfig);
  });

  test('defaults to a 40-step summary reminder interval', () => {
    expect(defaultConfig.reminderSteps).toBe(40);
    expect(readViewConfig({}).reminderSteps).toBe(40);
  });

  test('reads all seven settings at once', () => {
    expect(
      readViewConfig({
        OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: '0',
        OMP_CONTEXT_RETENTION_HORIZON: '1',
        OMP_CONTEXT_VISIBLE_SUMMARIES: '5',
        OMP_CONTEXT_REMINDER_STEPS: '7',
        OMP_CONTEXT_THRESHOLD_RATIO: '0.5',
        OMP_CONTEXT_THRESHOLD_TOKENS: '1000',
        OMP_CONTEXT_FILE_OPERATIONS: '9',
      }),
    ).toEqual({
      extraOriginalTokens: 0,
      retentionHorizon: 1,
      visibleSummaries: 5,
      reminderSteps: 7,
      thresholdRatio: 0.5,
      thresholdTokens: 1000,
      fileOperations: 9,
    });
  });

  test('falls back per field so one bad setting does not reset the rest', () => {
    expect(
      readViewConfig({
        OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: 'nope',
        OMP_CONTEXT_RETENTION_HORIZON: '0',
        OMP_CONTEXT_VISIBLE_SUMMARIES: '12',
        OMP_CONTEXT_REMINDER_STEPS: '0',
        OMP_CONTEXT_THRESHOLD_RATIO: '50%',
        OMP_CONTEXT_THRESHOLD_TOKENS: '4096',
        OMP_CONTEXT_FILE_OPERATIONS: '0',
      }),
    ).toEqual({
      ...defaultConfig,
      visibleSummaries: 12,
      thresholdTokens: 4096,
    });
  });

  test('accepts an explicit zero extra-token budget', () => {
    expect(readViewConfig({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: '0' }).extraOriginalTokens).toBe(
      0,
    );
  });

  test('accepts the shortest retention horizon', () => {
    expect(readViewConfig({ OMP_CONTEXT_RETENTION_HORIZON: '1' }).retentionHorizon).toBe(1);
  });

  test('defaults to 32 file operations and accepts any positive limit', () => {
    expect(defaultConfig.fileOperations).toBe(32);
    expect(readViewConfig({}).fileOperations).toBe(32);
    expect(readViewConfig({ OMP_CONTEXT_FILE_OPERATIONS: '1' }).fileOperations).toBe(1);
    expect(readViewConfig({ OMP_CONTEXT_FILE_OPERATIONS: '64' }).fileOperations).toBe(64);
  });

  test('rejects zero or negative counts for bounded integer settings', () => {
    expect(
      readViewConfig({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: '-1' }).extraOriginalTokens,
    ).toBe(defaultConfig.extraOriginalTokens);
    expect(readViewConfig({ OMP_CONTEXT_RETENTION_HORIZON: '0' }).retentionHorizon).toBe(
      defaultConfig.retentionHorizon,
    );
    expect(readViewConfig({ OMP_CONTEXT_RETENTION_HORIZON: '-1' }).retentionHorizon).toBe(
      defaultConfig.retentionHorizon,
    );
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
    expect(readViewConfig({ OMP_CONTEXT_FILE_OPERATIONS: '0' }).fileOperations).toBe(
      defaultConfig.fileOperations,
    );
    expect(readViewConfig({ OMP_CONTEXT_FILE_OPERATIONS: '-1' }).fileOperations).toBe(
      defaultConfig.fileOperations,
    );
  });

  test('rejects malformed integers and whitespace', () => {
    for (const value of ['', ' ', ' 5', '5 ', '+5', '-0', '1.5', '1e3', '0x10', 'NaN', 'Infinity']) {
      expect(readViewConfig({ OMP_CONTEXT_VISIBLE_SUMMARIES: value }).visibleSummaries).toBe(
        defaultConfig.visibleSummaries,
      );
      expect(readViewConfig({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: value }).extraOriginalTokens).toBe(
        defaultConfig.extraOriginalTokens,
      );
      expect(readViewConfig({ OMP_CONTEXT_RETENTION_HORIZON: value }).retentionHorizon).toBe(
        defaultConfig.retentionHorizon,
      );
      expect(readViewConfig({ OMP_CONTEXT_FILE_OPERATIONS: value }).fileOperations).toBe(
        defaultConfig.fileOperations,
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
    expect(
      readViewConfig({ OMP_CONTEXT_FILE_OPERATIONS: '9007199254740993' }).fileOperations,
    ).toBe(defaultConfig.fileOperations);
    expect(
      readViewConfig({ OMP_CONTEXT_EXTRA_ORIGINAL_TOKENS: '9007199254740993' })
        .extraOriginalTokens,
    ).toBe(defaultConfig.extraOriginalTokens);
    expect(
      readViewConfig({ OMP_CONTEXT_RETENTION_HORIZON: '1'.repeat(400) }).retentionHorizon,
    ).toBe(defaultConfig.retentionHorizon);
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

  test('ignores unrelated and retired environment entries', () => {
    expect(
      readViewConfig({
        OMP_CONTEXT_RECENT_STEPS: '10',
        PATH: '/bin',
        OMP_CONTEXT_FILE_OPERATIONS: undefined,
        OMP_CONTEXT_THRESHOLD_RATIO: undefined,
      }),
    ).toEqual(defaultConfig);
  });
});
