#!/usr/bin/env node
// ämtli: `aemtli run <recipe>` in a CronJob, `aemtli web` for the UI.
import { readFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { runRecipe } from '../src/run/runner.mjs';
import { runJob } from '../src/run/job.mjs';
import { startServer } from '../src/web/server.mjs';
import { createK8s, CATCH_UP } from '../src/web/k8s.mjs';
import { createCatchUp } from '../src/web/catch-up.mjs';
import { createAccessVerifier } from '../src/web/auth.mjs';
import { createChatBroker } from '../src/web/chats.mjs';
import { renderMarkdown } from '../src/web/markdown.mjs';
import { startModelProxy } from '../src/proxy/model-proxy.mjs';
import { startGateway } from '../src/gateway/server.mjs';
import { createKanban, kanbanTools } from '../src/mcp/kanban.mjs';
import { createRecipes, recipeTools } from '../src/mcp/recipes.mjs';
import { createFixes, fixTools } from '../src/mcp/fixes.mjs';
import { createGitHub, githubTools } from '../src/mcp/github.mjs';
import { createAppAuth } from '../src/mcp/github-app.mjs';
import { createTransport, transportTools } from '../src/mcp/transport.mjs';
import { createCluster, createKubeApi, clusterTools, namespaces } from '../src/mcp/cluster.mjs';
import { serveStdio } from '../src/mcp/stdio.mjs';
import { parseGateways, createGatewayClient, createNotifier, createPush } from '../src/web/approvals.mjs';
import { createWebPush, loadVapidKey } from '../src/web/webpush.mjs';
import { createNotify, startNotifyServer } from '../src/web/notify.mjs';
import { createLogger, logFormat, gatewayName } from '../src/log.mjs';
import { exitCodeFor, exitCodeForError } from '../src/run/exit.mjs';
import { stopOnSignal, wantsStream, graceMs } from '../src/shutdown.mjs';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const env = process.env;

const [command, ...rest] = process.argv.slice(2);

// One line per event to stdout, where a pod's log goes: JSON with fields in a
// pod, plain text on a terminal (src/log.mjs). An MCP server on stdio speaks
// its protocol on stdout, so its lines go to stderr, as JSON for the gateway
// that reads them.
const onStdio = /^mcp-(?!gateway$)/.test(command ?? '');
const log = createLogger({
  component: command ?? 'aemtli',
  format: onStdio ? 'json' : logFormat(env),
  write: line => (onStdio ? process.stderr : process.stdout).write(line),
});

/** Says why nothing can start (a setting that is missing or wrong) and ends with 2. */
function stop(message) {
  log(message, { level: 'error' });
  process.exit(2);
}

// What nothing caught: one line with the stack, then out with 1, as node
// would have left by itself, only that the line can be found afterwards.
for (const event of ['uncaughtException', 'unhandledRejection']) {
  process.on(event, err => {
    log(`${event}: ${err?.message ?? err}`, { level: 'error', error: err });
    process.exit(1);
  });
}

/** The run statuses that are not a failure of the run itself. */
const DONE = new Set(['succeeded', 'degraded']);

/** How long a server may take to finish its calls when told to stop. */
function grace() {
  try {
    return graceMs(env);
  } catch (err) {
    return stop(err.message);
  }
}

/**
 * Ends a run that threw instead of resolving with a record: with 2 when
 * nothing ran (a missing recipe file, a bad name), with 75 when the run could
 * not be written down, which a second pod may well manage (src/run/exit.mjs).
 */
function unrecorded(err) {
  log(err.message, { level: 'error', ...(err.code ? { code: err.code } : {}) });
  process.exit(exitCodeForError(err));
}

/**
 * How a run ended, as the fields of its last log line. Why it failed is on
 * its page: the reason is the job's or goose's own text and may repeat what
 * they read, which is not for a log.
 */
const ended = record => ({
  recipe: record.recipe, run: record.id, status: record.status, ms: record.durationMs, tokens: record.tokens?.total ?? 0,
  ...(record.problems?.length ? { problems: record.problems.length } : {}),
  ...(DONE.has(record.status) ? {} : { level: 'error' }),
});

/** Reads a required setting or stops with a message naming it. */
function required(name) {
  if (!env[name]) {
    stop(`${name} must be set`);
  }
  return env[name];
}

/** AEMTLI_KEEP_RUNS as a count of at least 1; anything else keeps 50. */
const keepRuns = () => {
  const n = Number(env.AEMTLI_KEEP_RUNS);
  return Number.isInteger(n) && n >= 1 ? n : 50;
};

const USAGE = `ämtli ${version}

  aemtli run <recipe> [--param key=value]...   run one recipe with goose, record the result
  aemtli job <name> [--param key=value]...     run one job (code, the model only where needed)
  aemtli web                                   serve the dashboard and the chat
  aemtli model-proxy                           put the model key on requests goose makes
  aemtli mcp-gateway                           serve one MCP server to the agents, holding calls for approval
  aemtli mcp-kanban                            the kanban board as an MCP server on stdio, for a gateway
  aemtli mcp-recipes                           the chores in git as an MCP server on stdio, for a gateway
  aemtli mcp-fixes                             fixes to the cluster's manifests in git as an MCP server on stdio, for a gateway
  aemtli mcp-github                            the owner's repositories as an MCP server on stdio, for a gateway
  aemtli mcp-transport                         Swiss public transport timetables as an MCP server on stdio, for a gateway
  aemtli mcp-cluster                           the cluster's health and a few handgrips as an MCP server on stdio, for a gateway

Settings come from the environment; see the README.`;

/** `aemtli run`: one recipe, exit 0 if it succeeded. */
async function run(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { param: { type: 'string', multiple: true } } });
  if (positionals.length !== 1) {
    console.error(USAGE);
    process.exit(2);
  }
  // A CronJob being stopped sends SIGTERM; goose gets it passed on, and the
  // run is recorded as cancelled instead of left at "running".
  const controller = new AbortController();
  process.on('SIGTERM', () => controller.abort());
  let record;
  try {
    record = await runRecipe({
    recipe: positionals[0],
    recipesDir: env.RECIPES_DIR ?? '/recipes',
    dataDir: env.DATA_DIR ?? '/data',
    goose: env.GOOSE_BIN ?? 'goose',
    params: values.param ?? [],
    maxTurns: env.AEMTLI_MAX_TURNS ? Number(env.AEMTLI_MAX_TURNS) : undefined,
    keep: keepRuns(),
    trigger: env.AEMTLI_TRIGGER || 'manual',
    signal: controller.signal,
    podLog: log,
    });
  } catch (err) {
    unrecorded(err);
  }
  log(`${record.recipe} ${record.id}: ${record.status}`, { ...ended(record), exitCode: record.exitCode });
  // "degraded" is a run that did its work and said what it could not do: the
  // report carries that and the status word on the page is amber. A failing
  // pod would claim the run never happened, and the CronJob would stand at
  // Failed whenever one feed was down. A run that failed ends with a code of
  // its own, so its Job knows not to try it again (src/run/exit.mjs).
  process.exit(exitCodeFor(record));
}

