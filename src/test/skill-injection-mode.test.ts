import { describe, it, expect } from 'vitest';
import { renderSkillBlock, type LoadedSkill } from '../server/skills/loader';

const BODY = 'Always set helmet headers before shipping a Node server.';

function skill(id: string, name: string, instructions = BODY): LoadedSkill {
  return {
    id,
    name,
    description: `${name} expert guidance`,
    instructions,
    dir: 'custom',
    version: '1.0.0',
    resources: [],
    files: [],
    missingResources: [],
    warnings: [],
    hash: `hash-${id}`,
  };
}

const hardened = skill('sk-hardening', 'Hardening');

describe('skill injection mode', () => {
  it('inlines the selected bodies in inline mode', () => {
    const block = renderSkillBlock({
      mode: 'inline',
      selected: [hardened],
      catalog: [hardened],
      userText: 'harden my server',
    });
    expect(block).toContain(BODY);
    expect(block).toContain('<instructions>');
  });

  it('publishes only a catalog in progressive mode', () => {
    const block = renderSkillBlock({
      mode: 'progressive',
      selected: [hardened],
      catalog: [hardened],
      userText: 'harden my server',
    });
    // The catalog is enough to choose a skill; the body is paid for on demand.
    expect(block).toContain('sk-hardening');
    expect(block).toContain('Hardening');
    expect(block).toContain('load_skill');
    expect(block).not.toContain(BODY);
  });

  it('still inlines a skill the user named with @ in progressive mode', () => {
    const block = renderSkillBlock({
      mode: 'progressive',
      selected: [hardened],
      catalog: [hardened],
      userText: '@Hardening apply this to the API',
    });
    expect(block).toContain(BODY);
  });

  it('returns nothing when no skills are available', () => {
    expect(
      renderSkillBlock({ mode: 'progressive', selected: [], catalog: [], userText: 'hi' }),
    ).toBe('');
    expect(renderSkillBlock({ mode: 'inline', selected: [], catalog: [], userText: 'hi' })).toBe('');
  });

  it('never offers or inlines a broken skill even when it is named with @', () => {
    const broken: LoadedSkill = {
      ...skill('sk-broken', 'Broken', 'Broken skill body should never load.'),
      missingResources: ['references/missing.md'],
    };
    const block = renderSkillBlock({
      mode: 'progressive',
      selected: [],
      catalog: [hardened, broken],
      userText: '@Broken apply this skill',
    });
    expect(block).not.toContain('sk-broken');
    expect(block).not.toContain('Broken skill body');
  });
});
