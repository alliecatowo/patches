import { present } from '../api/present.js';
import { FILTER_ACTION } from '../api/wire/enums.js';
import { toDate } from '../api/wire/time.js';
import type { Post } from '../api/wire/types.js';
import { Box, Text } from 'ink';
import type { ReactElement } from 'react';

import { describeFilteredBy } from '../format/filtered-by.js';
import { formatRelativeTime } from '../format/relative-time.js';
import { RichBody } from '../format/rich-text.js';
import { sanitizeForTerminal } from '../format/sanitize.js';
import { tone, useThemeDefinition } from '../theme/index.js';
import { usePlainMode } from '../theme/plain-mode.js';
import { MediaAttachments } from './MediaAttachments.js';
import { Nameplate } from './Nameplate.js';
import { BODY_INDENT_COLS, measurePostBody } from './post-height.js';

/**
 * Marks a reposted-by/quoted actor whose `Actor.isLocal` is `false` (P18-009). Plain text —
 * carries no colour/glyph of its own — so it renders identically under plain mode and needs no
 * separate plain-mode branch, unlike the cosmetics `usePlainMode()` gates elsewhere in this
 * file.
 */
const REMOTE_ORIGIN_SUFFIX = ' (remote)';

export interface PostRowProps {
  post: Post;
  /** Highlights the row when it is the list's current selection. */
  selected?: boolean;
  /** Reveals `post.content_warning`-gated content — off by default (B-018/P3-003). */
  revealed?: boolean;
  /** Columns this row may use. Single-line rows are hard-clipped to it and the body
   * wraps inside it, so the row's height always matches what
   * `measurePostRowHeight` predicted — an unmeasured soft-wrap is what corrupts
   * Ink's frame diff (see `format/measure.ts`). */
  width?: number;
  /** Expands a body beyond the default measured eight-row preview. */
  expanded?: boolean;
}

/**
 * Mirrors Chalk/`supports-color` precedence: a non-empty `FORCE_COLOR` wins (`'0'`/`'false'`
 * disables colour, any other non-empty value enables it); otherwise `NO_COLOR` or `TERM=dumb`
 * disables colour.
 */
function isNoColorEnv(): boolean {
  const forceColor = process.env.FORCE_COLOR?.trim().toLowerCase();
  if (forceColor !== undefined && forceColor !== '') {
    return forceColor === '0' || forceColor === 'false';
  }
  return (process.env.NO_COLOR ?? '') !== '' || process.env.TERM === 'dumb';
}

/**
 * One post in a timeline: author, relative time, body.
 *
 * `wrap="wrap"` (Ink's default) is used deliberately, never `"truncate"` — a
 * truncated line silently drops text a reader never asked to lose, and (per
 * `.claude/rules/tui.md`) `"truncate"` corrupts Kitty placeholder rows once
 * images share this component (spec §73–76).
 */
