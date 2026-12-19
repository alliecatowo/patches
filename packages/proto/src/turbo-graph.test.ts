import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface TurboTask {
  dependsOn?: string[];
  outputs?: string[];
}

const turbo = JSON.parse(readFileSync(new URL('../../../turbo.json', import.meta.url), 'utf8')) as {
  tasks: Record<string, TurboTask>;
};

/**
 * #722: `buf generate` (`clean: true`) deletes and rewrites `src/generated*` in place. A task
 * that reads those files without waiting for `gen` can import a half-written module, which
 * surfaces as `Cannot read properties of undefined (reading 'proto')`.
 */
describe('turbo task graph around protobuf generation', () => {
  it.each(['build', 'typecheck', 'test'])('%s waits for gen', (task) => {
    expect(turbo.tasks[task]?.dependsOn).toContain('gen');
  });

  it('gen declares both generated trees as outputs', () => {
    expect(turbo.tasks['gen']?.outputs).toEqual(
      expect.arrayContaining(['src/generated/**', 'src/generated-es/**']),
    );
  });
});
