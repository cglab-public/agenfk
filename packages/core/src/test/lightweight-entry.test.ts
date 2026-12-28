import { describe, it, expect } from 'vitest';
import {
  describeFlowContract,
  isLightweightEntryTransition,
  needsEntryRecord,
  needsFullEntryRecord,
  resolveStepChecks,
} from '../index';

const step = (name: string, order: number, extra: Record<string, unknown> = {}) => ({
  id: `${name}-${order}`,
  name,
  label: name,
  order,
  ...extra,
});

describe('GH-440: lightweight entry baseline for planning -> test-authoring', () => {
  it('identifies planning -> test-authoring with existing-tests-still-green disabled as lightweight', () => {
    const plan = step('SPEC', 1, { role: 'planning' });
    const testsDisabled = step('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'] });
    const testsEnabled = step('TESTS', 2, { role: 'test-authoring' });
    const coding = step('CODE', 1, { role: 'coding' });

    expect(isLightweightEntryTransition(plan, testsDisabled)).toBe(true);
    expect(isLightweightEntryTransition(plan, testsEnabled)).toBe(false);
    expect(isLightweightEntryTransition(coding, testsDisabled)).toBe(false);
    expect(isLightweightEntryTransition(plan, coding)).toBe(false);
  });

  it('needsEntryRecord respects lightweight mode while preserving full-entry checks', () => {
    const baseFlow = [
      step('START', 0, { isAnchor: true }),
      step('SPEC', 1, { role: 'planning' }),
      step('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'] }),
      step('CODE', 3, { role: 'coding' }),
      step('END', 4, { isAnchor: true, role: 'closing' }),
    ];
    const nextChecks = resolveStepChecks(baseFlow, 'TESTS');
    expect(needsEntryRecord(nextChecks)).toBe(true);
    expect(needsFullEntryRecord(nextChecks)).toBe(false);
    expect(needsEntryRecord(nextChecks, { lightweight: true })).toBe(false);

    // Adding a check that strictly requires pre-existing suite state still requires a full baseline.
    for (const extraCheck of [
      { id: 'test-set-identical' },
      { id: 'test-count-not-lower', params: { since: 'step-entry' } },
      { id: 'test-surface-frozen', params: { since: 'step-entry', mode: 'strict' } },
    ]) {
      const flowWithExtra = [
        step('START', 0, { isAnchor: true }),
        step('SPEC', 1, { role: 'planning' }),
        step('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'], checks: [extraCheck] }),
        step('END', 3, { isAnchor: true, role: 'closing' }),
      ];
      const resolved = resolveStepChecks(flowWithExtra, 'TESTS');
      expect(needsFullEntryRecord(resolved), extraCheck.id).toBe(true);
      expect(needsEntryRecord(resolved, { lightweight: true }), extraCheck.id).toBe(true);
    }
  });

  it('describeFlowContract omits entry-baseline on planning when test-authoring disables existing-tests-still-green', () => {
    const withDisabled = describeFlowContract([
      step('START', 0, { isAnchor: true }),
      step('SPEC', 1, { role: 'planning' }),
      step('TESTS', 2, { role: 'test-authoring', disabledChecks: ['existing-tests-still-green'] }),
      step('CODE', 3, { role: 'coding' }),
      step('END', 4, { isAnchor: true, role: 'closing' }),
    ]);
    expect(withDisabled.steps[1].onLeave.map(c => c.id)).not.toContain('entry-baseline');

    const withEnabled = describeFlowContract([
      step('START', 0, { isAnchor: true }),
      step('SPEC', 1, { role: 'planning' }),
      step('TESTS', 2, { role: 'test-authoring' }),
      step('CODE', 3, { role: 'coding' }),
      step('END', 4, { isAnchor: true, role: 'closing' }),
    ]);
    expect(withEnabled.steps[1].onLeave.map(c => c.id)).toContain('entry-baseline');
  });
});