/** `aemtli web`: the UI. */
async function web() {
  const authMode = env.AUTH_MODE ?? 'access';
  if (!['access', 'none'].includes(authMode)) {
    stop('AUTH_MODE must be "access" or "none"');
  }
  // The origin checks on "Run now" and on the chat WebSocket are what stop
  // another site from using the owner's Access cookie. Without an origin to
  // compare against they would let everything through, so with Access on the
  // setting is required rather than optional.
  if (authMode === 'access') required('PUBLIC_ORIGIN');
  // A trailing slash or a path would never equal a browser's Origin header,
  // and a scheme on the team domain would never equal a token's issuer; both
  // would turn into a 403 for everyone with nothing in the log saying why.
  let publicOrigin;
  try {
    publicOrigin = env.PUBLIC_ORIGIN ? new URL(env.PUBLIC_ORIGIN).origin : undefined;
  } catch {
    stop('PUBLIC_ORIGIN must be a URL such as https://chores.example.com');
  }
  const teamDomain = (env.CF_ACCESS_TEAM_DOMAIN ?? '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (env.K8S_BASE_URL && !(env.K8S_NAMESPACE && env.K8S_TOKEN)) {
    stop('K8S_BASE_URL needs K8S_NAMESPACE and K8S_TOKEN as well');
  }
  // A misspelt zone would turn every dashboard request into a 500.
  const timeZone = env.DISPLAY_TIME_ZONE || 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
  } catch {
    stop('DISPLAY_TIME_ZONE must be an IANA zone such as Europe/Zurich');
  }
  const verify = authMode === 'none' ? null : createAccessVerifier({
    teamDomain: required('CF_ACCESS_TEAM_DOMAIN') && teamDomain,
    audience: required('CF_ACCESS_AUD'),
    allowedEmails: required('ALLOWED_EMAILS').split(',').map(s => s.trim()).filter(Boolean),
  });

  let gateways;
  try {
    gateways = createGatewayClient({ gateways: parseGateways(env.GATEWAYS, env.GATEWAY_TOKENS_DIR) });
  } catch (err) {
    stop(err.message);
  }
  // The ways a push goes out: Web Push to the devices that turned it on,
  // and ntfy where it is set up. Either is optional.
  const channels = [];
  if (env.NTFY_URL) {
    const ntfy = new URL(env.NTFY_URL);
    channels.push(createPush({
      ntfyUrl: ntfy.origin + ntfy.pathname.replace(/\/$/, ''),
      topic: required('NTFY_TOPIC'),
      token: readFileSync(required('NTFY_TOKEN_FILE'), 'utf8').trim(),
      log,
    }));
  }
  // Web Push is on when its key is there: the secret is optional, like ntfy's.
  let webPush = null;
  if (env.VAPID_PRIVATE_KEY_FILE && !existsSync(env.VAPID_PRIVATE_KEY_FILE)) log(`no VAPID key at ${env.VAPID_PRIVATE_KEY_FILE}: Web Push is off`);
  else if (env.VAPID_PRIVATE_KEY_FILE) {
    try {
      webPush = createWebPush({
        vapid: loadVapidKey(readFileSync(env.VAPID_PRIVATE_KEY_FILE, 'utf8')),
        subject: env.VAPID_SUBJECT || publicOrigin,
        file: env.PUSH_FILE ?? `${env.STATE_DIR || env.DATA_DIR || '/data'}/push-subscriptions.json`,
        log,
      });
    } catch (err) {
      stop(`Web Push: ${err.message}`);
    }
    channels.push(async message => (await webPush.send(message)) > 0);
  }
  const push = createNotify(channels, log);
  // The chat broker holds the conversation with goose serve, so a turn goes
  // on when the browser goes away. goose takes the secret as ?token=.
  const secret = env.GOOSE_SERVER__SECRET_KEY;
  const goose = `ws://${env.GOOSE_SERVE_HOST ?? '127.0.0.1'}:${Number(env.GOOSE_SERVE_PORT ?? 3284)}/acp?token=${encodeURIComponent(secret ?? '')}`;
  const chats = secret ? createChatBroker({
    connect: () => new WebSocket(goose),
    cwd: env.CHAT_CWD ?? '/data/workspace',
    mcpServers: gateways.mcpServers,
    notify: push,
    link: id => (publicOrigin ? `${publicOrigin}/chat#${encodeURIComponent(id)}` : undefined),
    log,
    render: renderMarkdown,
  }) : null;
  if (channels.length && gateways.configured) {
    createNotifier({
      client: gateways,
      push,
      stateFile: env.NOTIFY_STATE_FILE ?? `${env.DATA_DIR ?? '/data'}/notified.json`,
      clickUrl: publicOrigin ? `${publicOrigin}/#needs` : undefined,
      log,
    }).start();
  }
  // The jobs' way to push: they run in pods of their own (see notify.mjs).
  let notifyServer = null;
  if (env.NOTIFY_PORT && !existsSync(required('NOTIFY_TOKEN_FILE'))) log(`no token at ${env.NOTIFY_TOKEN_FILE}: the notify port stays closed`);
  else if (env.NOTIFY_PORT) {
    notifyServer = await startNotifyServer({
      notify: push,
      origin: publicOrigin,
      token: readFileSync(required('NOTIFY_TOKEN_FILE'), 'utf8').trim(),
      port: Number(env.NOTIFY_PORT),
      log,
    });
    log(`notify port on ${notifyServer.address().port}`);
  }
  const k8s = createK8s(env.K8S_BASE_URL ? { baseUrl: env.K8S_BASE_URL, namespace: env.K8S_NAMESPACE, token: env.K8S_TOKEN } : undefined);
  const dataDir = env.DATA_DIR ?? '/data';
  const server = await startServer({
    k8s,
    dataDir,
    recipesDir: env.RECIPES_DIR ?? '/recipes',
    stateDir: env.STATE_DIR || null,
    timeZone,
    gateways,
    allowedOrigin: publicOrigin,
    verify,
    chats,
    webPush,
    version,
    log,
  }, { port: Number(env.PORT ?? 8080), host: env.HOST ?? '0.0.0.0' });
  const address = server.address();
  log(`ämtli ${version} on ${address.address}:${address.port}, auth ${authMode}, chat ${chats ? 'on' : 'off'}, web push ${webPush ? `on (${webPush.count()} devices)` : 'off'}, ntfy ${env.NTFY_URL ? 'on' : 'off'}`);
  const catchUp = createCatchUp({ k8s, dataDir, log });
  catchUp.start();
  // A page's event stream never ends by itself, so it is not waited for: the
  // page connects to the next pod. A push a job is handing in is.
  stopOnSignal({
    servers: [{ server, counts: req => !wantsStream(req) }, ...(notifyServer ? [notifyServer] : [])],
    graceMs: grace(),
    close: () => { catchUp.stop(); chats?.close(); },
    log,
  });
}

