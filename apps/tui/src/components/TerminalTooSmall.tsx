import { Box, Text } from 'ink';
import type { ReactElement } from 'react';

import { MIN_TERMINAL_SIZE, useToneProps } from '../theme/index.js';

export interface TerminalTooSmallProps {
  columns: number;
  rows: number;
}

/**
 * Shown instead of the layout when the terminal is below the documented minimum
 * (spec §72) — a friendly message beats a destroyed layout.
 */
export function TerminalTooSmall({ columns, rows }: TerminalTooSmallProps): ReactElement {
  const toneColor = useToneProps();
  return (
    <Box flexDirection="column">
      <Text {...toneColor('warn')} bold>
        This terminal is a little too small for Patches.
      </Text>
      <Text {...toneColor('muted')} dimColor>
        Need at least {MIN_TERMINAL_SIZE.columns}x{MIN_TERMINAL_SIZE.rows}; this one is {columns}x
        {rows}.
      </Text>
      <Text {...toneColor('muted')} dimColor>
        Resize the window and Patches will redraw itself. Press q or Ctrl+C to quit.
      </Text>
    </Box>
  );
}
