import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import type {
  ClientDef,
  ClientState,
  McpServer,
  ServerMap,
  TransportType,
} from "./types.js";

/** Keys we model explicitly; everything else goes into `extra`. */
const KNOWN_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "headers",
]);

/** Platform-appropriate application-data directory. */
export function appDataDir(home: string = homedir()): string {
  if (process.platform === "win32") {
    return process.env.APPDATA ?? join(home, "AppData", "Roaming");
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support");
  }
  return process.env.XDG_CONFIG_HOME ?? join(home, ".config");
}

/**
 * Registry of supported clients. Paths are resolved for the current platform.
 * `home`/`data` are injectable for tests.
 */
export function getClients(
  home: string = homedir(),
  data: string = appDataDir(home),
): ClientDef[] {
  return [
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      configPath: join(data, "Claude", "claude_desktop_config.json"),
      serversKey: "mcpServers",
      style: "plain",
      supportsRemote: false,
      docsUrl: "https://modelcontextprotocol.io/quickstart/user",
    },
    {
      id: "claude-code",
      name: "Claude Code",
      configPath: join(home, ".claude.json"),
      serversKey: "mcpServers",
      style: "typed",
      supportsRemote: true,
      docsUrl: "https://code.claude.com/docs/en/mcp",
    },
    {
      id: "codex-cli",
      name: "Codex CLI",
      configPath: join(home, ".codex", "config.toml"),
      serversKey: "mcp_servers",
      format: "toml",
      style: "plain",
      supportsRemote: true,
      docsUrl: "https://developers.openai.com/learn/docs-mcp",
    },
    {
      id: "cursor",
      name: "Cursor",
      configPath: join(home, ".cursor", "mcp.json"),
      serversKey: "mcpServers",
      style: "plain",
      supportsRemote: true,
      docsUrl: "https://docs.cursor.com/context/mcp",
    },
    {
      id: "vscode",
      name: "VS Code",
      configPath: join(data, "Code", "User", "mcp.json"),
      serversKey: "servers",
      style: "typed",
      supportsRemote: true,
      docsUrl:
        "https://code.visualstudio.com/docs/copilot/chat/mcp-servers",
    },
    {
      id: "windsurf",
      name: "Windsurf",
      configPath: join(home, ".codeium", "windsurf", "mcp_config.json"),
      serversKey: "mcpServers",
      style: "plain",
      supportsRemote: false,
      docsUrl: "https://docs.windsurf.com/windsurf/cascade/mcp",
    },
    {
      id: "gemini-cli",
      name: "Gemini CLI",
      configPath: join(home, ".gemini", "settings.json"),
      serversKey: "mcpServers",
      style: "plain",
      supportsRemote: true,
      docsUrl:
        "https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md",
    },
    {
      id: "copilot-cli",
      name: "GitHub Copilot CLI",
      configPath: join(home, ".copilot", "mcp-config.json"),
      serversKey: "mcpServers",
      style: "plain",
      supportsRemote: true,
      docsUrl: "https://docs.github.com/copilot",
    },
  ];
}

/** Convert a raw config entry (any client) into the canonical form. */
export function normalizeEntry(raw: unknown): McpServer | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  const url = typeof r.url === "string" ? r.url : undefined;
  const command = typeof r.command === "string" ? r.command : undefined;
  if (!url && !command) return null;

  let type: TransportType;
  if (r.type === "stdio" || r.type === "http" || r.type === "sse") {
    type = r.type;
  } else {
    type = url ? "http" : "stdio";
  }

  const server: McpServer = { type };
  if (type === "stdio") {
    server.command = command;
    if (Array.isArray(r.args) && r.args.every((a) => typeof a === "string")) {
      server.args = r.args as string[];
    }
    if (isStringRecord(r.env)) server.env = r.env;
  } else {
    server.url = url;
    if (isStringRecord(r.headers)) server.headers = r.headers;
  }

  // Preserve unknown / client-specific keys so round-trips never strip config.
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (KNOWN_KEYS.has(k)) continue;
    extra[k] = v;
  }
  if (Object.keys(extra).length > 0) server.extra = extra;

  return server;
}

/** Convert a canonical server back into a client-specific raw entry. */
export function denormalizeEntry(
  server: McpServer,
  style: "plain" | "typed",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Typed clients always carry an explicit type. Plain clients usually omit it
  // for stdio/http (inferred from command/url), but must keep `sse` explicit —
  // otherwise a round-trip re-infers url-only entries as http and loses sse.
  if (style === "typed" || server.type === "sse") {
    out.type = server.type;
  }
  if (server.type === "stdio") {
    out.command = server.command;
    if (server.args && server.args.length > 0) out.args = server.args;
    if (server.env && Object.keys(server.env).length > 0) out.env = server.env;
  } else {
    out.url = server.url;
    if (server.headers && Object.keys(server.headers).length > 0) {
      out.headers = server.headers;
    }
  }
  if (server.extra) {
    for (const [k, v] of Object.entries(server.extra)) {
      // Never let extra overwrite modeled keys.
      if (KNOWN_KEYS.has(k)) continue;
      out[k] = v;
    }
  }
  return out;
}