/** `aemtli model-proxy`: the one place the model key lives. */
async function modelProxy() {
  const server = await startModelProxy(env, log);
  const address = server.address();
  log(`model proxy on ${address.address}:${address.port} to ${env.MODEL_UPSTREAM ?? 'https://api.anthropic.com'}`);
  // An answer the model is still streaming is a call in flight.
  stopOnSignal({ servers: [server], graceMs: grace(), log });
}

/** `aemtli job`: one job, exit 0 if it succeeded. */
async function job(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { param: { type: 'string', multiple: true } } });
  if (positionals.length !== 1) {
    console.error('usage: aemtli job <name> [--param key=value]...');
    process.exit(2);
  }
  let gateways;
  try {
    gateways = JSON.parse(env.MCP_GATEWAYS ?? '{}');
  } catch {
    stop('MCP_GATEWAYS must be JSON: {"epost":"http://aemtli-mcp-epost:8080/mcp"}');
  }
  const params = Object.fromEntries((values.param ?? []).map(p => {
    const at = p.indexOf('=');
    return at < 0 ? [p, ''] : [p.slice(0, at), p.slice(at + 1)];
  }));
  // A pod being drained, evicted or past its deadline gets SIGTERM: the run
  // is recorded as stopped, and the exit code says the cluster ended it.
  const controller = new AbortController();
  process.on('SIGTERM', () => controller.abort());
  const record = await runJob({
    name: positionals[0],
    recipesDir: env.RECIPES_DIR ?? '/recipes',
    dataDir: env.DATA_DIR ?? '/data',
    trigger: ['schedule', CATCH_UP].includes(env.AEMTLI_TRIGGER) ? env.AEMTLI_TRIGGER : 'manual',
    keep: keepRuns(),
    params,
    gateways,
    podLog: log,
    signal: controller.signal,
  }).catch(unrecorded);
  log(`${record.recipe} ${record.id}: ${record.status}, ${record.tokens.total} tokens`, ended(record));
  // As for a recipe: 0 for a run that did its work, also with holes in it,
  // and a code of its own for one that failed (src/run/exit.mjs).
  process.exit(exitCodeFor(record));
}

