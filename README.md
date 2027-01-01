<img src="public/icon.svg" alt="" width="96" height="96">

# ämtli

*Ämtli* is Swiss German for the small chores on a household rota. This is that
for [goose](https://github.com/aaif-goose/goose): goose recipes run as
Kubernetes CronJobs, a dashboard shows what ran and what came of it, and a chat
talks to the same goose, all behind Cloudflare Access.

It runs on a Raspberry Pi 4 with k3s and does not need a local model: point
goose at a provider with an API key, or at an Ollama on another machine.

## What is in it

| Part | What it does |
| --- | --- |
| `aemtli run <recipe>` | What a CronJob runs for an agent's chore. Starts `goose run --recipe`, waits, and writes `run.json`, `result.md` and `run.log` to the shared volume. Exit 0 only if a model actually answered. |
| `aemtli job <name>` | What a CronJob runs for a chore that code can do. Runs `<name>.mjs`, which asks the model only where judgement is needed, through the model proxy and a small model by default. Recorded like a goose run. |
| `aemtli web` | The dashboard, the run pages, and the chat. One row per chore: its name, its schedule in words ("Weekdays at 07:00"), this week as seven marks (a tick for each run, a red cross where one failed, an empty box where a slot passed without a run, a ring for what is still due), when it runs next, what came of the last run, and "Run now". On a wide screen the rows line up under one row of day names and read as the chart they are; on a phone each row stacks and the marks carry their own day letters. A run page shows the answer rendered from Markdown. |
| `goose serve` | The agent the chat talks to, over ACP on a WebSocket that only the web pod can reach. It keeps every conversation, so the chat has a history. |
| `aemtli model-proxy` | The only holder of the model's API key. goose and the runs call the model through it with a placeholder key; it puts the real one on. |
| `aemtli mcp-gateway` | Serves one MCP server to the agents, in a pod that alone holds that server's credentials. Calls the owner has to approve are held until they decide in the UI. |
| `aemtli mcp-kanban` | The kanban board as MCP tools on stdio, for a gateway to run. Works with [byge](https://github.com/sapn95/byge) only. See [The kanban board](#the-kanban-board). |
| `aemtli mcp-recipes` | The chores in the GitOps repository, and a pull request to change one. See [Chores that improve themselves](#chores-that-improve-themselves). |
| `aemtli mcp-github` | The owner's repositories through a GitHub App: read, merge a green pull request, tag a release. See [The repositories](#the-repositories). |
| `aemtli mcp-transport` | The Swiss public transport timetable: stations, connections and departure boards. See [Trains and buses](#trains-and-buses). |
| `aemtli mcp-cluster` | What is wrong in the cluster, and the few handgrips that put most of it right. See [The cluster keeps watch](#the-cluster-keeps-watch). |
| `aemtli mcp-fixes` | The cluster's manifests in the GitOps repository: a fix as a pull request, and a merge for the few fixes that need no person. See [Fixes through git](#fixes-through-git). |

One image holds all of them: goose, node and npm (for MCP servers started with
`npx`), uv and python (for `uvx`), and the app.

```text
browser ─▶ Cloudflare Access ─▶ tunnel ─▶ aemtli-web ─┬─▶ Kubernetes API (CronJobs, Jobs)
                                                       ├─▶ volume aemtli-runs (read)
                                                       └─▶ chat broker ═ACP═▶ aemtli-goose ─▶ aemtli-model-proxy ─▶ model API
CronJob ─▶ aemtli run <recipe> ─▶ goose run ─────────────────────▶ aemtli-model-proxy ─▶ model API
                                └─▶ volume aemtli-runs (write)
goose serve keeps its settings and sessions on volume aemtli-goose.
```

## A recipe

A recipe is an ordinary goose recipe file in the `aemtli-recipes` ConfigMap,
plus a CronJob that runs `aemtli run <name>`. The CronJob carries the
schedule; the dashboard finds it by the label `app.kubernetes.io/part-of:
aemtli` and the recipe name in `aemtli.sapn.ch/recipe`. See
[`deploy/kubernetes/example`](deploy/kubernetes/example) for two: `hello`
(paused, for checking the wiring) and `release-watch`.

Two things goose does that the runner works around:

- goose exits 0 and reports `"status": "completed"` even when the model could
  not be reached; the error is only in the text of the last message. The
  runner counts a run as successful only when tokens were used and the last
  message came from a model, so a dead API key shows up as a failed Job.
- A tool a person chose to "always allow" in the chat is remembered in
  `/data/goose/config/goose/permission.yaml` in the goose pod. Delete the
  line to be asked again.

## The chat

The web server, not the browser, holds the conversation with goose. A turn
goes on when the phone locks or the page closes; a question goose asks
before a tool waits until it is answered, from any device, and a push says
that it waits. When nobody is watching, another push says that the answer is
there. The page lists the conversations goose keeps (it stores them on
`aemtli-goose`), opens one by replaying it, and follows it through a stream
of server-sent events that the browser picks up again by itself after a
dropped connection. goose's answers arrive as HTML that the server draws from
their Markdown with the same rules as a run's result: no raw HTML, no script
links, no images loaded.

A message can carry images: up to six, added with the Image button, pasted,
or dropped on the box. The page draws each one as a JPEG of at most 1568
pixels on its longer side, the size the model works at, and the drawing
leaves the photo's metadata (location, camera) behind. The server checks
each image's first bytes against its type and hands it to goose as an image
block, which goose passes on to the model. Images that come back when goose
replays a conversation are shown with the message they belong to. The server
keeps up to 64 MB of them in memory and serves them by id under
`/api/chats/<id>/images/<image>`; one it let go returns when the
conversation is opened again, unless that one conversation alone holds more.

A conversation can be put away or deleted from its line in the list (the box
and the bin beside the time) or from the chat's own header. Archived ones are
hidden until the page asks for them; where they are kept is ämtli's own
business, because goose has no archive over ACP. Deleting one deletes it at
goose, and that cannot be undone.

Every code block has a Copy button: in goose's answers, in a run's result and
log, and in a held call's long arguments.

A conversation keeps the tool servers it was made with: goose stores them
per session, so a gateway added afterwards shows up in new conversations,
not in old ones.

A run can be taken into the chat from its own page: "Ask goose" under the
answer sends the question with the run in front of it, so nobody pastes a
report to ask about it. It goes to a new conversation unless another one is
named, and what the run wrote is quoted as data rather than as an
instruction, because a job collects it from letters and web pages.

`/api/chats` lists them and starts one; `/api/chats/<id>/events` is the
stream; `say`, `stop`, `answer`, `mode` and `archive` change a conversation,
and `DELETE` removes it, from this origin only.
`/api/recipes/<name>/runs/<id>/chat` is the question about a run.

## On the phone

ämtli installs as an app: "Add to Home Screen" in Safari, "Install app" in
Chrome. It starts without the browser around it and has a Reload button on
the dashboard and a chore's page, since there is no browser to reload with.
The manifest (`/manifest.webmanifest`) is linked with its cookie
(`crossorigin="use-credentials"`), because Access refuses a request for it
without one. The icons are drawn by the server (`src/web/icon.mjs`) from the
motif of `public/icon.svg`, so the repo holds no PNG files.

On Android, Chrome paints the manifest's colour in a band under the
installed app, where the gesture bar is. A manifest has one colour for both
themes, so it is the paper of the dark theme. With the phone in light mode
that band is dark, and so is the screen shown while the app starts. The
status bar follows the phone's theme once a page has loaded.

A service worker (`/sw.js`) keeps the versioned static files and a page that
says there is no connection. It never keeps a page or anything under
`/api/`, and it leaves the chat's event stream alone. Each release is a new
worker, which drops the old one's files.

On a phone only the page scrolls. A wide table or code block scrolls
sideways inside itself, the list of conversations folds away while one is
open, and the box to write in stays at the bottom of the screen.

Everything stays behind Access, the manifest and the icons too. Some iOS
versions fetch the home-screen icon without the cookie, and then the icon
stays blank. An Access bypass alone does not change that: the server checks
the Access assertion itself and answers 403 without one. It would take a
bypass for `/static/icons/*` and `/manifest.webmanifest` together with the
server letting exactly those two through, which it does not do. Neither
holds anything private.

## Notifications

A push goes out for a call held for your approval, for a question goose
asks in the chat or an answer nobody waited for, and for whatever a job
reports with `ctx.notify`. It can go two ways, and either is optional:

- **Web Push**, straight to the installed app. Turn it on for each device
  on the Connections page; on an iPhone that works only in the app added to
  the home screen. The server encrypts each message for the device (RFC
  8291) and signs its request with a VAPID key (RFC 8292), so the push
  service in between sees that something was sent, never what. It posts only
  to the push services of Chrome, Firefox, Safari and Edge, whatever a
  subscription names. A push service that says a device is gone has it
  dropped. Make the key once with
  `openssl ecparam -name prime256v1 -genkey -noout -out key.pem` and give
  the web pod its path in `VAPID_PRIVATE_KEY_FILE`.
- **ntfy**, through an ntfy server and its app, with `NTFY_URL`.

A job runs in a pod of its own, without the key or the subscriptions. It
hands its push to the web pod's notify port (`NOTIFY_PORT`) with a token,
and the web pod sends it on both ways. The tunnel does not reach that port,
and the network policy lets only the job pods in.

## Jobs: code first, the model where it pays

Most chores are the same steps every time: fetch, filter, file by a rule.
Those are code. A job is a JavaScript module next to the recipes; its
default export gets a context and returns the result as Markdown:

```js
// title: Release watch
// description: What changed this week in the projects the homelab runs
export default async function (ctx) {
  const news = /* fetch and filter in code */ [];
  if (!news.length) return 'Nothing new.';            // no model call, no tokens
  return ctx.ask({ prompt: `One line each:\n${news.join('\n')}` });
}
```

- `ctx.ask({ prompt, system, model, maxTokens, effort })` sends one message
  to the model through the model proxy. The model defaults to
  `claude-haiku-5-5` and `effort` to `low`. Current models think before they
  answer, and that counts against the token limit, so the request gets 2048
  tokens on top of `maxTokens`. Tokens are counted into the run. A proxy
  that is not up yet is waited for, up to three minutes.
- `ctx.mcp('<gateway>')` is an MCP client for a gateway named in
  `MCP_GATEWAYS`, with `tools()`, `call(name, args)` and `json(name, args)`.
  Approvals apply as they do for agents. A gateway that is not up yet
  (refused, or no address) is waited for, up to three minutes: gateways
  restart with every image and install their server first. A call that
  fails on the way (the connection is lost, a 502, 503 or 504) is made
  again, twice at most, and one that got no answer in time once, when the
  server lists the tool with `readOnlyHint`. A tool that may have run is
  never called twice: a second letter is worse than a failed run. For a
  call that is safe to make twice (the same file to the same path), say so:
  `call(name, args, { repeat: true })`.
- `ctx.notify({ title, message })` sends one push, for a run worth a look
  on a phone (see Notifications). With `NOTIFY_URL` and `NOTIFY_TOKEN_FILE`
  it goes through the web pod, which sends it on by Web Push and ntfy;
  without them, straight to ntfy with `NTFY_URL`, `NTFY_TOPIC` and
  `NTFY_TOKEN_FILE`. With neither it says so in the log and returns false,
  and a push that does not go out never fails the run. A web pod that is
  not up yet is waited for, a minute and a half; a push that was sent and
  not answered is not sent again.
- `ctx.pdfText(bytes)` returns a PDF's text as `pdftotext -layout` lays it
  out (poppler is in the image), for lists and letters parsed in code.
- `ctx.qr(bytes)` returns the text of the QR codes on a PDF's first eight
  pages (`{ pages }` changes that): `pdftoppm` draws them, and ZXing,
  compiled to WebAssembly (`zxing-wasm`), reads them.
  `src/run/swissqr.mjs` reads a Swiss QR bill from that text and checks it
  the way a bank does, and `src/run/pain001.mjs` writes the bills into a
  pain.001.001.09 payment file (Swiss Payment Standards 2022, CHF), which
  e-banking imports and shows before anything is paid.
- `ctx.attach(name, data, type)` keeps a file with the run (a payment file, a
  list), up to 10 MB, typed as XML, CSV, text, PDF or JSON. The run page lists
  it, and it downloads; it is never shown in the page. `ctx.runLink` is the
  run page's address, for a push that should open it.
- `ctx.cards({ board })` keeps cards on the kanban board for what waits for
  the owner, through the gateway named `kanban`. `ensure(ref, { title,
  description, due, subtasks, column })` adds a card once per reference,
  and `done(ref)` moves it to the board's last column. The board (`Ämtli`
  unless named) is made on first use. `ensure` hands back the card's `url`
  and `url(id)` builds one, so a report can link the card; both are null
  without `KANBAN_PUBLIC_URL`, never a guessed address.
- `ctx.calendar({ gateway, client })` makes calendar entries once, through
  the gateway named `ms365` unless another is named. `ensure(key, event)`
  makes the entry only when none carries `key`, `cancel(key)` cancels it,
  `find(key)` and `list(prefix)` read what a job made, and
  `view({ start, end })` reads a window to its last page. A job that holds
  `ctx.mcp('ms365')` already, for the mail, passes it as `client`: the
  gateway starts a server for each session, and one is enough. See "Calendar
  entries, made once" below.
- `ctx.state` is kept between runs (`ctx.saveState()`), for "only what is
  new". A save stands even if the run fails after it, so save right after
  each outward step and never before what still has to be reported. `ctx.params`, `ctx.fetch`, `ctx.log` and `ctx.now` do what they say.

The model in a job gets text and gives text back. It has no tools, so what a
letter or a release note says cannot make it do anything. Use a goose recipe
for chores that really need an agent to decide its own steps.

The example's `release-watch` is a job: the feeds are read and filtered in
code, and the model is asked only to sum up releases it has not seen. A week
with nothing new costs nothing; the goose recipe it replaced spent about
30,000 tokens on the same answer.

## Calendar entries, made once

A job that reads the same mail, list or letter again must not enter its
appointment again. Comparing subjects does not hold: a model words the same
dinner differently for every mail of a thread, and the owner renames entries.
So an entry carries a key that the job chooses, and the job finds the entry by
that key alone:

```js
const zone = 'W. Europe Standard Time';
const made = await ctx.calendar().ensure(`dentist/${day}T${time}`, {
  subject: 'Dentist',
  start: { dateTime: `${day}T${time}:00`, timeZone: zone },
  end: { dateTime: `${day}T${until}:00`, timeZone: zone },
}, {
  // His own entry for it, made by hand, has no key: the same start will do.
  same: e => !e.isAllDay && e.start.dateTime.startsWith(`${day}T${time}`),
});
if (made.status === 'created') ctx.log(`entered: ${made.link}`);
```

`ensure(key, event, { same, window, update, apply })` works in this order:

1. An entry with the key is there. It stays, whatever its subject and its day
   are by now. With `update` (a list out of `start`, `end`, `subject`,
   `showAs` and `sensitivity`) those fields follow `event` when they differ,
   which is how an entry follows the thing it was made for.
2. `same(existing)` says that an entry without the key is this one: the
   owner's own, an invitation, or one from before the key. It is asked about
   every event in `window` (`{ start, end }`, the days of `event` unless
   given). Such an entry is never changed.
3. Otherwise the entry is made.

It resolves with `{ status, by, key, id, link, subject, start, end }`.
`status` is `created`, `exists`, `updated` or `held`; with `apply: false`
nothing is written and it is `would create` or `would update`. `by` is `key`
or `same` for an entry that was there. Times are wall time in the calendar's
zone (`Europe/Zurich` unless `ctx.calendar({ zone })` names another) and are
compared as text, so a job writes start and end in that zone.

The key is kept in the entry, in a named property of aemtli's own
(`singleValueExtendedProperties`, `KEY_PROPERTY` in `src/run/calendar.mjs`).
No Outlook client shows it, and renaming or moving the entry leaves it alone.
Whether such a property travels with an invitation depends on how the mail
leaves Exchange, so a key says nothing the invitation does not say: hash what
is private. A key is letters, digits and `. _ : / @ -`, 200 characters at
most. The entry is created with a `transactionId` made from the key, so Graph
gives the same entry back when a second create for the key arrives while the
first is under way.

`ensure` does not remember what the owner deleted. The `transactionId` stops a
second create only while the first entry stands: once that entry is deleted,
Graph makes a new one for the same `transactionId` (measured in December 2026;
its documentation does not say). So a job that must not bring back what the
owner removed keeps the key in `ctx.state`. Keys are told apart to the letter.
Graph's filter on the property ignores case, and the helper checks its answer
again.

Every list and every view is read to its last page. Graph hands out ten
events unless asked for more and names the next page in `@odata.nextLink`;
past fifty pages the helper fails rather than work with part of a calendar.

The calls go through the gateway like any other, so the policy decides what
waits. With `hold_if` on `**.attendees`, an entry that invites somebody
comes back as `held` with the `request` it waits as, and so does
`cancel(key)` where cancellations need a yes. The gateway hands the same
pending request back for the same call, but a job should still keep in
`ctx.state` that it asked: a call the owner turned down would be asked again.
`cancel` is for an entry with attendees, who are told; Graph refuses it for
one without.

The tool names and arguments are those of
[ms-365-mcp-server](https://github.com/softeria/ms-365-mcp-server):
`list-calendar-events`, `get-calendar-view`, `create-calendar-event`,
`update-calendar-event` and `cancel-calendar-event`. The tests run against a
calendar kept in memory (`test/fixtures/fake-calendar.mjs`) that pages,
answers in UTC unless asked for a zone, shows a named property only when it
is expanded and gives one entry back for one `transactionId`, as Graph does.

## Tools that need a yes

An MCP server that can send a letter or a mail should not need a person for
reading, and should not do the sending without one. Each such server runs
behind its own `aemtli mcp-gateway`:

- The gateway pod is the only place the server's credentials live. The
  agents reach it over MCP's Streamable HTTP transport; it starts the server
  over stdio, one process per agent session.
- A policy file sorts the server's tools: `allow` runs, `approve` is held,
  `deny` is not even listed. A tool no list names is held, so a new tool in
  an update waits for a decision instead of running.
- A held call answers the agent at once ("waiting as request …"), so a
  scheduled run ends normally and says what waits. The UI shows each held
  call with its arguments under "Needs you" on the dashboard, and on the
  Approvals page. Approve runs the call in a fresh process and shows what
  came back; Reject records that nothing ran. Nobody deciding for seven days
  expires it.
- With Web Push or ntfy set up, the UI sends one push per held call: the
  gateway's name and the tool, never the arguments.
- A decision can carry a word to goose: the box beside Approve and Reject
  goes into a conversation once the call is decided, so a call rejected for
  the wrong date is corrected in the same breath. The decision stands even
  when the message does not go through, and the answer says which it was.
- A server that keeps a login of its own, like Outlook's, is logged in again
  from the Connections page, with no kubectl. The page shows each gateway and
  whether its login works; "Log in again" has the gateway call the server's
  login tool and shows the page to open and the code to enter. The gateway
  keeps that process up for fifteen minutes, because a device-code login
  finishes only after the code is entered, and the page asks every ten
  seconds until it has. The owner reaches the login tools through the admin
  port only. Agents must not: one that started a login could pass the code
  to someone who signs in with their own account, so the gateway does not
  start unless its policy denies every tool `GATEWAY_ACCOUNT` names.

```yaml
# a gateway's policy
default: approve
allow: [epost_list_*, epost_get_letter, epost_store_letter, create-calendar-event]
approve: [epost_delete_letter]
deny: [epost_login]
# An allowed call is held when one of these arguments is filled: a calendar
# entry is private, one with attendees sends invitations.
hold_if:
  create-calendar-event: ['**.attendees']
```

`hold_if` paths are argument names, matched without regard to case; an empty
list, object or string, `null` and `false` count as not filled. A dotted path
such as `body.attendees` names that one place and no other. `**.attendees` is
the name wherever it stands in the arguments, inside objects and lists at any
depth. Use it unless the server is known to read one place only:
ms-365-mcp-server also takes `attendees` beside `body` and puts it into the
event, so a rule on `body.attendees` alone lets that invitation through. A
tool that changes an entry needs the same rule as the one that makes it. A
gateway of release 0.29.0 or earlier does not know `**` and refuses it when
it starts; for this server it takes `[body.attendees, attendees]`.

The example has one gateway, for [epost-mcp](https://github.com/sapn95/epost-mcp),
in [`deploy/kubernetes/example/mcp-epost`](deploy/kubernetes/example/mcp-epost).
Its pod installs the server from a pinned lockfile at start and reaches only
DNS and public HTTPS. In a recipe or the chat, a gateway is an extension:

```yaml
extensions:
  - type: streamable_http
    name: epost
    uri: http://aemtli-mcp-epost:8080/mcp
    timeout: 120
```

## Security

- **Who gets in.** Cloudflare Access with GitHub login decides that at the
  edge. The UI then checks the `Cf-Access-Jwt-Assertion` token itself:
  RS256 only, signed by the team's current keys, for this application's AUD,
  not expired, and for an address in `ALLOWED_EMAILS`. A request that reached
  the pod some other way still gets a 403.
- **Cross-site.** "Run now", the decisions on held calls and everything that
  changes a conversation accept only same-origin requests. The browser has
  no connection to goose at all; only the web pod does.
- **The agent.** goose has a shell, in the chat and in every run, and a
  recipe that reads the internet can be talked into using it. So:
  - The model key is not in its environment. Only `aemtli-model-proxy` has
    it, as a mounted file; goose gets a placeholder and the proxy's address.
    An agent can still spend through the proxy, so give the key a spend
    limit at the provider.
  - Its pods and the recipe pods get no Kubernetes token. Their
    NetworkPolicy allows DNS, the model proxy and HTTPS to the internet, and
    nothing private: not the rest of the cluster, not the home network.
  - Runs and chat do not share state. Runs write only `aemtli-runs` and keep
    goose's own state in a throwaway home; goose serve keeps settings and
    sessions on `aemtli-goose`. A run cannot plant an extension or an
    "always allow" for the next chat.
  - The UI reads run files without following symlinks, refuses anything that
    is not a regular file, and reads at most a fixed size.
  - Only the web pod may open goose's port. The server secret is generated
    by ESO; the web pod and goose have it, the browser never does.
  - MCP servers with credentials run behind gateways, in pods of their own.
    The agents can call their tools but never see the credentials, and the
    calls that need approval cannot be approved by an agent: the approvals
    port takes a token only the UI has, and the NetworkPolicy lets only the
    UI reach it. The arguments of held calls are not logged.
- **Pod security.** The example namespace enforces the `restricted` Pod
  Security Standard, so the Jobs the UI may create cannot ask for privileges.
- **The UI's own rights** are one Role: read CronJobs, list and create Jobs,
  in its namespace.
- Every page is server-rendered with escaping, behind a Content-Security-Policy
  that allows only this origin's scripts and styles.

## Chores that improve themselves

`aemtli mcp-recipes` hands the agent the chores as they stand in the GitOps
repository, and one way to change them: a pull request.

| Tool | |
| --- | --- |
| `recipes_list`, `recipes_read`, `recipes_open_proposals` | read |
| `recipes_propose` | one branch, that one file, one pull request |

The narrow shape is the point. goose reads letters, mail and web pages, so
what it asks for is never trusted on its word:

- Only `<RECIPES_REPO_PATH>/<name>.mjs`, with `name` of lower-case letters,
  digits and dashes. Nothing else in the repository can be reached, and no
  name can leave the folder.
- One file per proposal, on a branch of its own named `goose/<name>-<when>`.
  There is no tool that merges, closes, deletes or force-pushes.
- The text must carry the `// title:` and `// description:` lines and a
  default export, and it must pass `node --check`, which parses it without
  running it. A proposal that cannot run never reaches a branch.
- The cluster follows `main`, so nothing a proposal says runs anywhere until
  a person merges it. That merge is the control; read the diff. The
  repositories gateway below can merge, which is why its policy has to hold
  `github_merge`.
- The token is a fine-grained one for that repository with Contents and Pull
  requests, **and no Workflows permission**: a proposal can then never change
  what CI runs, which is what would otherwise reach the CI secrets.
- The reason goose gives is data. It stands in the pull request inside a
  fence, where GitHub shows it letter for letter, with every `@` and `#`
  written so that nobody is mentioned and nothing is referenced. The commit
  message is written by the server alone, because GitHub acts on what a
  commit says: it closes issues, and `[skip ci]` keeps the checks from
  running.

Settings: `RECIPES_REPO` (`owner/name`), `RECIPES_REPO_PATH`,
`RECIPES_REPO_BRANCH` (`main`), `RECIPES_TOKEN_FILE`, and for a different
host `GITHUB_API`. Without `RECIPES_TOKEN_FILE` it uses the GitHub App below
(`GITHUB_APP_ID`, `GITHUB_APP_KEY_FILE`) and asks for a token that reaches
only `RECIPES_REPO`, with Contents and Pull requests and nothing else.

## The repositories

`aemtli mcp-github` lets goose and the jobs look after the owner's
repositories: see what is open, merge a pull request whose checks are green,
and tag a release.

| Tool | |
| --- | --- |
| `github_repos`, `github_pull_requests`, `github_pull_request`, `github_releases` | read |
| `github_merge` | one pull request into the default branch, by rebase or squash |
| `github_release` | a new `v*` tag on a commit the default branch holds |

It acts as a GitHub App with write access and nothing more: Contents and Pull
requests to write, Checks and Commit statuses to read, no Administration, no
Workflows. The owner's own token would get past any branch protection that
does not enforce admins. The App does not: a red required check stops it like
anyone else, and it cannot change a setting. The private
key stays in the gateway pod. It signs a JWT, the JWT buys an installation
token that lasts an hour, and the token is renewed five minutes before it runs
out.

The code checks these whatever the policy says:

- A merge names the head commit the owner saw. If the branch has moved since,
  nothing is merged.
- GitHub has to call the pull request clean: not behind its base, no
  conflict. A rebase lands new commits, and this keeps them what the checks
  saw.
- Every check on that commit is green, at least one passed, and every one was
  read. This also covers the repositories without branch protection.
- A pull request from a fork, or one that changes anything under `.github`
  (the workflows, the actions they run, Dependabot's settings), is merged in
  the browser. The App may not write workflows anyway.
- A release tags a commit the default branch already holds, with green checks,
  under a tag that does not exist yet, and matching `package.json` if there is
  one. The tag starts the repository's own release workflow. Bump the version
  in a merged pull request first.

No tool pushes, closes, deletes or changes a setting. Hold `github_merge` and
`github_release` in the gateway's policy: with `recipes_propose` next to it, a
free merge would let goose merge its own proposal.

The App, once: register it under the owner's developer settings with the
permissions above and no webhook, install it on all repositories, and give the
gateway its id and private key.

Settings: `GITHUB_OWNER`, `GITHUB_APP_ID`, `GITHUB_APP_KEY_FILE` (the private
key, PEM), and for a different host `GITHUB_API`.

## The kanban board

`aemtli mcp-kanban` works with [byge](https://github.com/sapn95/byge) only,
the fork of golang-kanban v2 that ämtli's owner runs. It talks to byge's JSON
API under `/api/v1` from inside the cluster, so goose and the jobs can read
the board and keep cards on it. It needs byge v2.17 or later, the first
release with a service identity; upstream golang-kanban and other forks have
neither the API nor the identity.

| Tool | |
| --- | --- |
| `kanban_list_boards`, `kanban_read_board`, `kanban_get_card`, `kanban_search` | read |
| `kanban_create_card`, `kanban_update_card`, `kanban_move_card`, `kanban_set_subtask` | change cards; an update keeps every field it is not given |
| `kanban_archive_card`, `kanban_restore_card` | archive and undo it |
| `kanban_create_board` | add a board, or get the one with that name |

A card id is byge's own, 26 letters and digits. There is no tool to delete a
card, a column or a board; that stays in the browser.

The gateway has two ways to say who it is.

With a workload token (a byge that takes one, in access mode, with
`AUTH_WORKLOAD_AUDIENCE` and the pod's account allowed there),
`KANBAN_TOKEN_FILE` names a projected service account token. The file is read
for every request, because the kubelet renews it, and sent as
`X-Workload-Token`. A file that is missing, empty, longer than 8 KiB or more
than one line is an error that does not show what is in it, and nothing is
sent. A redirect is not followed. `KANBAN_URL` is then `https://`, or
`http://` to localhost or to a host ending in `.svc` or `.svc.cluster.local`.
`KANBAN_AS` is optional here and only names the group in an error.

byge answers 403 when it refuses the token and 503 with `Retry-After` when it
cannot check it right now, and the error says which. A read that got 503 is
asked once more after at most 5 seconds. A write is never repeated.

The gateway pod mounts the token beside its own service account, with the
board's audience:

```yaml
spec:
  serviceAccountName: aemtli-mcp-kanban   # no rights in the cluster
  automountServiceAccountToken: false
  containers:
    - name: gateway
      env:
        - name: KANBAN_TOKEN_FILE
          value: /secrets/workload/token
        - name: KANBAN_AS
          value: aemtli
      volumeMounts:
        - name: workload-token            # no subPath, or it is never renewed
          mountPath: /secrets/workload
          readOnly: true
  volumes:
    - name: workload-token
      projected:
        defaultMode: 0440
        sources:
          - serviceAccountToken:
              path: token
              audience: byge
              expirationSeconds: 600
```

Without it, byge runs with `AUTH_SERVICE_HEADER` and `AUTH_SERVICE_GROUP`.
Every request from the gateway carries the header named in
`KANBAN_USER_HEADER`, with `KANBAN_AS` as its value. While a board changes
over, set both ways: both headers are sent.

Either way byge treats the caller as a member of one group. From v2.17 on, byge shows a board only to whom the board grants a
role. So the owner grants the group (here `aemtli`) write on every board goose
should use: Settings, then Access, then the row "idp group". A board without
that grant is missing from `kanban_list_boards`, and naming it gives an error
that says what to grant.

byge's API has no search across boards. `kanban_search` reads the cards and
the archive of every board it may read and keeps the cards that have all of
the words in their title, description or checklist.

The board refuses a cross-site browser write. A request from a server carries
no `Sec-Fetch-Site` and no `Origin`, so the gateway's requests go through; the
board's NetworkPolicy is what decides who may reach it.

The tests run against byge's API kept in memory (`test/fixtures/fake-byge.mjs`),
with byge's field names. Like byge, it refuses a body with a field it does not
know.

A job finds its cards again by a reference at the end of the description,
`[ämtli:<ref>]`. A card the owner archived counts as dealt with and is not
made again.

## Trains and buses

`aemtli mcp-transport` gives goose the Swiss public transport timetable, so
it can work out how to get to an appointment. It asks
[transport.opendata.ch](https://transport.opendata.ch), a community-run API
over the official timetable that needs no key:

| Tool | |
| --- | --- |
| `transport_locations` | stations by name, and with `type: all` addresses and places too |
| `transport_connections` | from one place to another: departure, arrival, duration, transfers, and each leg with its line, platform, delay and walks |
| `transport_stationboard` | the next departures or arrivals at one station |

Every tool only reads, so the gateway's policy can allow all of them. Times
are Swiss local time. With `arrival: true`, `time` is when to be there by,
and the answer is the last connections that still make it. A place the API
does not know comes back as an error that names it, and goose looks it up
with `transport_locations`. The API also sends every stop along the way;
those are left out, which keeps an answer short.

With the calendar gateway in the same chat, goose plans the way to an
appointment: it reads the event's start and place, asks for connections that
arrive a little before the start, and leaves time to walk from the stop to
the door.

## The cluster keeps watch

`aemtli mcp-cluster` reads the cluster with its own service account and
reports what is wrong, each problem with a key that stays the same while it
lasts:

- an Argo CD application that is out of sync, that has been degraded,
  missing or of unknown health for more than ten minutes, or that has been
  progressing for more than half an hour (an app is degraded for a moment
  whenever one of its pods is replaced). Since when comes from the
  application's `status.health.lastTransitionTime`. An Argo CD that does not
  write it gets no such patience: degraded counts at once there, and
  progressing is not reported;
- pods that crash, cannot pull their image, or wait to start for more than
  ten minutes, one problem per Deployment, StatefulSet or DaemonSet;
- a Deployment that Kubernetes has called unavailable for more than five
  minutes (`Available=False`: fewer pods available than its rollout strategy
  may leave it with, which is no pod at all for a single pod with the default
  strategy). The problem says since when (`since`). A Deployment that may
  lose every pod in a rollout, with `maxUnavailable` as large as its
  replicas, is never called so and is not reported here;
- a workload whose pods keep being replaced (see below);
- a CronJob whose last run failed, or that missed two runs in a row. The
  problem says why Kubernetes gave up on the last Job (`reason`, such as
  `DeadlineExceeded`, `BackoffLimitExceeded` or `PodFailurePolicy`, and left
  out when the Job gives none), when the last good run was (`lastSuccess`)
  and how many runs are missing since (`missedRuns`, counted up to 100). A
  run counts as missing once it is an hour late, or as soon as its Job has
  failed. The count is left out for a schedule it cannot be made from, such
  as one that names a day or a month;
- a node that is not ready or under disk, memory or PID pressure;
- fewer than three ready nodes with the role `node-role.kubernetes.io/etcd`,
  if any node has it (a cluster on SQLite has none and is not judged);
- an ExternalSecret that is not ready;
- a Longhorn volume that is faulted, or attached and not healthy (degraded
  counts after 30 minutes, the time a rebuild after a reboot may take);
- an attached Longhorn volume whose newest completed backup is older than
  36 hours (a volume younger than that is given its first night);
- an address in `CLUSTER_PROBES` that does not answer, or answers with a
  5xx (a redirect to a sign-in counts as an answer). An address written with
  a leading `?` may stay silent, for a machine that is sometimes booted into
  another system; if it answers with a 5xx, that is still a problem.

Pods that are replaced again and again show in no single look: at any one
moment the workload has its pod, or is without one for a minute. So
`cluster_health` counts the pods of each Deployment, StatefulSet and
DaemonSet that were made in the last hour, and remembers them from one call
to the next: its answer carries `seen`, and the caller hands that back with
the next call. The pods a new pod template brought are its rollout and are
not counted, as many of them as the workload has pods. A workload churns
when more than twice its pods were replaced in an hour, which is three for a
workload of one pod. Its size is the largest it had in that hour, so the
pods a scale-up added are no churn once it is scaled down again. A night of
node reboots stays below that. Three workloads churning at once are one
problem of the cluster (`churn/cluster`), and each of them carries
`under: churn/cluster`. A Deployment that became unavailable when one of its
pods was replaced, or had one replaced since, carries `under` too, so a
watch can say one thing once. One whose last replacement was earlier is down
for a reason of its own and carries none.

`cluster_health` also lists the containers that were killed for memory in
the last 24 hours (`outOfMemory`). The list stands next to the problems and
adds none to them: a container that was killed may be running well again,
and a watch pushes every problem. Each entry has a `key`
(`oom/<namespace>/<kind>/<name>/<container>`), the `kind`, `namespace` and
`name` of the workload, the `pod`, the `container`, the time of the kill
(`at`) and how often the container was started again (`restarts`). A
container of a workload is listed once, with its newest kill, the newest
first and 20 at most. A Job's pod stands under the CronJob that made the
Job. Init containers count, and so do pods that have ended. The list shows
where a memory limit is too low.

Where a handgrip may help, the problem names it, and a tool does it:
`cluster_restart` restarts a Deployment whose pods crash, `cluster_rerun`
starts a failed CronJob's Job again, `cluster_refresh` asks Argo CD to
compare an application with git again, and `cluster_resync` asks ESO to
fetch an ExternalSecret again. etcd and Longhorn problems have no handgrip:
they need a person.

Two more are for a lost node, and are off unless they are set up.
`cluster_hold_reboots` takes kured's lock (`CLUSTER_KURED`), so that the
nightly OS reboot does not take a second node. The hold runs out after
twelve hours unless it is renewed, and it is never taken from another
holder. `cluster_close_node` (`CLUSTER_CLOSE_NODES`) cordons a node that is
up but cannot attach volumes, because its Longhorn driver has been down for
five minutes. Pods that are replaced then start on another node. It is
refused when no other node takes pods, and the pods that run stay. Once the
reason is gone, `cluster_health` lists the way back under `settle`:
`cluster_open_node`, and `cluster_release_reboots` when every node is ready
and every attached volume has its replicas. Neither undoes what a person
did. What a lost node explains is marked `under` it: a volume that lost a
replica or an app that began to wait within a quarter of an hour of the loss,
a pod held to that node, an app that is short of such pods alone, and the
address of a Service whose Deployment waits like that (the two have to carry
the same name). An app that differs from git is never marked. A pod that is
being deleted on a lost node is not reported: it stays listed until the node
is back, and the pod that replaces it is judged on its own.
`cluster_logs` and `cluster_events` show why.

What may be read and touched is narrowed by namespace allow lists, and a list
left out allows nothing: logs and events only where `CLUSTER_LOG_NAMESPACES`
says, restarts and resyncs where `CLUSTER_HEAL_NAMESPACES` says, reruns where
`CLUSTER_RERUN_NAMESPACES` says, and never of a suspended CronJob. A log can
hold a credential, and a model reading it may have been talked into sending
it on, so the namespaces of the secret store, the GitOps controller and the
tunnel belong on no list. What is read is cut, and tokens, passwords, keys,
cookies and credentials in URLs are blanked as a backstop. The deployment's
RBAC should be narrowed to the same lists, so they hold even if this code is
bypassed.

With `CLUSTER_LOGS_URL` set to a log store that speaks VictoriaLogs' query
API, `cluster_logs_search` finds lines a pod's own log no longer has, such
as those of a pod that is gone. The query is LogsQL. The time range is the
last hour unless the call names one, and 24 hours at most. The answer is
the newest 200 lines and 64 KB at most, blanked like a log, the pod and the
container of a line included. Rows of a query that counts or groups come in
the order the query gave them, and the first of them when there are too
many. The namespace is not part of the query: it goes to the store as
`extra_filters`, which the store applies to the query and to every query
inside it, and it has to be on `CLUSTER_LOG_NAMESPACES`. Without the setting
the tool is not listed.

A list the API server refuses with 429 while its cache warms up after a
restart is asked for again after its Retry-After, up to three times and for
at most ten seconds, so one server restarting does not fail a run.

A job, `cluster-watch`, calls it every ten minutes and hands back the
`seen` of its last call, which it keeps in its state. It pushes only when a
problem is new or gone, uses each handgrip at most once in six hours per
problem, and asks the model for a two-line diagnosis from the log and the
events only for a new problem. A run that finds nothing new uses no tokens.
What it cannot put right waits for a fix in git, which goose can propose in
the chat with the same tools.

## Fixes through git

`aemtli mcp-fixes` hands a chore the cluster's manifests as they stand in
the GitOps repository, and two ways to change them. A fix as whole files
becomes a pull request that a person merges, unless all it changes is such a
number as below, in a folder where ämtli may merge on its own. A number that
only has to go up, such as a memory limit after a kill or a probe's timeout,
becomes a pull request that ämtli merges itself once its checks are green.

| Tool | |
| --- | --- |
| `fixes_folders`, `fixes_files`, `fixes_read`, `fixes_find`, `fixes_open` | read |
| `fixes_propose` | the whole new text of 1 to 3 manifests of one folder: one commit, one pull request |
| `fixes_raise` | 1 to 4 values that are there, each to a higher number: one commit, one pull request |
| `fixes_merge` | one fix into the branch the cluster follows, by rebase, if all of it is harmless |
| `fixes_revert` | a pull request that takes a merged fix back |

The chore reads logs and events, and strangers write part of those. So
nothing here depends on who asks, or on what a pull request says about
itself:

- Two lists of folders under `FIXES_PATH` say where. `fixes_propose` writes
  in `FIXES_FOLDERS`. `fixes_raise` writes in `FIXES_FREE_FOLDERS`, and
  `fixes_merge` merges only there. The tools read in both, and a list left
  out allows nothing. `fixes_folders` answers the two lists.
- A path is a folder of those lists, then plain names, then `.yaml` or
  `.yml`. Nothing outside the manifests folder can be named, and no name
  begins with a dot, which keeps `.github` out of reach.
- No tool adds, removes or renames a file. Only plain files count: a
  symbolic link or an executable file is not read, written or merged. A
  manifest is 64 KB at most, also after a raise, and has to parse as YAML.
- `fixes_raise` takes no text for a file. It names a value by its file, the
  kind and name of its document, and its place as `fixes_find` lists it,
  for example `spec.template.spec.containers[0].resources.limits.memory`,
  and gives a higher number. The server writes that number where the old
  one stood, and every other byte of the file stays.
- `fixes_merge` goes by the change in git and nothing else. It reads the
  commit, its parent and the branch through the Git Data API. The pull
  request has to be on a branch `aemtli-fix/...` of the same repository, as
  one commit with one parent, and its head has to be the commit the caller
  names. Every check on that commit is green, at least one passed, and
  every one was read. GitHub calls the pull request clean, and the branch
  has not changed a file of the fix since the fix was written. Every file
  is a manifest in one free folder, at a path the tools would take as well,
  and the judge below calls the whole change harmless. The pull request,
  the branch and the checks are read once more just before the merge:
  GitHub holds the merge to its head, but not to the branch it goes into,
  to the line under the fix, to what that branch holds, or to a check its
  rules do not require.
- The words of the caller are data. `problem` and `why` stand in the pull
  request inside a fence, where GitHub shows them letter for letter, and
  `why` under a line that says it is ämtli's own reasoning and that no
  person has checked it. In the title every `@` and `#` is written so that
  nobody is mentioned and nothing is referenced. The commit message is
  written by the server alone, because GitHub acts on what a commit says:
  it closes issues and skips checks.

The judge (`src/mcp/fix-judge.mjs`) compares each file before and after. A
change is harmless when at most four values differ in all, each is on the
list below, each goes up to at most twice what it was and at most to its
cap, a request goes up only where its limit stands beside it and not above
it, and no other byte of the file differs. A file is judged as it stands: a
request's limit can be somewhere else, in the base a patch is laid over or
in a LimitRange, and a request without its limit in view waits for a person.
So a free folder holds each of its workloads whole: a patch elsewhere that
sets the same value, such as a kustomize overlay, makes the raised value not
the one that counts, and a request raised beside its limit can end above
the limit the patch sets. Nor does a free folder copy a value of a workload
into another field (kustomize `replacements`): the judge sees the value it
raises, not the field that follows it.

| Value | Cap |
| --- | --- |
| `resources.limits.memory` of a container or an init container | `2Gi` |
| `resources.requests.memory` | `1Gi` |
| `resources.limits.cpu` | `2` |
| `resources.requests.cpu` | `1` |
| `timeoutSeconds`, `periodSeconds` and `initialDelaySeconds` of a container's liveness, readiness or startup probe | `600` |
| `failureThreshold` of the same probes | `60` |
| `terminationGracePeriodSeconds` of the pod | `600` |
| `activeDeadlineSeconds` of a Job, or of a CronJob's Job | `14400` |
| `startingDeadlineSeconds` of a CronJob | `3600` |

The values count in a Deployment, StatefulSet or DaemonSet (`apps/v1`) and
in a CronJob (`batch/v1`). A plain Job (`batch/v1`) has only its
`activeDeadlineSeconds` on the list. Kubernetes refuses every change to the
pod of a Job that exists, and a refused manifest stops the sync of the whole
application, so a raise there would not be harmless. For the same reason no
container's resources are raised in a pod that sets `resources` for all its
containers together. Kubernetes refuses a container limit above the pod's,
and requests that add up to more than the pod's, and the judge does not work
those sums out. An init container's probes are not on the list either.

A number is digits, at most three after the point, and a unit: no sign, no
exponent, no leading zero. A changed comment, a moved line, a new key, other
quotes or another document are differences besides the values, so each
waits for a person. So does a document with an anchor, an alias, a tag, a
merge key or a YAML directive, a value inside `{ ... }` or `[ ... ]`, a
`kustomization.yaml` and a Helm values file. `fixes_find` lists these
values for the documents of one kind and name, each with the container it
belongs to and how far a raise would take it (`upTo`, in the value's own
unit, `null` when not at all, also when the longer number would take the
file past 64 KB). A document `fixes_raise` cannot change at
all, in a folder where values are not raised, in a file the judge does not
rule on or as one of two documents of one kind and name in a file, has
`null` everywhere and says why in `held`.

Harmless means that the manifest stays valid and only grows within its
bounds. It does not mean that the cluster takes the new pod. A larger
request, or a larger limit on a container that names no request (Kubernetes
then takes the limit as the request), can leave a pod Pending. A LimitRange
or a ResourceQuota of the namespace can refuse it outright: the Deployment
is accepted, its new pods are not, and the rollout stalls with the reason in
the events. A client that merges a raise watches the workload afterwards, as
the deployment's heal job does, and takes the raise back when it is worse
off.

When `fixes_merge` does not merge, it answers `{ merged: false, why,
detail }` with the first of these that holds:

| `why` | |
| --- | --- |
| `moved` | the head is not the commit the caller named, or the pull request (where it goes, the line under the fix) changed while it was judged |
| `red` | a check failed, which is told at once, or all are in and none passed, also when that came about while the fix was judged |
| `pending` | a check is still to come, none has reported yet, or not all could be read, also when a check began again while the fix was judged |
| `not-clean` | GitHub does not call it clean (a draft, a conflict, behind its base), or the branch changed a file of the fix since it was written, also while it was judged |
| `not-free-folder` | a file lies outside `FIXES_FREE_FOLDERS`, or at a path the tools would not take (a name that begins with a dot, a file that does not end in `.yaml` or `.yml`), or the files lie in more than one folder |
| `not-harmless` | the judge's reasons, a description without the line that names the fix's problem, or more than one commit, which is said before the folder is looked at |
| `limit` | the day's merges are used up, or the same problem was fixed less than a day ago |

The last three are only said of a pull request whose checks are green,
which is when a chore can ask the owner for the click.

The counts hold whatever the caller does. `FIXES_MAX_OPEN` fixes may be open
at once, reverts included, and one per problem (`key`): `fixes_propose` and
`fixes_raise` open nothing beyond that and name the fixes that are open.
`fixes_merge` merges `FIXES_MAX_PER_DAY` fixes in 24 hours, counting every
merged fix whoever merged it, a revert too, and no second one for the same
problem within a day. The counts are read from GitHub before each write, so
the server takes its writes one after another. That holds within one
process, and a gateway starts a process for each session, so run this
server's gateway with `GATEWAY_MAX_SESSIONS=1`. A merge the process made
counts at once, also before GitHub lists it. The next process starts from
what GitHub lists.

When GitHub's answer to a new pull request does not come (a timeout, a
gateway in between that gave up), the server asks for the pull request by
its branch. If that gets no answer either, the branch stays and the call
fails: deleting the branch would close a pull request that may be there.
A merge whose answer does not come is read back the same way. Without an
answer to that either, it counts as done in this process until the pull
request is seen open again.

`fixes_revert` takes a merged fix back: a pull request that puts every file
it changed back to what it was, if the branch still holds exactly what the
fix wrote. `fixes_merge` merges it when it is the exact undoing of a fix
that was harmless itself. No count stops a revert: `fixes_revert` opens one
however many fixes are open, and `fixes_merge` does not hold it to the day's
number. Once merged it counts for the fixes after it, like any merged fix,
because whether a pull request takes another back stands in its text, and a
text can be edited.

One thing this cannot rule out: between its last look and GitHub's own
merge the branch can move, and GitHub has no way to merge onto a named
commit. A change to a file of the fix that reaches the branch in that
moment is combined with the fix by GitHub, and nobody judged the two
together. Likewise a person who points the pull request at another branch
in that moment gets the merge there. Branch protection applies as for
anyone: a required check that is red stops the merge.

The tools are made to be allowed in the gateway's policy. Three of them
only open pull requests, and what `fixes_merge` merges is decided by the
rules above, whoever calls it. Hold none of the four that write: a call the
owner approves runs in a process of its own, beside the session's, and the
counts would not see each other. `github_merge` of the repositories gateway
stays held.

Settings: `FIXES_REPO` (`owner/name`), `FIXES_PATH` (the folder the
manifests live in), `FIXES_BRANCH` (`main`), `FIXES_FOLDERS` and
`FIXES_FREE_FOLDERS` (comma-separated, each one plain folder name; any
other entry stops the server at its start), `FIXES_MAX_PER_DAY` (3),
`FIXES_MAX_OPEN` (3), `FIXES_TOKEN_FILE`, and for a different host
`GITHUB_API`. Without `FIXES_TOKEN_FILE` it uses the GitHub App
(`GITHUB_APP_ID`, `GITHUB_APP_KEY_FILE`) and asks for a token that reaches
only `FIXES_REPO`, with Contents and Pull requests to write, Checks and
Commit statuses to read, and nothing else. A token in a file should be a
fine-grained one with the same permissions and no Workflows permission.

## A chore that missed its slot

A Job whose pod finds no node waits until its `activeDeadlineSeconds` run out
and has then done nothing. The web pod looks every five minutes for a chore
whose last slot passed that way, or for which no Job was made in time, and
starts it again as soon as it can:

- on the same day only, in the CronJob's time zone. A slot of an earlier day
  stays missed, and the dashboard shows it as an empty box;
- once: a run since the slot, also one started by hand, settles it. A Job
  that again found no node is followed by another until midnight, since the
  chore still has not run;
- one run for the last slot, not one for each slot missed before it;
- one chore at a time, so a cluster that has just come back does not get all
  of them together.

A run that began and failed is not repeated: it may have done part of its
work, and its page says why it failed. Nor is a chore whose next slot is at
most half an hour away, one without `activeDeadlineSeconds`, or one so late
that this deadline could pass midnight. The page of the run says "Caught up".

A chore that should never run late says so on its CronJob:

```yaml
metadata:
  annotations:
    aemtli.sapn.ch/catch-up: "false"
```

## A chore whose pod is lost

A Job can give a chore a second pod. It should when the cluster took the
first one: a node was drained, the pod was evicted, its volume went away. It
should not when the chore ran and failed, because that run is on the
dashboard with its reason, and a second run would do the same work again and
spend the same tokens. `aemtli run` and `aemtli job` say which it was with
their exit code:

| Exit code | What happened | A second pod |
| --- | --- | --- |
| 0 | the run succeeded, or finished degraded and said what was missing | no |
| 1 | the runner itself crashed on an error nothing caught, which a second pod would repeat | no |
| 2 | nothing ran: a recipe's name or a setting is wrong | no |
| 70 | the run failed, and its record says why | no |
| 75 | the run could not be written down: the volume is gone, full or read-only | yes |
| 143 | the pod was told to stop (SIGTERM), and the run is recorded as stopped | yes |
| any other | the pod died without a word: killed, out of memory, its node gone | yes |

A CronJob reads that with a pod failure policy and a small `backoffLimit`,
as the example's CronJobs do:

```yaml
jobTemplate:
  spec:
    backoffLimit: 2
    podFailurePolicy:
      rules:
        # The cluster took the pod (a drain, an eviction, a preemption):
        # another pod, and this one does not count against backoffLimit.
        - action: Ignore
          onPodConditions:
            - type: DisruptionTarget
        # The chore failed and said so, or could not start: no second try.
        - action: FailJob
          onExitCodes:
            containerName: run
            operator: In
            values: [1, 2, 70]
```

`activeDeadlineSeconds` still ends the Job, however many pods it had.

A run that a lost pod left at "running" is closed as failed when the next run
of the chore starts, so the dashboard shows the run that was cut and the one
that did the work. The second pod starts from what the first one saved: a
job that acts outward calls `ctx.saveState()` after each step.

## A server that is told to stop

`aemtli web`, `aemtli mcp-gateway` and `aemtli model-proxy` end in order when
their pod is moved. On SIGTERM they stop listening, finish the calls they are
answering, and exit. A call that arrives after that is refused, and a
refused connection is the one failure every client here tries again, so it
reaches the next pod. An answer given while stopping closes its connection,
so that the caller's next call is a new connection and not one more call for
a server on its way out. A gateway closes its MCP servers after the tools
that are running, not before, and it lets a tool finish whose caller has gone
meanwhile: a tool that was cut may have run or not, and nobody can tell
which.

They take `STOP_GRACE_SECONDS` for this (25, under the 30 seconds Kubernetes
gives a pod unless told otherwise). What is not done by then is cut, and the
last log line says how many calls that were. A gateway whose tools run for
longer needs a longer `terminationGracePeriodSeconds` on its pod, and the same
number less a few seconds here.

## Logs

Every pod writes one line per event to stdout, as JSON with the same fields
everywhere, so a log store can filter by them:

```json
{"time":"2026-01-05T06:13:02.114Z","level":"info","component":"mcp-gateway","message":"read_thing: ok","gateway":"epost","tool":"read_thing","outcome":"ok","ms":212,"bytes":1840}
```

`time`, `level` (`info`, `warn` or `error`), `component` (the `aemtli`
command) and `message` come first, then what the event is about: `recipe` and
`run` in a job's pod, `gateway` and `tool` in a gateway, `method`, `path` and
`status` in the model proxy, `ms` and `bytes` where something was measured,
and `error` with its message, its `code` and its stack. On a terminal the
lines are plain text; `LOG_FORMAT=json` or `LOG_FORMAT=text` chooses.

A line never carries a secret, the text of a letter or a mail, or the value
of a tool's argument. A gateway logs a call by its tool, how it went, how
long it took and how many bytes came back. The model proxy logs a path
without its query. A job's pod logs what the runner did. What the job writes
with `ctx.log`, and why a run failed, stay in `run.log` and on the run's
page. The logger is the backstop behind that: a field named like a secret is
blanked, a field called `arguments`, `args`, `params`, `body`, `input` or
`content` is reduced to its names and its size, and every string is
searched for tokens, passwords and credentials in URLs, and cut.

A third-party MCP server's own stderr is passed on line by line, searched the
same way and then cut at 300 characters a line. What such a server prints is
up to it.

A gateway logs under `GATEWAY_NAME`, or under its pod's name without the
suffixes Kubernetes adds: `aemtli-mcp-epost-7c9f8d6b5-x2x4q` is `epost`.

## Settings

`aemtli web`:

| Variable | Default | |
| --- | --- | --- |
| `AUTH_MODE` | `access` | `none` only for a laptop |
| `CF_ACCESS_TEAM_DOMAIN` | | `<team>.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | | the Access application's AUD tag |
| `ALLOWED_EMAILS` | | comma-separated |
| `PUBLIC_ORIGIN` | | `https://<host>`; required with Access, for the origin checks |
| `GOOSE_SERVE_HOST`, `GOOSE_SERVE_PORT` | `127.0.0.1`, `3284` | |
| `GOOSE_SERVER__SECRET_KEY` | | without it the chat is off |
| `DATA_DIR`, `RECIPES_DIR` | `/data`, `/recipes` | |
| `CHAT_CWD` | `/data/workspace` | goose's working directory for chat sessions |
| `DISPLAY_TIME_ZONE` | `UTC` | the zone the dashboard shows times and weeks in, e.g. `Europe/Zurich` |
| `GATEWAYS` | | JSON: `[{"name":"epost","title":"ePost","url":"http://aemtli-mcp-epost:8081","mcp":"http://aemtli-mcp-epost:8080/mcp"}]`. `url` is the approvals port; with `mcp`, every chat session gets the gateway as a tool server |
| `GATEWAY_TOKENS_DIR` | | one file per gateway, named after it, with its approvals token. A gateway with `"tokenFile": "/abs/path"` in `GATEWAYS` reads its token from there instead |
| `VAPID_PRIVATE_KEY_FILE` | | the Web Push key (PEM, P-256); without the file, no Web Push |
| `VAPID_SUBJECT` | `PUBLIC_ORIGIN` | a `mailto:` address or `https://` URL the push services can reach you at |
| `PUSH_FILE` | `$STATE_DIR/push-subscriptions.json` | the devices that turned Web Push on |
| `NTFY_URL`, `NTFY_TOPIC`, `NTFY_TOKEN_FILE` | | pushes also go to ntfy; optional |
| `NOTIFY_PORT`, `NOTIFY_TOKEN_FILE` | | the port where jobs hand in a push, and its token; without the file the port stays closed |
| `NOTIFY_STATE_FILE` | `$DATA_DIR/notified.json` | which held calls were pushed already |
| `STATE_DIR` | | where the UI keeps the favourite chores and which conversations are archived; without it there are neither |
| `STOP_GRACE_SECONDS` | `25` | how long the calls in flight get to finish on SIGTERM; also for `aemtli mcp-gateway` and `aemtli model-proxy` |

`aemtli mcp-gateway`: `MCP_COMMAND` (the server's argv as JSON),
`POLICY_FILE`, `ADMIN_TOKEN_FILE` (at least 16 characters), `STATE_DIR`
(`/state`), `PORT` (8080, for agents), `ADMIN_PORT` (8081, for the UI), and
`GATEWAY_ACCOUNT` for a server with a login of its own: the tools that tell
and renew it, as
`{"status":{"tool":"verify-login"},"login":{"tool":"login","arguments":{"force":true}}}`.
`GATEWAY_NAME` is the name it logs under (see Logs), `STOP_GRACE_SECONDS`
how long running tools get to finish when the pod is stopped.
`GATEWAY_MAX_SESSIONS` (8) is how many sessions it serves at once, each
with a server process of its own. A new session past that closes the
oldest once the calls running in it are done, and starts when that process
has ended. Sessions asked for at once are made one after the other. The
fixes server wants 1. Every other variable passes through to
the MCP server, which is how it gets its credentials.

`aemtli mcp-kanban`: `KANBAN_URL` (the byge board inside the cluster, e.g.
`http://kanban.kanban.svc.cluster.local:17808`), and for the identity
`KANBAN_TOKEN_FILE` (a projected service account token) or, for byge's service
header, `KANBAN_USER_HEADER` (byge's `AUTH_SERVICE_HEADER`) with `KANBAN_AS`
(the group in byge's `AUTH_SERVICE_GROUP`, which each board grants). See
[the kanban board](#the-kanban-board).

`aemtli mcp-transport` needs no setting. `TRANSPORT_API` points it at
another address of the same API (`https://transport.opendata.ch/v1`).

`aemtli mcp-cluster`: the pod's service account (cluster-wide reads of
pods, workloads, Jobs, CronJobs, nodes, Argo CD applications and
ExternalSecrets; logs and events, patching Deployments and ExternalSecrets,
and creating Jobs only in the namespaces of the lists below; patching
Applications in Argo CD's namespace; reading Longhorn volumes and backups in
`longhorn-system`, if Longhorn is installed), `CLUSTER_PROBES` (addresses to
look at, a leading `?` for one that may stay silent), and
`CLUSTER_LOG_NAMESPACES`, `CLUSTER_HEAL_NAMESPACES` and
`CLUSTER_RERUN_NAMESPACES`. All are comma-separated. Optional:
`CLUSTER_LOGS_URL`, the address of a log store for `cluster_logs_search`
(`http://victorialogs.logs.svc:9428`), and `CLUSTER_LOGS_NAMESPACE_FIELD`
(`namespace`), the field its lines carry their namespace in;
`CLUSTER_KURED`, kured's DaemonSet as `namespace/name`, which the account
must then be able to patch; and `CLUSTER_CLOSE_NODES=true`, for which it
must be able to patch nodes. RBAC cannot narrow either to one annotation or
to the cordon, so pair them with an admission policy that does.

`aemtli model-proxy`: `MODEL_UPSTREAM` (`https://api.anthropic.com`),
`MODEL_AUTH_HEADER` (`x-api-key`; `authorization` for OpenAI-style APIs),
`MODEL_AUTH_PREFIX` ("Bearer " with its space, for those), `MODEL_KEY_FILE`
(`/secrets/model/key`), `MODEL_ALLOW_PATHS` (`/v1/`).

`aemtli job`: `RECIPES_DIR`, `DATA_DIR`, `AEMTLI_TRIGGER`, `AEMTLI_KEEP_RUNS`,
`MCP_GATEWAYS` (JSON: `{"epost":"http://aemtli-mcp-epost:8080/mcp"}`),
`ANTHROPIC_HOST` with a placeholder `ANTHROPIC_API_KEY` for the proxy, and
for `ctx.notify` either `NOTIFY_URL` (the web pod's notify port, e.g.
`http://aemtli-web:8082/notify`) with `NOTIFY_TOKEN_FILE`, or the same
`NTFY_URL`, `NTFY_TOPIC` and `NTFY_TOKEN_FILE` the UI uses, plus
`PUBLIC_ORIGIN` for the link a push carries and
`KANBAN_PUBLIC_URL` for the one a card carries.

`aemtli run`: `RECIPES_DIR`, `DATA_DIR`, `AEMTLI_TRIGGER` (`schedule`,
`manual` or `catch-up`), `AEMTLI_MAX_TURNS` (goose's own default is 1000), `AEMTLI_KEEP_RUNS`
(50), and goose's own variables (`GOOSE_PROVIDER`, `GOOSE_MODEL`, and for the
proxy `ANTHROPIC_HOST` plus a placeholder `ANTHROPIC_API_KEY`).

## Development

```sh
npm ci
npm run gate      # lint, hygiene, tests with a coverage floor
# the UI on :8080 without Access, against a cluster API of your choice
K8S_BASE_URL=http://127.0.0.1:8001 K8S_NAMESPACE=aemtli K8S_TOKEN=x npm run web
```

The tests use a fake goose for the runner, a fake Kubernetes API, a fake ACP
server for the WebSocket proxy, and a fake model (`test/fixtures/fake-llm.mjs`)
that speaks both the OpenAI and the Anthropic API, can call a shell tool, and
can insist on one API key. With a real goose 1.54 and that fake model, the
whole chain has been driven in Chromium: chat, a tool call with its
permission prompt, "Run now", and a run through the model proxy that only
succeeds with the key the proxy adds.

## Licence

MIT. The typeface in `public/fonts/` is Schibsted Grotesk by the Schibsted-Grotesk
Project Authors, under the SIL Open Font License (`public/fonts/OFL.txt`).
