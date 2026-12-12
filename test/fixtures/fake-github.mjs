// GitHub for the tests of the fixes server: one repository with git objects
// (blobs, trees, commits, branches), pull requests, checks, and a merge by
// rebase. It answers the REST calls the server makes, the way GitHub shapes
// them, and writes every call down in `seen`. It also hands out the token of
// a GitHub App installed on the repository's owner, so a test can read what
// the token was asked to be good for.
//
// It merges whatever it is asked to merge, as a repository without branch
// protection does. So a test that expects a refusal can check that nothing
// was merged, and a rule that was left out shows as a branch that moved.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const sha1 = (...parts) => createHash('sha1').update(parts.join('\n')).digest('hex');
const FILE = '100644';
const INSTALLATION = 7;
/** The token the fake App hands out, whatever it is narrowed to. */
export const APP_TOKEN = 'ghs-from-the-app';

/**
 * `files` is what the branch `branch` holds at the start, by path. `now` is
 * the clock; a test shares it with the server it tests.
 */
export function fakeGitHub({ repo = 'example/gitops', branch = 'main', files = {}, now = () => new Date() } = {}) {
  const blobs = new Map();
  // A tree is the whole snapshot: every file by its path.
  const trees = new Map();
  const commits = new Map();
  const branches = new Map();
  const pulls = [];
  const checkRuns = new Map();
  const statuses = new Map();
  const seen = [];
  const failures = [];
  const base = `/repos/${repo}`;
  let serial = 0;
  let seconds = 0;
  // Each thing that happens gets a later time, so "the latest" is never a tie.
  const stamp = () => new Date(now().getTime() + (seconds += 1) * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

  function blob(content) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(String(content));
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    blobs.set(sha, bytes);
    return sha;
  }

  function tree(entries) {
    const sorted = new Map([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));
    const sha = sha1('tree', ...[...sorted].map(([path, e]) => `${e.mode} ${e.type} ${e.sha}\t${path}`));
    trees.set(sha, sorted);
    return sha;
  }

  function commit({ tree: treeSha, parents = [], message = 'a commit' }) {
    serial += 1;
    const sha = sha1('commit', treeSha, parents.join(' '), message, serial);
    commits.set(sha, { tree: treeSha, parents, message });
    return sha;
  }

  /** `entries` with `changes` applied: a text, null to remove, or `{ text, mode }`, `{ link }`, `{ bytes }`. */
  function changed(entries, changes) {
    const next = new Map(entries);
    for (const [path, change] of Object.entries(changes)) {
      if (change === null) next.delete(path);
      else if (typeof change === 'string') next.set(path, { mode: FILE, type: 'blob', sha: blob(change) });
      else if (change.link !== undefined) next.set(path, { mode: '120000', type: 'blob', sha: blob(change.link) });
      else next.set(path, { mode: change.mode ?? FILE, type: 'blob', sha: blob(change.bytes ?? change.text) });
    }
    return next;
  }

  /** A commit on top of a branch (made if it is not there, from `from`) that changes files. */
  function write(name, changes, { message = 'a change by hand', from = branch } = {}) {
    const parent = branches.get(name) ?? branches.get(from);
    const entries = parent ? trees.get(commits.get(parent).tree) : new Map();
    const sha = commit({ tree: tree(changed(entries, changes)), parents: parent ? [parent] : [], message });
    branches.set(name, sha);
    return sha;
  }

  const ancestors = sha => {
    const all = new Set();
    const todo = [sha];
    while (todo.length) {
      const next = todo.pop();
      if (!next || all.has(next)) continue;
      all.add(next);
      todo.push(...commits.get(next).parents);
    }
    return all;
  };

  /** The commits of a head that its base does not have, oldest first. */
  function ahead(head, onto) {
    const have = ancestors(onto);
    return [...ancestors(head)].filter(sha => !have.has(sha)).reverse();
  }

  const diff = (before, after) => [...new Set([...before.keys(), ...after.keys()])]
    .filter(path => JSON.stringify(before.get(path)) !== JSON.stringify(after.get(path)));

  /**
   * The commits of `head` replayed on `onto`, as a rebase does it: what
   * each leaves behind, or null when one of them changes a file the branch
   * has changed too, or is a merge. Nothing is written yet.
   */
  function replayed(head, onto) {
    const steps = [];
    let there = trees.get(commits.get(onto).tree);
    for (const sha of ahead(head, onto)) {
      const one = commits.get(sha);
      if (one.parents.length !== 1) return null;
      const [was, is] = [trees.get(commits.get(one.parents[0]).tree), trees.get(one.tree)];
      there = new Map(there);
      for (const path of diff(was, is)) {
        if (JSON.stringify(there.get(path)) !== JSON.stringify(was.get(path))) return null;
        if (is.has(path)) there.set(path, is.get(path));
        else there.delete(path);
      }
      steps.push({ entries: there, message: one.message });
    }
    return steps;
  }

  /** A pull request as GitHub answers it: a list leaves out what it works out per request. */
  function shown(pr, whole) {
    const open = pr.state === 'open';
    const head = open ? branches.get(pr.head) ?? pr.headSha : pr.headSha;
    const onto = branches.get(pr.base);
    const item = {
      number: pr.number,
      state: pr.state,
      title: pr.title,
      body: pr.body,
      draft: pr.draft,
      html_url: `https://github.com/${repo}/pull/${pr.number}`,
      created_at: pr.created,
      updated_at: pr.updated,
      merged_at: pr.mergedAt,
      merge_commit_sha: pr.mergeCommit,
      user: { login: 'aemtli[bot]' },
      head: { ref: pr.head, sha: head, repo: pr.fork ? { full_name: pr.fork } : { full_name: repo } },
      base: { ref: pr.base, sha: onto, repo: { full_name: repo, default_branch: branch } },
    };
    if (!whole) return item;
    const says = pr.says.length > 1 ? pr.says.shift() : pr.says[0];
    const able = says ?? (open ? (replayed(head, onto) ? { mergeable: true, mergeable_state: pr.draft ? 'draft' : 'clean' } : { mergeable: false, mergeable_state: 'dirty' }) : { mergeable: null, mergeable_state: 'unknown' });
    return { ...item, merged: Boolean(pr.mergedAt), commits: open ? ahead(head, onto).length : pr.commits, ...able };
  }

  /** Opens a pull request the way POST /pulls does; `fork` names the repository of a stranger's head. */
  function open({ head, title = 'a pull request', body = '', onto = branch, draft = false, fork = null }) {
    const at = stamp();
    const pr = { number: 40 + pulls.length + 1, state: 'open', title, body, draft, head, base: onto, fork, headSha: branches.get(head), created: at, updated: at, mergedAt: null, mergeCommit: null, commits: 0, says: [] };
    pulls.push(pr);
    return pr;
  }

  /** Merges a pull request by rebase; false when it cannot be replayed. */
  function merge(pr) {
    const head = branches.get(pr.head);
    const steps = replayed(head, branches.get(pr.base));
    if (!steps) return false;
    const tip = steps.reduce((parent, step) => commit({ tree: tree(step.entries), parents: [parent], message: step.message }), branches.get(pr.base));
    Object.assign(pr, { commits: steps.length, headSha: head, state: 'closed', mergedAt: stamp(), mergeCommit: tip });
    pr.updated = pr.mergedAt;
    branches.set(pr.base, tip);
    return true;
  }

  const answer = (status, json) => ({ status, json });
  const missing = () => answer(404, { message: 'Not Found' });
  const page = (items, query) => {
    const [size, at] = [Number(query.get('per_page') ?? 30), Number(query.get('page') ?? 1)];
    return items.slice((at - 1) * size, at * size);
  };

  const routes = [
    ['GET', /^\/git\/ref\/heads\/(.+)$/, ([name]) => {
      const sha = branches.get(decodeURIComponent(name));
      return sha ? answer(200, { ref: `refs/heads/${decodeURIComponent(name)}`, object: { type: 'commit', sha } }) : missing();
    }],
    ['GET', /^\/git\/commits\/([0-9a-f]{40})$/, ([sha]) => {
      const one = commits.get(sha);
      return one ? answer(200, { sha, tree: { sha: one.tree }, parents: one.parents.map(parent => ({ sha: parent })), message: one.message }) : missing();
    }],
    ['GET', /^\/git\/trees\/([0-9a-f]{40})$/, ([sha], query) => {
      const entries = trees.get(sha);
      if (!entries || query.get('recursive') !== '1') return missing();
      const listed = [];
      const folders = new Set();
      for (const [path, entry] of entries) {
        const parts = path.split('/');
        for (let i = 1; i < parts.length; i += 1) folders.add(parts.slice(0, i).join('/'));
        listed.push({ path, mode: entry.mode, type: entry.type, sha: entry.sha, ...(entry.type === 'blob' ? { size: blobs.get(entry.sha).length } : {}) });
      }
      for (const path of folders) listed.push({ path, mode: '040000', type: 'tree', sha: sha1('folder', sha, path) });
      return answer(200, { sha, truncated: api.truncated, tree: listed.sort((a, b) => (a.path < b.path ? -1 : 1)) });
    }],
    ['GET', /^\/git\/blobs\/([0-9a-f]{40})$/, ([sha]) => {
      const bytes = blobs.get(sha);
      // GitHub breaks the base64 into lines.
      return bytes ? answer(200, { sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64').replace(/(.{60})/g, '$1\n') }) : missing();
    }],
    ['POST', /^\/git\/blobs$/, (_, __, body) => answer(201, { sha: blob(Buffer.from(body.content, body.encoding === 'base64' ? 'base64' : 'utf8')) })],
    ['POST', /^\/git\/trees$/, (_, __, body) => {
      const entries = new Map(body.base_tree ? trees.get(body.base_tree) : []);
      for (const entry of body.tree) {
        if (entry.sha === null) entries.delete(entry.path);
        else if (!blobs.has(entry.sha)) return answer(422, { message: 'tree.sha is not a valid blob' });
        else entries.set(entry.path, { mode: entry.mode, type: entry.type, sha: entry.sha });
      }
      return answer(201, { sha: tree(entries) });
    }],
    ['POST', /^\/git\/commits$/, (_, __, body) => {
      if (!trees.has(body.tree) || !body.parents.every(parent => commits.has(parent))) return answer(422, { message: 'Tree or parent does not exist' });
      return answer(201, { sha: commit(body) });
    }],
    ['POST', /^\/git\/refs$/, (_, __, body) => {
      const name = body.ref.replace(/^refs\/heads\//, '');
      if (branches.has(name)) return answer(422, { message: 'Reference already exists' });
      if (!commits.has(body.sha)) return answer(422, { message: 'Object does not exist' });
      branches.set(name, body.sha);
      return answer(201, { ref: body.ref, object: { type: 'commit', sha: body.sha } });
    }],
    ['DELETE', /^\/git\/refs\/heads\/(.+)$/, ([name]) => (branches.delete(decodeURIComponent(name)) ? answer(204) : answer(422, { message: 'Reference does not exist' }))],
    ['GET', /^\/pulls$/, (_, query) => {
      const state = query.get('state') ?? 'open';
      // GitHub takes the head as "owner:branch", the owner of the fork where it is one.
      const head = query.get('head');
      const by = query.get('sort') === 'updated' ? 'updated' : 'created';
      const listed = pulls.filter(pr => (state === 'all' || pr.state === state) && (!head || head === `${(pr.fork || repo).split('/')[0]}:${pr.head}`)).sort((a, b) => (a[by] < b[by] ? -1 : a[by] > b[by] ? 1 : a.number - b.number));
      if ((query.get('direction') ?? 'desc') === 'desc') listed.reverse();
      return answer(200, page(listed, query).map(pr => shown(pr, false)));
    }],
    ['POST', /^\/pulls$/, (_, __, body) => {
      if (!branches.has(body.head) || !branches.has(body.base)) return answer(422, { message: 'Validation Failed: head or base does not exist' });
      if (!ahead(branches.get(body.head), branches.get(body.base)).length) return answer(422, { message: `No commits between ${body.base} and ${body.head}` });
      return answer(201, shown(open({ head: body.head, title: body.title, body: body.body, onto: body.base, draft: Boolean(body.draft) }), true));
    }],
    ['GET', /^\/pulls\/(\d+)$/, ([number]) => {
      const pr = pulls.find(one => one.number === Number(number));
      return pr ? answer(200, shown(pr, true)) : missing();
    }],
    ['PUT', /^\/pulls\/(\d+)\/merge$/, ([number], __, body) => {
      const pr = pulls.find(one => one.number === Number(number));
      if (!pr) return missing();
      if (pr.state !== 'open' || pr.draft) return answer(405, { message: 'Pull Request is not mergeable' });
      if (body.sha && body.sha !== branches.get(pr.head)) return answer(409, { message: 'Head branch was modified. Review and try the merge again.' });
      if (body.merge_method !== 'rebase') return answer(405, { message: 'Only rebase merges are allowed on this repository.' });
      return merge(pr) ? answer(200, { sha: pr.mergeCommit, merged: true, message: 'Pull Request successfully merged' }) : answer(405, { message: 'Pull Request is not mergeable' });
    }],
    ['GET', /^\/commits\/([0-9a-f]{40})\/check-runs$/, ([sha], query) => {
      const runs = checkRuns.get(sha) ?? [];
      return answer(200, { total_count: runs.length, check_runs: page(runs, query) });
    }],
    ['GET', /^\/commits\/([0-9a-f]{40})\/status$/, ([sha], query) => {
      const all = statuses.get(sha) ?? [];
      return answer(200, { state: all.length ? 'success' : 'pending', total_count: all.length, statuses: page(all, query) });
    }],
  ];

  /** One call: what a test told it to fail fails, anything else is answered from what the repository holds. */
  function handle({ method, path, auth, body }) {
    const { pathname, searchParams } = new URL(path, 'https://api.github.com');
    seen.push({ method, path, body, auth });
    const failure = failures.find(f => f.method === method && f.path.test(pathname) && f.times > 0);
    if (failure) {
      failure.times -= 1;
      return answer(failure.status, { message: failure.message });
    }
    // The App's side: its one installation, and a token for it that lasts an hour.
    if (method === 'GET' && pathname === '/app/installations') return answer(200, [{ id: INSTALLATION, account: { login: repo.split('/')[0] } }]);
    if (method === 'POST' && pathname === `/app/installations/${INSTALLATION}/access_tokens`) return answer(201, { token: APP_TOKEN, expires_at: new Date(now().getTime() + 3_600_000).toISOString() });
    if (!pathname.startsWith(`${base}/`)) return missing();
    for (const [verb, pattern, run] of routes) {
      const match = verb === method && pattern.exec(pathname.slice(base.length));
      if (match) return run(match.slice(1), searchParams, body);
    }
    return answer(404, { message: `no route for ${method} ${pathname}` });
  }

  const api = {
    repo,
    seen,
    pulls,
    branches,
    /** Set to answer every tree as cut short, as GitHub does for a very large repository. */
    truncated: false,
    blob,
    write,
    open,
    merge,
    /** The pull request with this number, to change what it says. */
    pull: number => pulls.find(pr => pr.number === number),
    /** The text of a file on a branch, or null. */
    text(path, name = branch) {
      const entry = trees.get(commits.get(branches.get(name)).tree).get(path);
      return entry ? blobs.get(entry.sha).toString('utf8') : null;
    },
    /** How a file stands on a branch: its mode and its blob. */
    entry: (path, name = branch) => trees.get(commits.get(branches.get(name)).tree).get(path) ?? null,
    /** The commit with this sha. */
    commit: sha => commits.get(sha),
    /** A commit made by hand from a tree and any parents, as `git commit-tree` would: for a merge commit, or one that changes nothing. */
    newCommit: commit,
    /** The files two commits differ in. */
    changedBetween: (a, b) => diff(trees.get(commits.get(a).tree), trees.get(commits.get(b).tree)),
    /** Reports a check run on a commit; without more it is one that passed. */
    check(sha, run = {}) {
      checkRuns.set(sha, [...(checkRuns.get(sha) ?? []), { name: 'validate', status: 'completed', conclusion: 'success', ...run }]);
    },
    /** Reports a commit status. */
    status(sha, status = {}) {
      statuses.set(sha, [...(statuses.get(sha) ?? []), { context: 'ci/lint', state: 'success', ...status }]);
    },
    /** What GitHub says about whether a pull request can be merged, one answer per time it is asked; the last one stays. */
    says(number, ...answers) {
      api.pull(number).says = answers;
    },
    /** Makes the next `times` calls of one kind fail. */
    fail(method, path, status, message = 'it failed', times = 1) {
      failures.push({ method, path, status, message, times });
    },
    /** What was asked of it since `from`, as "METHOD /path". */
    calls: (from = 0) => seen.slice(from).map(call => `${call.method} ${call.path.replace(base, '')}`),
    fetchImpl: async (url, init = {}) => {
      const { pathname, search } = new URL(url);
      const got = handle({ method: init.method ?? 'GET', path: pathname + search, auth: init.headers?.authorization, body: init.body ? JSON.parse(init.body) : null });
      return new Response(got.json === undefined ? null : JSON.stringify(got.json), { status: got.status });
    },
    /** Serves the same repository over HTTP, for a command that runs as a process of its own. */
    async listen() {
      const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const sent = Buffer.concat(chunks).toString('utf8');
        const got = handle({ method: req.method, path: req.url, auth: req.headers.authorization, body: sent ? JSON.parse(sent) : null });
        res.writeHead(got.status, { 'content-type': 'application/json' });
        res.end(got.json === undefined ? '' : JSON.stringify(got.json));
      });
      await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
      return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => { server.close(resolve); }) };
    },
  };

  branches.set(branch, commit({ tree: tree(changed(new Map(), files)), message: 'what the repository holds' }));
  return api;
}
