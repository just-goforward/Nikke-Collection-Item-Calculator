import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseSync, Visitor } from 'oxc-parser';

const catalog = 'shared/d1QuotaEvidence.ts';
const dispatcher = 'forecast-dispatcher';
const dispatcherConfig = `${dispatcher}/wrangler.toml`;
const publisherConfig = 'production-publication/wrangler.jsonc';
const emergencyStop = '.github/workflows/cloudflare-quota-emergency-stop.yml';
const key = 'GITHUB_APP_PRIVATE_KEY';
const active = /(?:^|\/)wrangler\.(?:toml|jsonc)$/;
const rebuild = /(?:^|\/)rebuild\.(.+)\.wrangler\.toml$/;
const evidence = (kind, file, line) => ({ kind, location: `${file}:${line}` });
const lineAt = (text, offset) => text.slice(0, offset).split('\n').length;
const item = (kind, resource, keep, evidence, details = {}) => ({
  kind, resource, classification: keep ? 'still_referenced_keep' : 'safe_candidate_pending_approval', evidence, ...details,
});
const propName = node => node?.name ?? node?.value;
const prop = (object, name) => object?.properties?.find(p => propName(p.key) === name)?.value;

function program(file, text) {
  const parsed = parseSync(file, text, { astType: 'ts', preserveParens: false });
  if (parsed.errors.length) throw Error(`Cannot audit invalid source: ${file}`);
  return parsed.program;
}

const jsoncRoot = (file, text) => program(`${file}.js`, `(${text})`).body[0].expression;

function knownDatabases(text) {
  let entries;
  new Visitor({
    VariableDeclarator({ id, init }) {
      if (id.name !== 'D1_DATABASE_IDS') return;
      entries = (init.expression ?? init).properties.map(({ key, value }) => {
        if (typeof value.value !== 'string') throw Error(`Nonliteral D1 catalog entry: ${catalog}`);
        return { name: propName(key), id: value.value, citation: evidence('catalog', catalog, lineAt(text, key.start)) };
      });
    },
  }).visit(program(catalog, text));
  if (!entries?.length) throw Error(`Missing D1_DATABASE_IDS: ${catalog}`);
  return entries;
}

