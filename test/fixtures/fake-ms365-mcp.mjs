// The calendar tools of ms-365-mcp-server over stdio, on the calendar in
// fake-calendar.mjs. The gateway starts a server for each session, so the
// calendar is kept in FAKE_CALENDAR_FILE: what one run of a job entered is
// there for the next. Each start adds a line to FAKE_CALENDAR_STARTS, so a
// test can count the sessions a job opened.
import { appendFileSync } from 'node:fs';
import { serveStdio } from '../../src/mcp/stdio.mjs';
import { fakeCalendar } from './fake-calendar.mjs';

if (process.env.FAKE_CALENDAR_STARTS) appendFileSync(process.env.FAKE_CALENDAR_STARTS, 'started\n');

const calendar = fakeCalendar({
  file: process.env.FAKE_CALENDAR_FILE,
  pageSize: Number(process.env.FAKE_CALENDAR_PAGE ?? 1000),
  loseCreate: Number(process.env.FAKE_CALENDAR_LOSE ?? 0),
});

const tools = Object.entries(calendar.tools).map(([name, run]) => ({
  name,
  description: `${name}, as ms-365-mcp-server names it.`,
  inputSchema: { type: 'object' },
  run,
}));

await serveStdio({ name: 'fake-ms365', version: '1', tools, log: () => {} });
