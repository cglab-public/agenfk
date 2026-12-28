/**
 * @vitest-environment node
 *
 * GH-432 (77fc7a0d): an org that observes may hold one project to enforce. A project
 * only tightens: it never loosens the org's mode, and an org that is off stays off.
 */
import { describe, it, expect } from 'vitest';
import { airlockPolicyErrors, effectivePolicyFor, normalizeAirlockPolicy } from '../airlock';

const org = (mode: string, projects: Record<string, unknown>) =>
  normalizeAirlockPolicy({ mode, models: [{ client: 'pi' }], hosts: { allow: ['api.github.com'], deny: [] }, projects });
const REPO = { repo: 'git@github.com:acme/api.git' };

describe('a project override\'s mode', () => {
  it('holds that project, by repository or by id, to enforce while the org observes; the rest stays the org\'s', () => {
    const p = org('observe', { 'acme/api': { mode: 'enforce' }, 'project:local-1': { mode: 'enforce' } });
    expect(effectivePolicyFor(p, REPO)).toMatchObject({ mode: 'enforce', models: [{ client: 'pi' }], hosts: p.hosts });
    expect(effectivePolicyFor(p, { projectId: 'local-1' }).mode).toBe('enforce');
    expect(effectivePolicyFor(p, { repo: 'acme/web', projectId: 'other' }).mode).toBe('observe');
  });

  it('does nothing while the org is off', () => {
    expect(effectivePolicyFor(org('off', { 'acme/api': { mode: 'enforce' } }), REPO).mode).toBe('off');
  });

  it('is only ever enforce: anything else is refused on a write and dropped on a read', () => {
    for (const mode of ['observe', 'off', 'ENFORCE', 1, null]) {
      expect(airlockPolicyErrors({ projects: { 'acme/api': { mode } } }), String(mode)).toEqual([expect.stringMatching(/projects\["acme\/api"\]\.mode/)]);
      expect(org('enforce', { 'acme/api': { mode } }).projects, String(mode)).toBeUndefined();
    }
    expect(airlockPolicyErrors({ projects: { 'acme/api': { mode: 'enforce' } } })).toEqual([]);
  });

  it('is kept when two keys name one repository, whichever carries it', () => {
    const deny = { hosts: { allow: [], deny: ['x.example'] } };
    for (const projects of [{ 'acme/api': { mode: 'enforce' }, 'https://github.com/acme/api.git': deny }, { 'acme/api': deny, 'https://github.com/acme/api.git': { mode: 'enforce' } }]) {
      expect(org('observe', projects).projects).toEqual({ 'github.com/acme/api': { mode: 'enforce', hosts: expect.objectContaining({ deny: ['x.example'] }) } });
    }
  });
});
