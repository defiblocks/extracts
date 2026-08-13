/**
 * Self-contained file logger for the agent.
 *
 * The tracker runs as a TUI-launched node process (no systemd unit), so its
 * stdout is consumed by the TUI and `journalctl` has nothing to read. To make
 * the on-demand admin log fetch actually work, we mirror every console line to a
 * timestamped, size-rotated file under the config dir. The log-fetcher reads
 * THIS file (filtered by the requested time window), not journalctl.
 *
 * Dependency-free: patches console.{log,info,warn,error} to also append
 * `<ISO> <LEVEL> <message>` to <configDir>/logs/agent.log. Original console
 * behaviour (TUI/terminal output) is preserved.
 */
import { mkdirSync, createWriteStream, statSync, renameSync, existsSync, type WriteStream } from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { format } from 'util';

const MAX_BYTES = 25 * 1024 * 1024; // rotate at 25 MB; 1 backup → ~50 MB of history
const CONFIG_DIR = process.env.RIFT_AGENT_CONFIG_DIR || join(homedir(), '.rift-agent');
const LOG_DIR = join(CONFIG_DIR, 'logs');
const LOG_FILE = join(LOG_DIR, 'agent.log');
const LOG_FILE_1 = join(LOG_DIR, 'agent.log.1');

let stream: WriteStream | null = null;
let bytes = 0;
let patched = false;

/** Open the log stream with an error listener so an I/O error (disk full, EACCES)
 *  disables file logging instead of crashing the agent via an unhandled 'error'. */
function openStream(): WriteStream {
  const s = createWriteStream(LOG_FILE, { flags: 'a' });
  s.on('error', () => { stream = null; });
  return s;
}

function rotateIfNeeded(addLen: number): void {
  if (bytes + addLen <= MAX_BYTES || !stream) return;
  try {
    stream.end();
    renameSync(LOG_FILE, LOG_FILE_1); // overwrites the previous backup
  } catch { /* best-effort */ }
  stream = openStream();
  bytes = 0;
}

function write(level: string, args: unknown[]): void {
  if (!stream) return;
  try {
    const line = `${new Date().toISOString()} ${level} ${format(...(args as [unknown, ...unknown[]]))}\n`;
    const buf = Buffer.from(line, 'utf-8');
    rotateIfNeeded(buf.length);
    stream?.write(buf);
    bytes += buf.length;
  } catch { /* never let logging crash the agent */ }
}

/** Patch console to mirror to the rotating file. Idempotent; safe to call once at startup. */
export function initFileLogger(): void {
  if (patched) return;
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    try { bytes = statSync(LOG_FILE).size; } catch { bytes = 0; }
    stream = openStream();
  } catch {
    return; // can't open the file → leave console untouched, agent still runs
  }

  const orig = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };
  console.log = (...a: unknown[]) => { orig.log(...a); write('INFO', a); };
  console.info = (...a: unknown[]) => { orig.info(...a); write('INFO', a); };
  console.warn = (...a: unknown[]) => { orig.warn(...a); write('WARN', a); };
  console.error = (...a: unknown[]) => { orig.error(...a); write('ERROR', a); };
  patched = true;
}

/** Log files oldest→newest, only those that exist (for the fetcher to read in order). */
export function getLogFilePaths(): string[] {
  return [LOG_FILE_1, LOG_FILE].filter((p) => existsSync(p));
}