/** `aemtli mcp-gateway`: one MCP server, its credentials, and the approval gate. */
async function mcpGateway() {
  const said = log.child({ gateway: gatewayName(env) });
  let started;
  try {
    started = await startGateway(env, { version, log: said });
  } catch (err) {
    stop(err.message);
  }
  // The server processes go after the calls they are answering, not before:
  // a tool that was cut may have run or not, and nobody can tell which.
  // A call counts until it is answered, also when its caller has gone: a
  // job's pod is often moved together with its gateway's.
  stopOnSignal({ servers: started.servers.map(server => ({ server, untilAnswered: true })), graceMs: grace(), close: () => started.gateway.close(), log: said });
}

/**
 * `aemtli mcp-kanban`: the board at KANBAN_URL as MCP tools on stdio. A
 * gateway runs it; stdout is the protocol, so nothing else may go there.
 */
async function mcpKanban() {
  let kanban;
  try {
    kanban = createKanban({ baseUrl: required('KANBAN_URL'), as: env.KANBAN_AS, userHeader: env.KANBAN_USER_HEADER, tokenFile: env.KANBAN_TOKEN_FILE });
  } catch (err) {
    stop(err.message);
  }
  await serveStdio({ name: 'aemtli-kanban', version, tools: kanbanTools(kanban) });
}