export function PostRow({
  post,
  selected = false,
  revealed = false,
  width,
  expanded = false,
}: PostRowProps): ReactElement {
  const themeDefinition = useThemeDefinition();
  const plain = usePlainMode();
  const noColor = isNoColorEnv();
  const isMono = themeDefinition.name === 'mono';
  const stripColor = isMono || noColor;
  const accentColor = stripColor ? undefined : tone('accent');
  const mutedColor = stripColor ? undefined : tone('muted');
  const warnColor = stripColor ? undefined : tone('warn');
  // True under `mono`, delegated `terminal`, or `NO_COLOR=1` — anywhere `accent`
  // cannot be painted to distinguish the focused row by colour alone.
  const isColorlessTheme = accentColor === undefined;
  const accentProps = accentColor === undefined ? {} : { color: accentColor };
  const mutedProps = mutedColor === undefined ? {} : { color: mutedColor };
  const warnProps = warnColor === undefined ? {} : { color: warnColor };
  const rawNameplate = post.author?.nameplate;
  const authorNameplate =
    stripColor && present(rawNameplate)
      ? { ...rawNameplate, nameColor: '' }
      : (rawNameplate ?? undefined);
  const countsColor =
    present(post.viewerState) && post.viewerState.liked ? accentColor : mutedColor;
  const countsColorProps = countsColor === undefined ? {} : { color: countsColor };
  const createdAt = toDate(post.createdAt);
  const when = present(createdAt) ? formatRelativeTime(createdAt) : '';
  const handle = post.author?.handle ?? post.author?.id ?? 'unknown';
  const hasWarning = !post.deleted && post.contentWarning !== '';
  const bodyText = post.body === '' ? post.linkUrl : post.body;
  const bodyWidth = Math.max(1, (width ?? 40) - BODY_INDENT_COLS);
  const quoted = present(post.quotedPost) ? post.quotedPost : undefined;
  const repostHandles = post.repostedBy
    .map((actor) => {
      const raw = actor.handle || actor.id;
      if (raw === '') return undefined;
      const label = `@${sanitizeForTerminal(raw)}`;
      // The wire only carries `Actor.isLocal` today, not the reposter's home-server domain
      // (P18-009 filed B-171 to add it) — a bare `@handle` here would silently read as a
      // local account, so a remote reposter always gets this suffix even though it can't yet
      // name which instance (spec §180.1/§192: a repost's provenance must stay visible).
      return actor.isLocal ? label : `${label}${REMOTE_ORIGIN_SUFFIX}`;
    })
    .filter((value): value is string => value !== undefined);
  const remainingReposters = Math.max(0, post.repostedByTotal - repostHandles.length);
  const repostAttribution =
    repostHandles.length === 0
      ? ''
      : `↻ ${repostHandles.join(', ')}${remainingReposters > 0 ? ` +${String(remainingReposters)}` : ''} reposted`;
  // The viewer's actual mode (P12-128): rich and quiet wrap identically (quiet only
  // hides *other* actors' cosmetics, never the body's own layout), only plain mode
  // reflows the source markers, so measuring anything but the mode about to draw is
  // what reserves rows a decorated body never fills, or under-counts a plain one.
  const bodyMeasurement = measurePostBody(post, width ?? 40, expanded, plain);
  // §198.3/§199.3: `hide` never reaches the client, so only `collapse`/`warn` are ever
  // seen here. `collapse` folds the body behind one muted line until `v` expands it
  // (the same per-row `expanded` toggle a long body already folds behind); `warn`
  // always renders the provenance line above the untouched body.
  const filteredByLine = describeFilteredBy(post.filteredBy);
  const filterAction = present(post.filteredBy) ? post.filteredBy.action : undefined;
  const isFilterCollapsed = filteredByLine !== undefined && filterAction === FILTER_ACTION.COLLAPSE;
  const isFilterWarned = filteredByLine !== undefined && filterAction === FILTER_ACTION.WARN;
  const showProvenanceLine = filteredByLine !== undefined && (isFilterWarned || isFilterCollapsed);

  return (
    <Box flexDirection="column" flexShrink={0} marginBottom={1} width={width} overflow="hidden">
      {repostAttribution === '' ? null : (
        <Text {...mutedProps} wrap="truncate-end">
          {repostAttribution}
        </Text>
      )}
      <Box overflow="hidden" flexShrink={0} height={1}>
        {/* Coloured rich themes mark the selected row with bold + accent alone; plain
            mode uses a `> ` gutter (spec table §2.7), and colourless themes (`mono`,
            delegated `terminal`, or `NO_COLOR=1`) render a bold `› ` cursor so keyboard
            focus stays unmistakable with zero colour. */}
        {plain ? (
          <Text>{selected ? '> ' : '  '}</Text>
        ) : isColorlessTheme ? (
          <Text bold={selected}>{selected ? '› ' : '  '}</Text>
        ) : null}
        <Nameplate
          handle={handle}
          nameplate={authorNameplate}
          bold={selected}
          fallbackColor={selected ? accentColor : undefined}
        />
        {present(post.community) ? (
          <Text {...accentProps}> · c/{sanitizeForTerminal(post.community.name)}</Text>
        ) : null}
        {when === '' ? null : <Text {...mutedProps}> · {when}</Text>}
        {present(post.editedAt) ? <Text {...mutedProps}> · edited</Text> : null}
        {/* Labels from labelers the viewer subscribes to (spec §200.3/§203) — compact
            bracketed chips after attribution, same header row so no extra height
            budget is needed and they draw identically in plain mode. */}
        {post.labels.length === 0 ? null : (
          <Text {...mutedProps}>
            {' '}
            {post.labels.map((label) => `[${sanitizeForTerminal(label.value)}]`).join(' ')}
          </Text>
        )}
      </Box>
      {post.deleted ? (
        <Text {...mutedProps}>[deleted]</Text>
      ) : isFilterCollapsed && !expanded ? (
        <Text {...mutedProps} wrap="truncate-end">
          {filteredByLine} — press v to expand
        </Text>
      ) : hasWarning && !revealed ? (
        <Text {...warnProps} wrap="truncate-end">
          ⚠ {sanitizeForTerminal(post.contentWarning)} — press v to reveal
        </Text>
      ) : (
        <>
          {showProvenanceLine ? (
            <Text {...mutedProps} wrap="truncate-end">
              {filteredByLine}
            </Text>
          ) : null}
          {hasWarning ? (
            <Text {...warnProps} wrap="truncate-end">
              ⚠ {sanitizeForTerminal(post.contentWarning)}
            </Text>
          ) : null}
          <Box
            flexDirection="column"
            height={bodyMeasurement.rows}
            flexShrink={0}
            marginLeft={BODY_INDENT_COLS}
            overflow="hidden"
          >
            <RichBody text={bodyText} width={bodyWidth} maxRows={bodyMeasurement.rows} />
          </Box>
          {bodyMeasurement.folded ? <Text {...mutedProps}>… press v to expand</Text> : null}
          <MediaAttachments
            attachments={post.media}
            maxCols={Math.min(40, Math.max(12, (width ?? 40) - 2))}
            inline={selected}
          />
          {quoted === undefined ? null : <QuotedPost post={quoted} stripColor={stripColor} />}
        </>
      )}
      {present(post.counts) ? (
        <Text wrap="truncate-end" {...countsColorProps}>
          {present(post.viewerState) && post.viewerState.liked ? '♥' : '♡'} {post.counts.likes} ·{' '}
          {post.counts.replies} {post.counts.replies === 1 ? 'reply' : 'replies'}
          {post.counts.reposts > 0 ? ` · ↻ ${String(post.counts.reposts)}` : ''}
          {post.counts.quotes > 0 ? ` · ❝ ${String(post.counts.quotes)}` : ''}
          {present(post.viewerState) && post.viewerState.reposted ? ' · reposted' : ''}
          {present(post.viewerState) && post.viewerState.bookmarked ? ' · ★ bookmarked' : ''}
        </Text>
      ) : null}
    </Box>
  );
}

