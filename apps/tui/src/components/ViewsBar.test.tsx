import { describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';

import { ViewsBar } from './ViewsBar.js';
import type { SavedViewsKey, SavedViewsStore } from '../views/saved-views-store.js';

const KEY: SavedViewsKey = { nodeOrigin: 'https://node.test', actorId: 'actor-1' };

const RIGHT = '\u001B[C';
const LEFT = '\u001B[D';
const ESC = '\u001B';
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

function setup() {
  const create = vi.fn((_key: unknown, name: string, source: unknown) =>
    Promise.resolve({
      id: 'id1',
      name,
      source,
    }),
  );
  const store = {
    list: vi.fn(() => Promise.resolve([])),
    create,
    remove: vi.fn(() => Promise.resolve(undefined)),
  } as unknown as SavedViewsStore;
  const onActiveSourceChange = vi.fn();
  const utils = render(
    <ViewsBar
      store={store}
      storeKey={KEY}
      isActive
      activeSource={undefined}
      onActiveSourceChange={onActiveSourceChange}
    />,
  );
  // The component only accepts single-character input events, so type char by char.
  const type = async (text: string): Promise<void> => {
    for (const char of text) {
      utils.stdin.write(char);
      await tick();
    }
  };
  return { ...utils, create, onActiveSourceChange, type };
}

describe('ViewsBar new-view picker', () => {
  it('lets the kind change before typing', async () => {
    const { stdin, lastFrame } = setup();
    await tick();
    stdin.write('v');
    await tick();
    expect(lastFrame()).toContain('[tag]');
    stdin.write(RIGHT);
    await tick();
    expect(lastFrame()).toContain('[community]');
  });

  it('does not reuse tag text after cycling kinds', async () => {
    const { stdin, lastFrame, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    await type('abc');
    for (let i = 0; i < 4; i++) {
      stdin.write(RIGHT);
      await tick();
    }
    expect(lastFrame()).toContain('[tag]');
    expect(lastFrame()).not.toContain('abc');
    stdin.write('\r');
    await tick();
    expect(create).not.toHaveBeenCalled();
  });

  it('cancels with escape and still creates ordinary tag views', async () => {
    const { stdin, lastFrame, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(ESC);
    await tick();
    expect(lastFrame()).not.toContain('New view');
    stdin.write('v');
    await tick();
    await type('#cats');
    stdin.write('\r');
    await tick();
    await type('Cats');
    stdin.write('\r');
    await tick();
    expect(create).toHaveBeenCalledWith(KEY, 'Cats', { kind: 'tag', tag: 'cats' });
  });

  it('creates a home view after switching kinds backwards', async () => {
    const { stdin, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(LEFT);
    await tick();
    stdin.write(LEFT);
    await tick();
    await type('Mine');
    stdin.write('\r');
    await tick();
    expect(create).toHaveBeenCalledWith(KEY, 'Mine', { kind: 'home' });
  });

  it('ignores Enter on an empty name and keeps the form open', async () => {
    const { stdin, lastFrame, create } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(LEFT); // local: goes straight to the name step
    await tick();
    stdin.write('\r');
    await tick();
    expect(create).not.toHaveBeenCalled();
    expect(lastFrame()).toContain('New view [local]');
  });

  it('never creates a view when escape cancels a half-typed name', async () => {
    const { stdin, lastFrame, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(LEFT);
    await tick();
    stdin.write(LEFT); // home
    await tick();
    await type('Ho');
    stdin.write(ESC);
    await tick();
    expect(lastFrame()).not.toContain('New view');
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    ['home', 2, { kind: 'home' }],
    ['local', 3, { kind: 'local' }],
  ] as const)('backspace edits the name for %s and creates it', async (_kind, steps, source) => {
    const { stdin, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    for (let i = 0; i < 4 - steps; i++) {
      stdin.write(LEFT);
      await tick();
    }
    await type('Mix');
    stdin.write('\u007F');
    await tick();
    stdin.write('\u007F');
    await tick();
    await type('ne');
    stdin.write('\r');
    await tick();
    expect(create).toHaveBeenCalledWith(KEY, 'Mne', source);
  });

  it('creates a community view and reports it as the active source', async () => {
    const { stdin, create, onActiveSourceChange, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(RIGHT);
    await tick();
    await type('dev');
    stdin.write('\r');
    await tick();
    await type('Dev');
    stdin.write('\r');
    await tick();
    const source = { kind: 'community', communityId: 'dev', communityName: 'dev' };
    expect(create).toHaveBeenCalledWith(KEY, 'Dev', source);
    expect(onActiveSourceChange).toHaveBeenCalledWith(source);
  });

  it('creates a local view and reports it as the active source', async () => {
    const { stdin, onActiveSourceChange, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(LEFT);
    await tick();
    await type('Here');
    stdin.write('\r');
    await tick();
    expect(onActiveSourceChange).toHaveBeenCalledWith({ kind: 'local' });
  });

  it('returns to the field step with an empty field when switching kind from the name step', async () => {
    const { stdin, lastFrame, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    await type('ab');
    stdin.write('\r');
    await tick();
    expect(lastFrame()).toContain('name:');
    stdin.write(RIGHT); // community
    await tick();
    expect(lastFrame()).toContain('[community]');
    expect(lastFrame()).not.toContain('name:');
    expect(lastFrame()).not.toContain('ab');
    stdin.write('\r');
    await tick();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps a typed name when switching between fieldless kinds', async () => {
    const { stdin, lastFrame, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(LEFT); // local
    await tick();
    await type('Mine');
    stdin.write(LEFT); // home
    await tick();
    expect(lastFrame()).toContain('[home]');
    stdin.write('\r');
    await tick();
    expect(create).toHaveBeenCalledWith(KEY, 'Mine', { kind: 'home' });
  });

  it('requires the new field before creating when switching from a nonempty name', async () => {
    const { stdin, lastFrame, create, type } = setup();
    await tick();
    stdin.write('v');
    await tick();
    stdin.write(LEFT); // local
    await tick();
    await type('Mine');
    stdin.write(RIGHT); // tag: requires a field again
    await tick();
    expect(lastFrame()).toContain('[tag]');
    expect(lastFrame()).not.toContain('name:');
    stdin.write('\r');
    await tick();
    expect(create).not.toHaveBeenCalled();
    stdin.write(LEFT); // local: returns to the name step with the typed name intact
    await tick();
    expect(lastFrame()).toContain('[local]');
    stdin.write('\r');
    await tick();
    expect(create).toHaveBeenCalledWith(KEY, 'Mine', { kind: 'local' });
  });
});