function tomlFields(text) {
  let section = '';
  const fields = [];
  for (const [i, line] of text.split('\n').entries()) {
    const header = /^\s*\[{1,2}([\w.-]+)\]{1,2}\s*(?:#.*)?$/.exec(line);
    if (header) section = header[1];
    const field = /^\s*(\w+)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(line);
    if (field) fields.push({ section, name: field[1], value: field[2], line: i + 1 });
  }
  return fields;
}

function bindings(file, text) {
  if (file.endsWith('.toml')) return tomlFields(text)
    .filter(f => /^(?:env\.[\w-]+\.)?d1_databases$/.test(f.section) && f.name === 'database_id')
    .map(f => {
      const literal = /^(["'])([^"']+)\1$/.exec(f.value);
      if (!literal) throw Error(`Nonliteral D1 binding: ${file}:${f.line}`);
      return { id: literal[2], citation: evidence('binding', file, f.line) };
    });
  // Parse comments/trailing commas and retain locations without evaluating configuration.
  const root = jsoncRoot(file, text);
  return [root, ...(prop(root, 'env')?.properties ?? []).map(env => env.value)].flatMap(config =>
    (prop(config, 'd1_databases')?.elements ?? []).map(binding => {
      const id = prop(binding, 'database_id');
      if (typeof id?.value !== 'string') throw Error(`Nonliteral D1 binding: ${file}`);
      return { id: id.value, citation: evidence('binding', file, lineAt(text, id.start - 1)) };
    }));
}

function publicationCoverage(read) {
  const config = read(publisherConfig), root = jsoncRoot(publisherConfig, config);
  const dbs = prop(root, 'd1_databases'), worker = prop(root, 'name').value;
  const hasUsageGuard = dbs.elements.some(db => prop(db, 'binding')?.value === 'USAGE_GUARD_DB');
  const stop = read(emergencyStop);
  const lists = [...stop.matchAll(/^[ \t]*scripts\+?=\(([^)]*)\)/gm)];
  if (!lists.length || lists.some(list => !/^[\s\w-]*$/.test(list[1]))) throw Error(`Cannot resolve script targets: ${emergencyStop}`);
  const emergencyStopTarget = lists.some(list => list[1].trim().split(/\s+/).includes(worker));
  return item('publication_guard_coverage', worker, true, [
    evidence('production D1 bindings', publisherConfig, lineAt(config, dbs.start - 1)),
    ...lists.map(list => evidence('emergency-stop target list', emergencyStop, lineAt(stop, list.index))),
  ], { hasUsageGuard, emergencyStopTarget, note: `USAGE_GUARD_DB ${hasUsageGuard ? 'present' : 'absent'}; publisher ${emergencyStopTarget ? 'included in' : 'omitted from'} quota emergency-stop targets.` });
}

function profileReferences(profile) {
  const name = basename(profile), owner = dirname(profile), target = rebuild.exec(name)[1];
  const path = new RegExp(`(?<![\\w.-])${RegExp.escape(profile)}(?![\\w.-])`);
  const escaped = RegExp.escape(name);
  const bare = new RegExp(`(?:^|[^\\w./-])(?:\\./)?${escaped}(?![\\w.-])`);
  const kind = owner === 'site-worker' ? 'site' : owner === 'cloudflare' ? 'stats' : null;
  return line => {
    if (path.test(line) || bare.test(line)) return 'path';
    if (line.includes('/rebuild.${target}.wrangler.toml') && (line.includes(`${owner}/rebuild.`) || line.includes(`"${owner}"`))) return 'deploy template';
    if (kind && (line.includes(`deploy:${kind}-rebuild-${target}`) || line.includes(`scripts/deploy-${kind}.ts rebuild-${target}`))) return 'deploy selector';
  };
}

function secretReferences(file, text) {
  const consumers = new Set(), mentions = new Set();
  const code = /\.[cm]?[jt]sx?$/.test(file) && !/(?:\.d\.ts|[.\/](?:test|spec)\.[^/]+)$|\/(?:__tests__|tests)\//.test(file);
  if (code) {
    const mark = (node, set) => {
      if (propName(node) === key) set.add(lineAt(text, node.start));
    };
    new Visitor({
      MemberExpression(node) { mark(node.property, consumers); },
      ObjectPattern(node) { for (const p of node.properties) mark(p.key, consumers); },
      Literal(node) { mark(node, mentions); },
    }).visit(program(file, text));
  }
  return text.split('\n').flatMap((line, i) => line.includes(key)
    ? [evidence(consumers.has(i + 1) ? 'code consumer' : mentions.has(i + 1) ? 'code literal (review)'
      : /wrangler\.(?:toml|jsonc?)$/.test(file) ? 'configuration reference' : 'reference', file, i + 1)]
    : []);
}

export function auditResources(files, read) {
  const profiles = files.filter(file => rebuild.test(file)).map(path => ({ path, match: profileReferences(path), refs: [] }));
  const workers = new Set(files.filter(file => active.test(file) || file.endsWith('/worker.ts')).map(file => file.split('/')[0]));
  const secrets = new Map([[dispatcher, []]]);
  const bound = [];
  let stopEvidence = [];
  for (const file of files) {
    if (/^scripts\/audit-zombie-resources(?:\.test)?\.mjs$/.test(file)) continue;
    const owner = file.split('/')[0];
    const searchPaths = /^(?:scripts\/|docs\/|\.github\/workflows\/|package\.json$)/.test(file);
    const searchSecret = (workers.has(owner) || owner === 'shared') && /\.(?:[cm]?[jt]sx?|toml|jsonc?|ya?ml|md|sh)$/.test(file);
    if (!searchPaths && !searchSecret && !active.test(file)) continue;
    const text = read(file);
    if (active.test(file)) bound.push(...bindings(file, text));
    if (searchSecret && text.includes(key)) {
      if (!secrets.has(owner)) secrets.set(owner, []);
      secrets.get(owner).push(...secretReferences(file, text));
    }
    if (searchPaths && text.includes('rebuild')) {
      for (const [i, line] of text.split('\n').entries()) {
        for (const profile of profiles) {
          const reference = profile.match(line);
          if (reference) profile.refs.push(evidence(reference, file, i + 1));
        }
      }
    }
    if (file === emergencyStop) {
      const lines = text.split('\n');
      const target = lines.findIndex(line => line.trim() === 'collection-kit-forecast-dispatcher');
      const empty = lines.findIndex(line => line.includes("--data '[]'"));
      if (target !== -1 && empty !== -1) stopEvidence = [evidence('stop target', file, target + 1), evidence('stop payload (not live state)', file, empty + 1)];
    }
  }
  const fields = tomlFields(read(dispatcherConfig));
  const field = (section, name) => {
    const found = fields.find(f => f.section === section && f.name === name);
    if (!found) throw Error(`Missing ${section}.${name}: ${dispatcherConfig}`);
    return found;
  };
  const name = JSON.parse(field('', 'name').value);
  if (name !== 'collection-kit-forecast-dispatcher') throw Error(`Unexpected dispatcher identity: ${dispatcherConfig}`);
  const cron = field('triggers', 'crons'), repoCrons = JSON.parse(cron.value);
  if (!Array.isArray(repoCrons) || !repoCrons.every(value => typeof value === 'string')) throw Error(`Invalid cron list: ${dispatcherConfig}`);
  return {
    scope: 'Static repository evidence only. D1 catalog: D1_DATABASE_IDS; bindings: default wrangler.toml/jsonc including named environments. No live inventory, secret values or cloud calls.',
    items: [
      ...profiles.map(p => item('rebuild_profile', p.path, p.refs.length, [evidence('profile', p.path, 1), ...p.refs])),
      ...Array.from(secrets, ([owner, refs]) => {
        const consumers = refs.filter(r => r.kind === 'code consumer').map(r => r.location);
        return item('worker_secret', `${owner}/${key}`, refs.some(r => r.kind !== 'reference'), [
          ...(owner === dispatcher ? [evidence('worker entry', dispatcherConfig, field('', 'main').line),
            ...fields.filter(f => f.section === 'secrets' && f.name === 'required').map(f => evidence('required secrets', dispatcherConfig, f.line))] : []),
          ...refs,
        ], { consumers, note: consumers.length ? 'Literal code consumer found.' : 'No literal code consumer found; remote secret inventory not checked.' });
      }),
      ...knownDatabases(read(catalog)).map(db => {
        const refs = bound.filter(b => b.id.toLowerCase() === db.id.toLowerCase());
        return item('d1_database', db.id, refs.length, [db.citation, ...refs.map(b => b.citation)], { name: db.name });
      }),
      item('dispatcher_cron', name, repoCrons.length, [evidence('configured production crons', dispatcherConfig, cron.line), ...stopEvidence], {
        repoCrons, reportedProductionCrons: [], mismatchWithReported: repoCrons.length !== 0,
        baseline: 'Empty production schedule reported in the Phase 2 brief, not live-verified.',
      }),
      publicationCoverage(read),
    ],
  };
}

export function markdown(report) {
  return ['# Zombie resource audit (report only)', '', report.scope, '',
    ...report.items.map(i => `- **${i.classification}** \`${i.resource}\`${i.kind === 'dispatcher_cron'
      ? ` — repo ${JSON.stringify(i.repoCrons)}, reported production [] (not live-verified)` : i.note ? ` — ${i.note}` : ''}: ${
      i.evidence.map(e => `${e.kind} \`${e.location}\``).join('; ')}`),
  ].join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === '--json')) throw Error('Usage: node scripts/audit-zombie-resources.mjs [--json]');
  const root = join(import.meta.dirname, '..');
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(file => file && lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile()).sort();
  const regular = new Set(files);
  const report = auditResources(files, file => {
    if (!regular.has(file)) throw Error(`Missing repository file: ${file}`);
    return readFileSync(join(root, file), 'utf8');
  });
  console.log(args[0] === '--json' ? JSON.stringify(report, null, 2) : markdown(report));
}