/** A quote is a pointer preview, never a recursively rendered post. Keeping it to
 * three measured rows makes deeply nested quote chains impossible and keeps a
 * timeline resize from changing navigation state (spec §180/§188).
 *
 * `post.quotedPost` (i.e. a quote of a quote) is deliberately never read here — the server
 * only ever populates one level (see `Post.quoted_post`'s proto comment), but this component
 * doesn't rely on that promise: it renders only `post`'s own author/body, so even a
 * maliciously/incorrectly deep-nested fixture can't recurse past this one bounded box
 * (P18-009).
 *
 * §180.2: an unverifiable or policy-violating quote ingests server-side as a plain post, so
 * `quotedPost` is unset for it — this component only ever draws when the server already
 * treated the link as a verified, endorsed quote. There is no separate "unverified" branch to
 * render here on purpose.
 */
function QuotedPost({ post, stripColor }: { post: Post; stripColor: boolean }): ReactElement {
  const mutedColor = stripColor ? undefined : tone('muted');
  const mutedProps = mutedColor === undefined ? {} : { color: mutedColor };
  const handle = post.author?.handle ?? post.author?.id ?? 'unknown';
  const isRemote = present(post.author) && !post.author.isLocal;
  const body = post.deleted ? '[deleted]' : post.body === '' ? post.linkUrl : post.body;
  const rawNameplate = post.author?.nameplate;
  const quotedNameplate =
    stripColor && present(rawNameplate)
      ? { ...rawNameplate, nameColor: '' }
      : (rawNameplate ?? undefined);
  return (
    <Box flexDirection="column" height={3} flexShrink={0} overflow="hidden" marginTop={1}>
      {/* B-129: the quoted author's nameplate renders here too — a name appears, the
          nameplate appears (§173), same as the row header above. */}
      <Text {...mutedProps} wrap="truncate-end">
        ┌ quoted <Nameplate handle={handle} nameplate={quotedNameplate} />
        {isRemote ? REMOTE_ORIGIN_SUFFIX : ''}
      </Text>
      <Text wrap="truncate-end">│ {sanitizeForTerminal(body)}</Text>
      <Text {...mutedProps}>└ Enter opens the thread</Text>
    </Box>
  );
}
