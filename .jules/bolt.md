## 2025-05-18 - Fast-path character scans for string sanitization and UTF-8 encoding

**Learning:** Running multiple global regex `.replace()` passes (or `TextEncoder.encode()`) on string validation primitives creates significant CPU and garbage collection overhead even when inputs are clean. Performing an O(N) `charCodeAt()` scan first allows clean text (>90-95% of inputs) to bypass allocations and regex execution entirely.

**Action:** Before applying multi-pass regex replacements or object allocations on high-frequency string transformers, write an O(N) `charCodeAt()` fast path to return clean string inputs directly with zero allocations.

## 2026-03-30 - Pre-allocate byte string and ANSI SGR lookups for terminal art rendering

**Learning:** Rendering terminal art (e.g. half-block images in `@patches/terminal-media`) calls `fgColor` and `bgColor` thousands of times per frame. Doing inline string formatting (`String(r)` or `\x1b[38;5;${idx}m`) and math (`Math.round((v / 255) * 5)`) generates thousands of small string allocations and CPU overhead per render.
**Action:** Pre-allocate static lookup tables for 0..255 byte strings (`BYTE_STRINGS`), color cube quantization (`CUBE_5`), and 256-color SGR escape strings (`ANSI_256_FG`, `ANSI_256_BG`).

## 2026-08-18 - Synchronizing parser optimizations across duplicated TUI and package modules

**Learning:** Post body markup parser logic is intentionally duplicated in `apps/tui/src/format/markup.ts` and `@patches/markup` (`packages/markup/src/markup.ts`). When optimizing parsing functions like `parseInline`, `extractMentions`, or `extractTags`, both files must be updated together to ensure TUI timeline rendering and backend/web markup parsing remain in sync and share fast-path performance gains.

**Action:** Whenever profiling or optimizing `parseInline` or related markup utilities in TUI, check `packages/markup/src/markup.ts` and apply equivalent trigger-based fast paths.