export interface ParseResult {
  servers: ServerMap;
  warnings: string[];
}

/** Parse the server map out of a client config document. */
export function parseServers(rawDoc: string, def: ClientDef): ParseResult {
  if (def.format === "toml") {
    return parseTomlServers(rawDoc, def.serversKey);
  }

  const warnings: string[] = [];
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(rawDoc) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const section = doc[def.serversKey];
  const servers: ServerMap = {};
  if (section === undefined || section === null) {
    warnings.push(`no "${def.serversKey}" section found`);
    return { servers, warnings };
  }
  if (typeof section !== "object" || Array.isArray(section)) {
    warnings.push(`"${def.serversKey}" is not an object — ignored`);
    return { servers, warnings };
  }

  for (const [name, entry] of Object.entries(section)) {
    if (!name.trim()) {
      warnings.push("skipped server with empty name");
      continue;
    }
    const normalized = normalizeEntry(entry);
    if (normalized) {
      servers[name] = normalized;
    } else {
      warnings.push(`skipped invalid server entry "${name}" (need command or url)`);
    }
  }
  return { servers, warnings };
}

/**
 * Render an updated config document: replaces only the servers key,
 * preserving every other key in the file (critical for ~/.claude.json
 * and ~/.gemini/settings.json which hold unrelated state).
 */
export function renderDoc(
  rawDoc: string | null,
  def: ClientDef,
  servers: ServerMap,
): string {
  if (def.format === "toml") {
    return renderTomlDoc(rawDoc, def.serversKey, servers);
  }

  const doc: Record<string, unknown> = rawDoc
    ? (JSON.parse(rawDoc) as Record<string, unknown>)
    : {};
  const section: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    section[name] = denormalizeEntry(server, def.style);
  }
  doc[def.serversKey] = section;
  return JSON.stringify(doc, null, 2) + "\n";
}

