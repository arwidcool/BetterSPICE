import { uiText } from '@/locales/language';
// Connect Claude (web app only): this tab's end of the pairing. It opens a WebSocket to the Worker's Durable Object
// (web/claude.js), shows the pairing code, asks its user to Allow Claude, and then runs each tool call Claude makes
// with the same dispatcher the desktop app's agent API uses (agent/bridge.ts callAsAgent), as the author "Claude", so
// every call is in the Activity panel like a desktop agent's. Nothing runs before the user presses Allow.
import { signal } from '@preact/signals';
import { callAsAgent } from '@/agent/bridge';
import { openDialog, showToast } from '@/state/ui';
import { cleanArgs, errorResult, filterExamples, toMcpResult, TAB_OPEN_TOOLS, MAX_NEW_TABS, MAX_QUEUED, type McpResult } from './shape';
import TOOLS from '../../../../web/mcp-tools.json';

export type Phase = 'off' | 'connecting' | 'waiting' | 'asking' | 'allowed' | 'live' | 'ended';
export interface LinkState { phase: Phase; code: string; ttl: number; since: number; from: string; calls: number; last: string; reason: string; mismatch: boolean }
const IDLE: LinkState = { phase: 'off', code: '', ttl: 0, since: 0, from: '', calls: 0, last: '', reason: '', mismatch: false };
export const link = signal<LinkState>(IDLE);
export const AUTHOR = 'Claude';

let ws: WebSocket | null = null;
let claimId = '';
let chain: Promise<unknown> = Promise.resolve();
/** The tools the server offers (web/mcp-tools.json): a call for any other name is refused here, whatever the server sent. */
const ALLOWED = new Set<string>((TOOLS as { name: string }[]).map(t => t.name));
/** Counts a pairing: `gen` changes when it ends, so a call still queued then does nothing. `queued` calls are waiting or running, `opened` tabs Claude opened. */
let gen = 0, queued = 0, opened = 0;
const set = (p: Partial<LinkState>) => { link.value = { ...link.peek(), ...p }; };

export const connectorUrl = () => `${location.origin}/mcp`;
export const claudeCodeCommand = () => `claude mcp add --transport http betterspice ${connectorUrl()}`;

async function runTool(tool: string, rawArgs: unknown): Promise<McpResult> {
  let args;
  try { args = cleanArgs(tool, rawArgs); } catch (e: any) { return errorResult(e.message); }
  // Claude may open a few new tabs in one session, not hundreds (each is kept in memory and restored later)
  if (TAB_OPEN_TOOLS.includes(tool) && args.newTab !== false) {
    if (opened >= MAX_NEW_TABS) return errorResult(`Claude may open at most ${MAX_NEW_TABS} new tabs in one session. Close some, or go on in the current tab (newTab: false).`);
    opened++;
  }
  if (tool === 'list_examples') {
    const d = await import('@/panels/examples/data');
    await d.loadExamples();
    return toMcpResult(tool, { result: filterExamples(d.examples.peek(), args) });
  }
  return toMcpResult(tool, await callAsAgent(tool, args, AUTHOR));
}

function reply(msg: object) { try { ws?.send(JSON.stringify(msg)); } catch { /* closed */ } }

/** Opens the pairing: a new code from the server. */
export function startPairing() {
  if (ws) return;
  gen++; queued = 0; opened = 0;
  set({ ...IDLE, phase: 'connecting', since: Date.now() });
  let sock: WebSocket;
  try { sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/claude/ws`); }
  catch { set({ phase: 'ended', reason: 'This browser could not open the connection.' }); return; }
  ws = sock;
  sock.onmessage = ev => {
    let m: any;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.t === 'code') set({ phase: 'waiting', code: String(m.code), ttl: Number(m.ttl) || 600, since: Date.now() });
    else if (m.t === 'claim') { claimId = String(m.id); set({ phase: 'asking', from: String(m.from || 'Claude'), mismatch: m.mismatch === true }); openDialog('claude'); }
    else if (m.t === 'claim-over') { claimId = ''; if (['asking', 'allowed'].includes(link.peek().phase)) set({ phase: 'waiting', from: '' }); }
    else if (m.t === 'paired') { set({ phase: 'live', since: Date.now(), calls: 0, last: '' }); showToast(uiText("Claude is connected to this circuit. You can disconnect at any time in Help > Connect Claude."), 6000); }
    else if (m.t === 'ended') { gen++; set({ phase: 'ended', reason: String(m.reason || 'The connection ended.') }); }
    else if (m.t === 'call' && link.peek().phase === 'live') {
      const id = m.id, tool = String(m.tool), my = gen;
      // only the tools the server offers, and a short queue: the tab never works through a backlog
      if (!ALLOWED.has(tool)) { reply({ t: 'result', id, error: `The tool ${tool.slice(0, 40)} is not one of the BetterSPICE web tools.` }); return; }
      if (queued >= MAX_QUEUED) { reply({ t: 'result', id, error: 'The tab is still busy with earlier calls. Wait a moment and try again.' }); return; }
      reply({ t: 'ack', id }); // at once, before the call may wait for earlier ones: the server ends a pairing whose tab does not answer
      queued++;
      set({ calls: link.peek().calls + 1, last: tool });
      // one call at a time: the dispatcher edits the one open circuit
      chain = chain.then(async () => {
        try {
          if (gen !== my || link.peek().phase !== 'live') return; // the pairing ended while this call waited: nothing runs
          let out: McpResult;
          try { out = await runTool(tool, m.args); } catch (e: any) { out = errorResult(`${tool} failed in the browser tab: ${e?.message || e}`); }
          if (gen === my) reply({ t: 'result', id, result: out });
        } finally { queued--; }
      });
    }
  };
  sock.onclose = () => {
    if (ws === sock) { ws = null; gen++; }
    const s = link.peek();
    if (s.phase !== 'ended' && s.phase !== 'off') set({ phase: 'ended', reason: s.reason || 'The connection to the server closed.' });
  };
  sock.onerror = () => { /* onclose follows */ };
}

/** The user's answer to "Claude wants to control this circuit". */
export function answerClaim(allow: boolean) {
  if (link.peek().phase !== 'asking') return;
  reply({ t: 'claim-reply', id: claimId, allow });
  claimId = '';
  set({ phase: allow ? 'allowed' : 'waiting', from: allow ? link.peek().from : '', mismatch: false });
}

/** Ends the pairing now: the server forgets the token, so Claude cannot call any more. */
export function disconnect() {
  gen++;
  if (ws) { reply({ t: 'bye' }); try { ws.close(1000); } catch { /* closed */ } ws = null; }
  set({ ...IDLE, phase: 'off' });
}