/**
 * `aemtli mcp-recipes`: the chores in the GitOps repository as MCP tools on
 * stdio, so the agent can read a chore and propose a change to it. A gateway
 * runs it; stdout is the protocol, so nothing else may go there.
 */
async function mcpRecipes() {
  let recipes;
  try {
    const repo = required('RECIPES_REPO');
    // A fine-grained token in a file, or the GitHub App's token narrowed to
    // this repository and the two permissions a proposal needs.
    let token;
    if (env.RECIPES_TOKEN_FILE) {
      token = readFileSync(env.RECIPES_TOKEN_FILE, 'utf8').trim();
    } else {
      const [owner, name] = repo.split('/');
      const auth = appAuth(owner);
      token = () => auth({ repositories: [name], permissions: { contents: 'write', pull_requests: 'write' } });
    }
    recipes = createRecipes({
      repo,
      path: required('RECIPES_REPO_PATH'),
      base: env.RECIPES_REPO_BRANCH || 'main',
      token,
      api: env.GITHUB_API || undefined,
      branchPrefix: env.RECIPES_BRANCH_PREFIX || undefined,
    });
  } catch (err) {
    stop(err.message);
  }
  await serveStdio({ name: 'aemtli-recipes', version, tools: recipeTools(recipes) });
}

/**
 * `aemtli mcp-fixes`: the cluster's manifests in the GitOps repository as
 * MCP tools on stdio, so a chore can read them, propose a fix as a pull
 * request, and merge the few fixes that need no person. A gateway runs it;
 * stdout is the protocol, so nothing else may go there.
 */
async function mcpFixes() {
  let fixes;
  try {
    const repo = required('FIXES_REPO');
    // A fine-grained token in a file, or the GitHub App's token narrowed to
    // this repository and to what a fix needs: the files and pull requests
    // to write, the checks to read.
    let token;
    if (env.FIXES_TOKEN_FILE) {
      token = readFileSync(env.FIXES_TOKEN_FILE, 'utf8').trim();
    } else {
      const [owner, name] = repo.split('/');
      const auth = appAuth(owner);
      token = () => auth({ repositories: [name], permissions: { contents: 'write', pull_requests: 'write', checks: 'read', statuses: 'read' } });
    }
    fixes = createFixes({
      repo,
      path: required('FIXES_PATH'),
      base: env.FIXES_BRANCH || 'main',
      folders: env.FIXES_FOLDERS,
      freeFolders: env.FIXES_FREE_FOLDERS,
      maxPerDay: env.FIXES_MAX_PER_DAY,
      maxOpen: env.FIXES_MAX_OPEN,
      token,
      api: env.GITHUB_API || undefined,
    });
  } catch (err) {
    stop(err.message);
  }
  await serveStdio({ name: 'aemtli-fixes', version, tools: fixTools(fixes) });
}