/** Read a client's on-disk state. Never throws. */
export function loadClientState(def: ClientDef): ClientState {
  if (!existsSync(def.configPath)) {
    return { def, exists: false, servers: {} };
  }
  try {
    const raw = readFileSync(def.configPath, "utf8");
    const { servers, warnings } = parseServers(raw, def);
    return {
      def,
      exists: true,
      servers,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  } catch (err) {
    return {
      def,
      exists: true,
      servers: {},
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return (
    v !== null &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    Object.values(v).every((x) => typeof x === "string")
  );
}

function parseTomlServers(rawDoc: string, serversKey: string): ParseResult {
  const warnings: string[] = [];
  const servers: ServerMap = {};
  let currentName: string | null = null;
  let current: Record<string, unknown> | null = null;

  const flush = () => {
    if (!currentName || !current) return;
    const normalized = normalizeEntry(current);
    if (normalized) servers[currentName] = normalized;
    else {
      warnings.push(
        `skipped invalid server entry "${currentName}" (need command or url)`,
      );
    }
  };

  for (const line of rawDoc.split(/\r?\n/)) {
    const table = parseTomlTableHeader(line);
    if (table) {
      flush();
      currentName =
        table.length === 2 && table[0] === serversKey ? table[1]! : null;
      current = currentName ? {} : null;
      continue;
    }

    if (!current) continue;
    const assignment = parseTomlAssignment(line);
    if (!assignment) continue;
    current[assignment.key] = assignment.value;
  }
  flush();

  if (Object.keys(servers).length === 0) {
    warnings.push(`no "${serversKey}" section found`);
  }
  return { servers, warnings };
}

function renderTomlDoc(
  rawDoc: string | null,
  serversKey: string,
  servers: ServerMap,
): string {
  const preserved = stripTomlServerTables(rawDoc ?? "", serversKey).trimEnd();
  const renderedServers = Object.entries(servers)
    .map(([name, server]) => renderTomlServer(serversKey, name, server))
    .join("\n\n");

  if (!preserved) return renderedServers ? `${renderedServers}\n` : "";
  if (!renderedServers) return `${preserved}\n`;
  return `${preserved}\n\n${renderedServers}\n`;
}

function stripTomlServerTables(rawDoc: string, serversKey: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of rawDoc.split(/\r?\n/)) {
    const table = parseTomlTableHeader(line);
    if (table) {
      skipping = table[0] === serversKey;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n");
}

function renderTomlServer(
  serversKey: string,
  name: string,
  server: McpServer,
): string {
  const lines = [`[${quoteTomlKey(serversKey)}.${quoteTomlKey(name)}]`];
  if (server.type === "sse") lines.push(`type = "sse"`);
  if (server.type === "stdio") {
    if (server.command) lines.push(`command = ${tomlString(server.command)}`);
    if (server.args && server.args.length > 0) {
      lines.push(`args = ${tomlArray(server.args)}`);
    }
    if (server.env && Object.keys(server.env).length > 0) {
      lines.push(`env = ${tomlInlineStringRecord(server.env)}`);
    }
  } else if (server.url) {
    lines.push(`url = ${tomlString(server.url)}`);
    if (server.headers && Object.keys(server.headers).length > 0) {
      lines.push(`headers = ${tomlInlineStringRecord(server.headers)}`);
    }
  }
  if (server.extra) {
    for (const [key, value] of Object.entries(server.extra)) {
      if (KNOWN_KEYS.has(key)) continue;
      const rendered = renderTomlValue(value);
      if (rendered !== null) lines.push(`${quoteTomlKey(key)} = ${rendered}`);
    }
  }
  return lines.join("\n");
}

function parseTomlTableHeader(line: string): string[] | null {
  const trimmed = stripTomlComment(line).trim();
  const match = trimmed.match(/^\[([^\]]+)\]$/);
  return match ? splitTomlPath(match[1]!) : null;
}

function parseTomlAssignment(
  line: string,
): { key: string; value: unknown } | null {
  const trimmed = stripTomlComment(line).trim();
  if (!trimmed) return null;
  const index = trimmed.indexOf("=");
  if (index < 0) return null;
  const key = parseTomlKey(trimmed.slice(0, index).trim());
  if (!key) return null;
  const value = parseTomlValue(trimmed.slice(index + 1).trim());
  return value === undefined ? null : { key, value };
}

function stripTomlComment(line: string): string {
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\" && quoted) {
      escaped = true;
      continue;
    }
    if (char === "\"") quoted = !quoted;
    else if (char === "#" && !quoted) return line.slice(0, i);
  }
  return line;
}

function splitTomlPath(path: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  for (const char of path) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quoted) {
      current += char;
      escaped = true;
      continue;
    }
    if (char === "\"") {
      current += char;
      quoted = !quoted;
      continue;
    }
    if (char === "." && !quoted) {
      const part = parseTomlKey(current.trim());
      if (!part) return [];
      parts.push(part);
      current = "";
      continue;
    }
    current += char;
  }
  const part = parseTomlKey(current.trim());
  return part ? [...parts, part] : [];
}

function parseTomlKey(key: string): string | null {
  if (/^[A-Za-z0-9_-]+$/.test(key)) return key;
  const parsed = parseTomlString(key);
  return typeof parsed === "string" ? parsed : null;
}

function parseTomlValue(raw: string): unknown {
  if (!raw) return undefined;
  const string = parseTomlString(raw);
  if (string !== null) return string;
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  if (raw.startsWith("[") && raw.endsWith("]")) {
    const items = splitTomlList(raw.slice(1, -1)).map((item) =>
      parseTomlString(item.trim()),
    );
    return items.every((item): item is string => item !== null) ? items : undefined;
  }
  if (raw.startsWith("{") && raw.endsWith("}")) {
    const entries = splitTomlList(raw.slice(1, -1));
    const record: Record<string, string> = {};
    for (const entry of entries) {
      const index = entry.indexOf("=");
      if (index < 0) return undefined;
      const key = parseTomlKey(entry.slice(0, index).trim());
      const value = parseTomlString(entry.slice(index + 1).trim());
      if (!key || value === null) return undefined;
      record[key] = value;
    }
    return record;
  }
  return undefined;
}

function parseTomlString(raw: string): string | null {
  if (!raw.startsWith("\"") || !raw.endsWith("\"")) return null;
  try {
    return JSON.parse(raw) as string;
  } catch {
    return null;
  }
}

function splitTomlList(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quoted = false;
  let escaped = false;
  for (const char of raw) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\" && quoted) {
      current += char;
      escaped = true;
      continue;
    }
    if (char === "\"") {
      current += char;
      quoted = !quoted;
      continue;
    }
    if (char === "," && !quoted) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function quoteTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: string[]): string {
  return `[${values.map(tomlString).join(", ")}]`;
}

function tomlInlineStringRecord(record: Record<string, string>): string {
  return `{ ${Object.entries(record)
    .map(([key, value]) => `${quoteTomlKey(key)} = ${tomlString(value)}`)
    .join(", ")} }`;
}

function renderTomlValue(value: unknown): string | null {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return tomlArray(value);
  }
  if (isStringRecord(value)) return tomlInlineStringRecord(value);
  return null;
}
