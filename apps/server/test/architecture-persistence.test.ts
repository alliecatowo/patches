import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * The ADR 0039 persistence rules, enforced by scanning server and worker sources (#348).
 *
 * The rules are stated in issues #93, #348 and #350; the repository-layer ADR they cite as
 * `docs/decisions/0039-repository-layer.md` is not in this repository.
 *
 * - Rule 1: a function handed an `EntityManager` never opens `dataSource.transaction()` (that
 *   takes a second pooled connection and can deadlock against the caller's), and controllers,
 *   guards and interceptors never open one.
 * - Rule 3: a server module writes only the entities it owns (`OWNERS`).
 * - Rule 5: every raw `.query()` carries a comment directly above it.
 * - `@InjectRepository` is foreclosed: it silently escapes transactions.
 *
 * Limits: rule 3 sees writes through an `EntityManager`, `Repository` (or subclass) or query
 * builder, not writes made in raw SQL. It covers `apps/server` only: the worker is a separate
 * process with no modules, so no ownership applies to it (#350 scopes the same way). Calls on
 * `any`-typed values, or on a raw driver or pool, are invisible to every rule.
 */
const repoRoot = join(__dirname, '../../..');

const listSources = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => join(dir, name));

const files = ['apps/server/src', 'apps/worker/src'].flatMap((dir) =>
  listSources(join(repoRoot, dir)),
);

const config = ts.readConfigFile(join(repoRoot, 'apps/server/tsconfig.json'), (path) =>
  ts.sys.readFile(path),
);
if (config.error) {
  throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
}
const { options } = ts.parseJsonConfigFileContent(
  config.config,
  ts.sys,
  join(repoRoot, 'apps/server'),
);
const program = ts.createProgram(files, options);
const checker = program.getTypeChecker();

const WRITES = new Set([
  'save',
  'insert',
  'update',
  'delete',
  'remove',
  'upsert',
  'softDelete',
  'softRemove',
  'restore',
  'recover',
  'increment',
  'decrement',
  'clear',
]);

interface Write {
  module: string;
  entity: string;
  where: string;
}

const writes: Write[] = [];
const unresolved: string[] = [];

const TYPEORM_KINDS = ['DataSource', 'EntityManager', 'QueryRunner', 'Repository'];

/** The TypeORM class `type` is, or extends, with the matching (base) type. */
const typeormKind = (type: ts.Type): { kind: string; type: ts.Type } | undefined => {
  const own = checker.getNonNullableType(type);
  const name = own.getSymbol()?.getName();
  if (name && (TYPEORM_KINDS.includes(name) || name.endsWith('QueryBuilder'))) {
    return { kind: name, type: own };
  }
  const target = (own as ts.TypeReference).target ?? own;
  if (!target.isClassOrInterface()) return undefined;
  for (const base of checker.getBaseTypes(target)) {
    const found = typeormKind(base);
    if (found) return found;
  }
  return undefined;
};

/** `Post`, `Post[]`, `DeepPartial<Post>` or the class `Post` itself → `'Post'`. */
const entityName = (node: ts.Expression): string | undefined => {
  let type = checker.getNonNullableType(checker.getTypeAtLocation(node));
  type = type.getConstructSignatures()[0]?.getReturnType() ?? type;
  if (checker.isArrayType(type)) {
    type = checker.getTypeArguments(type as ts.TypeReference)[0] ?? type;
  }
  const symbol = type.getSymbol();
  const fromDatabase = symbol?.declarations?.some((d) =>
    d.getSourceFile().fileName.includes('/packages/database/'),
  );
  return fromDatabase ? symbol?.getName() : undefined;
};

const repositoryEntity = (type: ts.Type): string | undefined =>
  checker
    .getTypeArguments(type as ts.TypeReference)[0]
    ?.getSymbol()
    ?.getName();

/** The entity a `createQueryBuilder()...insert()/update()/delete()` chain targets. */
const queryBuilderTarget = (call: ts.CallExpression): string | undefined => {
  // Walk out to the end of the chain, then back in, looking for the call naming the target.
  let outer: ts.Expression = call;
  while (ts.isPropertyAccessExpression(outer.parent) && ts.isCallExpression(outer.parent.parent)) {
    outer = outer.parent.parent;
  }
  let node: ts.Expression = outer;
  while (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const name = node.expression.name.text;
    const [first] = node.arguments;
    if (first && ['into', 'update', 'from', 'createQueryBuilder'].includes(name)) {
      const entity = entityName(first);
      if (entity) return entity;
    }
    node = node.expression.expression;
    // `repository.createQueryBuilder()` names its target by the repository's type.
    const receiverType = checker.getTypeAtLocation(node);
    const repository = typeormKind(receiverType);
    if (name === 'createQueryBuilder' && repository?.kind === 'Repository') {
      return repositoryEntity(repository.type);
    }
  }
  return undefined;
};

/** Does `fn` declare a parameter typed (at least partly) `EntityManager`? */
const takesManager = (fn: ts.SignatureDeclaration): boolean =>
  fn.parameters.some((parameter) => {
    const type = checker.getNonNullableType(checker.getTypeAtLocation(parameter));
    return (type.isUnion() ? type.types : [type]).some((member) => {
      const kind = typeormKind(member)?.kind;
      if (kind) return kind === 'EntityManager';
      // A manager carried in an options object.
      return member
        .getProperties()
        .some(
          (property) =>
            typeormKind(checker.getTypeOfSymbolAtLocation(property, parameter))?.kind ===
            'EntityManager',
        );
    });
  });

/** `dataSource.transaction()` or `dataSource.manager.transaction()`: a new pooled connection. */
const opensConnection = (receiver: ts.Expression): boolean =>
  typeormKind(checker.getTypeAtLocation(receiver))?.kind === 'DataSource' ||
  (ts.isPropertyAccessExpression(receiver) &&
    receiver.name.text === 'manager' &&
    typeormKind(checker.getTypeAtLocation(receiver.expression))?.kind === 'DataSource');

/** Is there an explanatory comment (not just a tool directive) in the block ending at `end`? */
const explained = (lines: string[], end: number): boolean => {
  for (let index = end; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (!/^(\/\/|\/\*|\*)/.test(line)) return false;
    const text = line.replace(/^[/* ]+|\*\/$/g, '').trim();
    if (text && !/^(eslint|prettier|@ts-|istanbul|v8 |c8 )/.test(text)) return true;
  }
  return false;
};

const unresolvedImports: string[] = [];
let workerTransactions = 0;
const rule1Nested: string[] = [];
const rule1Adapters: string[] = [];
const rule5: { file: string; where: string }[] = [];
const injectRepository: string[] = [];

for (const source of program.getSourceFiles()) {
  if (!files.includes(source.fileName)) continue;
  const file = relative(repoRoot, source.fileName);
  // Server code outside `modules/` owns nothing, so any write there is foreign.
  const module = file.startsWith('apps/server/')
    ? (/\/modules\/([^/]+)\//.exec(file)?.[1] ?? 'non-module code')
    : undefined;
  const lines = source.text.split('\n');
  const lineOf = (node: ts.Node): number =>
    source.getLineAndCharacterOfPosition(node.getStart()).line + 1;

  for (const statement of source.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      !checker.getSymbolAtLocation(statement.moduleSpecifier) &&
      statement.importClause
    ) {
      unresolvedImports.push(`${file}: ${statement.moduleSpecifier.getText()}`);
    }
  }

  const visit = (node: ts.Node, inManagerFunction: boolean): void => {
    if (ts.isFunctionLike(node)) {
      inManagerFunction ||= takesManager(node);
    }
    if (ts.isDecorator(node) && node.getText().startsWith('@InjectRepository')) {
      injectRepository.push(`${file}:${lineOf(node)}`);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { expression: receiver, name } = node.expression;
      const receiverType = checker.getTypeAtLocation(receiver);
      const typeorm = typeormKind(receiverType);
      const kind = typeorm?.kind;
      const where = `${file}:${lineOf(name)}`;

      if (['transaction', 'createQueryRunner'].includes(name.text) && opensConnection(receiver)) {
        if (file.startsWith('apps/worker/')) workerTransactions += 1;
        if (inManagerFunction) rule1Nested.push(where);
        if (/\.(controller|guard|interceptor)\.ts$/.test(file)) rule1Adapters.push(where);
      }

      if (name.text === 'query' && TYPEORM_KINDS.includes(kind!)) {
        // The comment must sit directly above the statement that makes the call.
        // A class property or concise arrow has no statement of its own.
        let statement: ts.Node = node;
        while (
          !ts.isStatement(statement) &&
          !ts.isPropertyDeclaration(statement) &&
          !(ts.isArrowFunction(statement) && !ts.isBlock(statement.body))
        ) {
          statement = statement.parent;
        }
        if (!explained(lines, lineOf(statement) - 2) && !explained(lines, lineOf(name) - 2)) {
          rule5.push({ file, where });
        }
      }

      if (module && WRITES.has(name.text)) {
        const [first] = node.arguments;
        let entity: string | undefined;
        let isWrite = true;
        if (kind === 'EntityManager') {
          entity = first && entityName(first);
        } else if (kind === 'Repository') {
          entity = repositoryEntity(typeorm!.type);
        } else if (kind?.endsWith('QueryBuilder')) {
          entity = queryBuilderTarget(node);
        } else {
          isWrite = false; // `Map.delete`, `hash.update`, …
        }
        if (isWrite && entity) writes.push({ module, entity, where });
        else if (isWrite) unresolved.push(where);
      }
    }
    ts.forEachChild(node, (child) => visit(child, inManagerFunction));
  };
  visit(source, false);
}

/** Which server module may write each entity: the owners #350 names, else the only writer. */
const OWNERS: Record<string, readonly string[]> = {
  actors: ['Actor', 'ActorFlair', 'ActorPrivacyPrefs'],
  appeals: ['Appeal'],
  auth: [
    'AuthCode',
    'Credential',
    'Invite',
    'RefreshToken',
    'SshLoginChallenge',
    'User',
    'WebauthnChallenge',
  ],
  communities: ['Community', 'CommunityBan', 'CommunityInvite', 'CommunityMember'],
  e2ee: [
    'E2eeDeviceIdentity',
    'E2eeDeviceLinkOffer',
    'E2eeDeviceRoster',
    'E2eeGroupControlEvent',
    'E2eeIdentityRoot',
    'E2eeLogicalMessage',
    'E2eeMailboxEnvelope',
    'E2eeOneTimePrekey',
    'E2eeOneTimePrekeyKeyId',
    'E2eeReportEvidence',
    'E2eeReportEvidenceItem',
    'E2eeSignedPrekey',
  ],
  federation: ['FederationKey', 'InboxActivity'],
  'filter-lists': [
    'FilterList',
    'FilterListEntry',
    'FilterListException',
    'FilterListSubscription',
  ],
  filters: ['Filter', 'FilterScope', 'FilterTerm'],
  graph: ['Block', 'Follow', 'FollowRequest', 'Mute'],
  labels: ['Label', 'Labeler', 'LabelerSubscription', 'LabelerSubscriptionAction'],
  media: ['Media'],
  messages: ['Conversation', 'ConversationMember'],
  moderation: ['Report'],
  notifications: ['Notification'],
  onboarding: ['InviteRequest'],
  pages: ['GuestbookEntry', 'Page', 'PageRevision'],
  posts: [
    'Bookmark',
    'Like',
    'PinnedPost',
    'Post',
    'PostEdit',
    'PostMedia',
    'QuoteAuthorization',
    'Repost',
  ],
  privacy: ['AccountDeletionRequest', 'AccountExport'],
  tags: ['PostTag', 'Tag', 'TagMute'],
};

/** The transactional outbox (ADR 0004): every module enqueues in its own commit. */
const SHARED_ENTITIES = ['OutboxJob'];

/**
 * Foreign writes that predate this test, pending triage in #350. `[module, entity, number of
 * write sites, why]`. The counts are exact: a new site fails, and so does a removed one, so
 * the entry shrinks with the code. Do not add entries for new code; call the owning module.
 */
const FOREIGN_WRITES: [string, string, number, string][] = [
  ['auth', 'Actor', 2, 'Account creation writes the actor alongside the user.'],
  ['auth', 'ActorPrivacyPrefs', 1, 'Account creation writes default privacy preferences.'],
  ['auth', 'Notification', 2, 'Security notices written in the auth transaction.'],
  ['communities', 'Post', 1, 'Community moderation writes a post.'],
  ['e2ee', 'Conversation', 2, 'messages/e2ee co-ownership is undecided (#350).'],
  ['e2ee', 'ConversationMember', 4, 'messages/e2ee co-ownership is undecided (#350).'],
  ['federation', 'Actor', 2, 'Ingress adapter: materialises remote actors.'],
  ['federation', 'Follow', 3, 'Ingress adapter: applies remote follow activities.'],
  ['federation', 'FollowRequest', 1, 'Ingress adapter: applies remote follow requests.'],
  ['federation', 'Like', 2, 'Ingress adapter: applies remote likes.'],
  ['federation', 'Post', 5, 'Ingress adapter: materialises remote posts.'],
  ['federation', 'PostTag', 1, 'Ingress adapter: tags remote posts.'],
  ['federation', 'QuoteAuthorization', 1, 'Ingress adapter: records remote quote approval.'],
  ['federation', 'Repost', 2, 'Ingress adapter: applies remote reposts.'],
  ['federation', 'Tag', 1, 'Ingress adapter: creates tags seen on remote posts.'],
  ['moderation', 'Block', 2, 'GraphService only reads blocks; moderation writes them.'],
  ['moderation', 'Follow', 1, 'Blocking severs the follow in the same transaction.'],
  ['moderation', 'Mute', 2, 'GraphService only reads mutes; moderation writes them.'],
  ['onboarding', 'Actor', 1, 'Demo sandbox seeds its own throwaway accounts.'],
  ['onboarding', 'User', 1, 'Demo sandbox seeds its own throwaway accounts.'],
  ['pages', 'Report', 1, 'Guestbook entry reporting files a report.'],
  ['privacy', 'ActorPrivacyPrefs', 3, 'Privacy settings live on an actors-owned row.'],
  ['reactions', 'Bookmark', 2, 'Facade over posts-owned rows; reactions owns no entity.'],
  ['reactions', 'Like', 2, 'Facade over posts-owned rows; reactions owns no entity.'],
  ['reactions', 'Repost', 2, 'Facade over posts-owned rows; reactions owns no entity.'],
];

/**
 * `.query()` calls that predate this test and have no comment directly above them:
 * `[file under apps/server/src, number of call sites, what the SQL is]`. Counts are exact.
 */
const UNCOMMENTED_QUERIES: [string, number, string][] = [
  ['modules/auth/db-rate-limit-store.service.ts', 2, 'Atomic bucket upsert and expiry sweep.'],
  ['modules/e2ee/prekey.service.ts', 1, 'Per-device prekey drain-budget count.'],
  ['modules/feeds/feed.service.ts', 1, 'Tag-mute existence check.'],
  ['modules/filters/filter-matching.ts', 1, 'Batched tag lookup for filter matching.'],
  ['modules/labels/label-seed.service.ts', 1, 'Seeding advisory lock.'],
  ['modules/moderation/notice-projection.ts', 2, 'Audit-log notice projections.'],
  ['modules/onboarding/demo-sandbox.service.ts', 7, 'Demo sandbox back-dating and purge.'],
  ['modules/system/health.service.ts', 1, '`SELECT 1` readiness ping.'],
];

const failures = (rule: number, sites: string[]): string[] =>
  sites.map((site) => `${site} violates ADR 0039 rule ${rule}`);

/** Messages for every key whose site count differs from what `allowed` records. */
const againstAllowlist = (
  rule: number,
  found: Map<string, string[]>,
  allowed: Map<string, number>,
): string[] =>
  [...new Set([...found.keys(), ...allowed.keys()])].flatMap((key) => {
    const sites = found.get(key) ?? [];
    const expected = allowed.get(key) ?? 0;
    if (sites.length === expected) return [];
    if (sites.length < expected) {
      return [
        `ADR 0039 rule ${rule}: the allowlist records ${expected} site(s) for "${key}" but ${sites.length} exist; lower or remove the entry`,
      ];
    }
    return failures(rule, sites).map((message) => `${message} (${key}; ${expected} allowlisted)`);
  });

const group = (entries: [string, string][]): Map<string, string[]> => {
  const grouped = new Map<string, string[]>();
  for (const [key, where] of entries) grouped.set(key, [...(grouped.get(key) ?? []), where]);
  return grouped;
};

describe('ADR 0039 persistence rules', () => {
  // Guards against a vacuous pass: with unresolved types the scan would find nothing.
  it('sees the sources it is meant to check', () => {
    expect(writes.length).toBeGreaterThan(100);
    expect(unresolved, 'writes whose target entity the scan cannot determine').toEqual([]);
  });

  // The worker is checked under the server's tsconfig; `any` types would pass every rule.
  it('resolves the types of server and worker sources', () => {
    expect(unresolvedImports).toEqual([]);
    expect(workerTransactions).toBeGreaterThan(0);
  });

  it('rule 1: no nested transaction in a function that takes an EntityManager', () => {
    expect(failures(1, rule1Nested)).toEqual([]);
  });

  it('rule 1: no transaction in a controller, guard or interceptor', () => {
    expect(failures(1, rule1Adapters)).toEqual([]);
  });

  it('rule 3: modules write only the entities they own', () => {
    const foreign = writes.filter(
      ({ module, entity }) =>
        !SHARED_ENTITIES.includes(entity) && !OWNERS[module]?.includes(entity),
    );
    expect(
      againstAllowlist(
        3,
        group(foreign.map((w) => [`${w.module} writes ${w.entity}`, w.where])),
        new Map(FOREIGN_WRITES.map(([m, e, count]) => [`${m} writes ${e}`, count])),
      ),
    ).toEqual([]);
  });

  it('rule 5: every raw query has a comment above it', () => {
    expect(
      againstAllowlist(
        5,
        group(rule5.map(({ file, where }) => [file, where])),
        new Map(UNCOMMENTED_QUERIES.map(([file, count]) => [`apps/server/src/${file}`, count])),
      ),
    ).toEqual([]);
  });

  it('never uses @InjectRepository (ADR 0039)', () => {
    expect(injectRepository.map((site) => `${site} uses @InjectRepository (ADR 0039)`)).toEqual([]);
  });
});