/**
 * The GitHub App's installation tokens for `owner`: GITHUB_APP_ID and the
 * private key in GITHUB_APP_KEY_FILE.
 */
function appAuth(owner) {
  return createAppAuth({
    appId: required('GITHUB_APP_ID'),
    privateKey: readFileSync(required('GITHUB_APP_KEY_FILE'), 'utf8'),
    owner,
    api: env.GITHUB_API || undefined,
  });
}

/**
 * `aemtli mcp-github`: the repositories of GITHUB_OWNER as MCP tools on
 * stdio, through the GitHub App. A gateway runs it; stdout is the protocol,
 * so nothing else may go there.
 */
async function mcpGitHub() {
  let github;
  try {
    const owner = required('GITHUB_OWNER');
    github = createGitHub({ owner, token: appAuth(owner), api: env.GITHUB_API || undefined });
  } catch (err) {
    stop(err.message);
  }
  await serveStdio({ name: 'aemtli-github', version, tools: githubTools(github) });
}

/**
 * `aemtli mcp-transport`: stations, connections and departure boards from
 * transport.opendata.ch as MCP tools on stdio. It needs no key; TRANSPORT_API
 * points it at another address of the same API. A gateway runs it; stdout is
 * the protocol, so nothing else may go there.
 */
async function mcpTransport() {
  await serveStdio({ name: 'aemtli-transport', version, tools: transportTools(createTransport({ baseUrl: env.TRANSPORT_API || undefined })) });
}

/**
 * `aemtli mcp-cluster`: what is wrong in the cluster and the handgrips that
 * put most of it right, as MCP tools on stdio, with the pod's own service
 * account. CLUSTER_PROBES lists addresses to look at (a leading ? marks one
 * that may stay silent without it being a problem); the three
 * CLUSTER_*_NAMESPACES settings say where logs may be read, Deployments
 * restarted and ExternalSecrets resynced, and CronJobs run again. All are
 * comma-separated; a list left out allows nothing.
 */
async function mcpCluster() {
  const probes = (env.CLUSTER_PROBES ?? '').split(',').map(s => s.trim()).filter(Boolean);
  await serveStdio({
    name: 'aemtli-cluster',
    version,
    tools: clusterTools(createCluster({
      api: createKubeApi(),
      probes,
      logNamespaces: namespaces(env.CLUSTER_LOG_NAMESPACES),
      healNamespaces: namespaces(env.CLUSTER_HEAL_NAMESPACES),
      rerunNamespaces: namespaces(env.CLUSTER_RERUN_NAMESPACES),
      // Optional: a log store to search. Without it the tool is not listed.
      logsUrl: env.CLUSTER_LOGS_URL || undefined,
      kured: env.CLUSTER_KURED || undefined,
      mayClose: env.CLUSTER_CLOSE_NODES === 'true',
      logsNamespaceField: env.CLUSTER_LOGS_NAMESPACE_FIELD || undefined,
    })),
  });
}

if (command === 'run') await run(rest);
else if (command === 'job') await job(rest);
else if (command === 'web') await web();
else if (command === 'model-proxy') await modelProxy();
else if (command === 'mcp-gateway') await mcpGateway();
else if (command === 'mcp-kanban') await mcpKanban();
else if (command === 'mcp-recipes') await mcpRecipes();
else if (command === 'mcp-fixes') await mcpFixes();
else if (command === 'mcp-github') await mcpGitHub();
else if (command === 'mcp-transport') await mcpTransport();
else if (command === 'mcp-cluster') await mcpCluster();
else {
  console.log(USAGE);
  process.exit(command === '--help' || command === undefined ? 0 : 2);
}
