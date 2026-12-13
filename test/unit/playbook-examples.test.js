import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkArgs } from '../../dist/daemon/receipt-projector.js';

const skill = new URL('../../plugin/skills/play-minecraft/', import.meta.url);

for (const file of ['SKILL.md', 'references/playbooks-index.md']) {
  test(`${file} examples pass the daemon's run_script validation`, () => {
    const text = readFileSync(new URL(file, skill), 'utf8');
    const blocks = [...text.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
    assert.ok(blocks.length, `No JSON examples found in ${file}`);
    for (const [index, [, body]] of blocks.entries()) {
      // The generated index packs one request per line. Skill recipes may span lines.
      const requests = file === 'SKILL.md' ? [body] : body.trim().split(/\r?\n/);
      for (const request of requests) {
        assert.doesNotThrow(
          () => checkArgs('run_script', JSON.parse(request)),
          `Fix run_script example ${index + 1} in ${file === 'SKILL.md' ? file : 'the playbook catalog in src/contracts/'}: ${request.trim()}`
        );
      }
    }
  });
}

test('drop recovery through run_script accepts an exact item and rejects categories or terrain edits', () => {
  const deathPos = { x: 47, y: 65, z: -19 };
  const recover = (params) => checkArgs('run_script', {
    request_id: 'recover-1',
    sync_wait_ms: 0,
    pipeline: {
      op: 'start',
      steps: [
        { id: 'approach', playbook: 'travel', params: { to: deathPos, range: 4, route: 'safe' } },
        { id: 'look', playbook: 'survey', params: { kind: 'drops', deathPos } },
        { id: 'pickup', playbook: 'gather', params: { recoverDrops: true, deathPos, count: 1, ...params } },
      ],
    },
  });
  const { command } = recover({ item: 'iron_pickaxe' });
  assert.equal(command.steps[2].params.item, 'iron_pickaxe');
  assert.equal(command.steps[2].params.count, 1);
  assert.throws(() => recover({ item: '#logs' }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => recover({ item: 'iron_pickaxe', route: 'wilderness' }), { code: 'BAD_ARGUMENT' });
});
