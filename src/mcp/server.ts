import { createIntentService } from "../intents.js";
import { toolDefinition } from "@bunizao/cli-kit/operations";
import { activitySchema, intentContracts, type ToolName } from "../intent-contract.js";
import { moodleCatalog } from "../operations.js";
import { ReferenceError } from "../resolve.js";
import { activityRow, stripEmpty } from "../results.js";
import { z, ZodError } from "zod";

import { VERSION } from "../version.js";
import { MoodleGatewayError, type MoodleFile, type MoodleGateway } from "./gateway.js";
import { SERVER_ICONS } from "./icons.js";
import {
  jsonRpcFailure,
  jsonRpcSuccess,
  assertRequestMetadata,
  MODERN_PROTOCOL_VERSION,
  parseJsonRpcRequest,
  RequestMetadataMismatchError,
  resolveProtocolVersion,
  SUPPORTED_PROTOCOL_VERSIONS,
  UnsupportedProtocolVersionError,
  usesLegacyInitialize,
  type JsonRpcId,
  type JsonRpcResponse,
  type McpRequestContext,
} from "./protocol.js";

const RESULT_META = { cacheScope: "private" } as const;
// Every tool reaches a Moodle site, so openWorldHint is true; submit is the one that writes.
const WRITE_TOOLS: ReadonlySet<string> = new Set(moodleCatalog.operations.filter(op => op.mutates).map(op => op.name));

const aliases: Partial<Record<string, ToolName>> = { get_overview: "home", list_courses: "units", get_course: "unit", get_activity: "item", get_grades: "grades", get_thread: "thread", get_file: "file" };
// Rendered from the Operation catalog that moodle-cli/core publishes, so unicorn lists the same tools.
export const TOOL_CATALOG = moodleCatalog.operations.map(op => {
  const { name, description, inputSchema, annotations } = toolDefinition(op, { openWorld: true });
  return { name, description, inputSchema: compactInputSchema(inputSchema), annotations };
});

// Omit per-tool inline base64 icons from tools/list; the server brand icon lives on serverInfo.
const LISTED_TOOLS = TOOL_CATALOG;
const READ_ONLY_LISTED_TOOLS = LISTED_TOOLS.filter(tool => !WRITE_TOOLS.has(tool.name));

// The remote Worker has no filesystem, so it never lists the upload tool.
function toolsFor(gateway: MoodleGateway) {
  return gateway.submitAssignment ? LISTED_TOOLS : READ_ONLY_LISTED_TOOLS;
}

// Results are parsed against the contract before they are sent, so publishing the
// output schema only adds bytes to every tools/list a client ever reads. Build
// JSON schemas lazily on property access so module startup stays free of Zod work.
const outputSchemaCache: Record<string, unknown> = {};
function outputSchemaFor(name: string): unknown {
  if (!Object.hasOwn(intentContracts, name)) return undefined;
  if (!(name in outputSchemaCache)) {
    outputSchemaCache[name] = compactSchema(z.toJSONSchema(intentContracts[name as ToolName].output));
  }
  return outputSchemaCache[name];
}
export const TOOL_OUTPUT_SCHEMAS: Record<string, unknown> = new Proxy({} as Record<string, unknown>, {
  get(_target, prop) {
    return typeof prop === "string" ? outputSchemaFor(prop) : undefined;
  },
  has(_target, prop) {
    return typeof prop === "string" && Object.hasOwn(intentContracts, prop);
  },
  ownKeys() {
    return Object.keys(intentContracts);
  },
  getOwnPropertyDescriptor(_target, prop) {
    if (typeof prop !== "string" || !Object.hasOwn(intentContracts, prop)) return undefined;
    return { configurable: true, enumerable: true, value: outputSchemaFor(prop), writable: false };
  },
});

let legacySchemas: {
  getUser: z.ZodType;
  listActivities: z.ZodType;
  listForums: z.ZodType;
} | undefined;
function getLegacySchemas() {
  return (legacySchemas ??= {
    getUser: z.object({}).strict(),
    listActivities: z.object({ courseId: z.number().int().positive(), sectionId: z.number().int().optional(), includeLabels: z.boolean().default(false), limit: z.number().int().min(1).max(200).default(200) }).strict(),
    listForums: z.object({ courseId: z.number().int().positive().optional(), limit: z.number().int().min(1).max(200).default(50) }).strict(),
  });
}

function compactSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactSchema);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([key, item]) => key !== "$schema" && !(key === "minimum" && item === Number.MIN_SAFE_INTEGER) && !(key === "maximum" && item === Number.MAX_SAFE_INTEGER)).map(([key, item]) => [key, compactSchema(item)]));
  return value;
}

// Zod `.strict()` and `.positive()` still enforce bounds at runtime; stripping redundant
// JSON Schema keywords from tools/list input schemas keeps every session handshake compact.
function compactInputSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compactInputSchema);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key, item]) =>
          key !== "$schema"
          && !(key === "additionalProperties" && item === false)
          && !(key === "exclusiveMinimum" && item === 0)
          && !(key === "maxLength" && item === 2048)
          && !(key === "minimum" && item === Number.MIN_SAFE_INTEGER)
          && !(key === "maximum" && item === Number.MAX_SAFE_INTEGER))
        .map(([key, item]) => [key, compactInputSchema(item)]),
    );
  }
  return value;
}

export interface MoodleMcpServerOptions {
  name?: string;
  version?: string;
  /** Extra lines appended to the initialize instructions, such as an update notice. */
  instructions?: string[];
  /** Where a remote owner signs in to Moodle; auth errors point here instead of the CLI. */
  signInUrl?: string;
  /** Authenticated Worker download base URL (e.g. https://host/file) surfaced on oversized binary metadata. */
  fileDownloadBase?: string;
  signFileDownloadUrl?: (ref: string) => Promise<{ url: string; expiresAt: string }>;
  /** Opt in to omitting duplicate structuredContent from tools/call responses when the caller reads text blocks only. */
  omitStructuredContent?: boolean;
}

export interface MoodleMcpServer {
  handle(input: unknown, context?: McpRequestContext): Promise<JsonRpcResponse | null>;
}

export function createMoodleMcpServer(
  gateway: MoodleGateway,
  options: MoodleMcpServerOptions = {},
): MoodleMcpServer {
  const serverInfo = {
    name: options.name ?? "moodle",
    title: "Moodle",
    version: options.version ?? VERSION,
    websiteUrl: "https://github.com/bunizao/moodle-cli",
    icons: SERVER_ICONS,
  };

  return {
    async handle(input, context = {}) {
      let id: JsonRpcId = null;
      try {
        const request = parseJsonRpcRequest(input);
        id = request.id ?? null;
        const protocolVersion = resolveProtocolVersion(request, context);
        assertRequestMetadata(request, protocolVersion, context);
        if (request.id === undefined) {
          return null;
        }
        if (request.method === "server/discover" && protocolVersion === MODERN_PROTOCOL_VERSION) {
          return jsonRpcSuccess(id, {
            supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo,
            resultType: "complete",
            _meta: RESULT_META,
          });
        }
        if (request.method === "initialize" && usesLegacyInitialize(protocolVersion)) {
          return jsonRpcSuccess(id, {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo,
            instructions: [
              gateway.submitAssignment
                ? "Access to the authenticated user's Moodle data. Only submit writes; it defaults to a dry run."
                : "Read-only access to the authenticated user's Moodle data.",
              ...(options.instructions ?? []),
            ].join(" "),
          });
        }
        if (request.method === "ping") {
          return jsonRpcSuccess(id, {});
        }
        if (request.method === "tools/list") {
          return jsonRpcSuccess(id, {
            tools: toolsFor(gateway),
            resultType: "complete",
            _meta: RESULT_META,
          });
        }
        if (request.method === "tools/call") {
          return jsonRpcSuccess(id, await callTool(gateway, request.params, {
            signInUrl: options.signInUrl,
            fileDownloadBase: options.fileDownloadBase,
            signFileDownloadUrl: options.signFileDownloadUrl,
            omitStructuredContent: Boolean(options.omitStructuredContent),
          }));
        }
        return jsonRpcFailure(id, { code: -32601, message: `Method not found: ${request.method}` });
      } catch (error) {
        if (error instanceof McpCallError) {
          return jsonRpcFailure(id, {
            code: -32602,
            message: error.message,
            data: { type: error.type, ...(error.details === undefined ? {} : { issues: error.details }) },
          });
        }
        if (error instanceof UnsupportedProtocolVersionError) {
          return jsonRpcFailure(id, {
            code: -32_022,
            message: "Unsupported protocol version",
            data: {
              supported: [...error.supportedVersions],
              requested: error.protocolVersion,
            },
          });
        }
        if (error instanceof RequestMetadataMismatchError) {
          return jsonRpcFailure(id, {
            code: -32602,
            message: error.message,
            data: {
              type: "REQUEST_METADATA_MISMATCH",
              field: error.field,
              ...(error.expected === undefined ? {} : { expected: error.expected }),
              ...(error.actual === undefined ? {} : { actual: error.actual }),
            },
          });
        }
        if (error instanceof ZodError) {
          return jsonRpcFailure(id, {
            code: -32600,
            message: "Invalid JSON-RPC request.",
            data: { type: "INVALID_REQUEST", issues: error.issues },
          });
        }
        const message = "The MCP request could not be completed.";
        return jsonRpcFailure(id, { code: -32603, message });
      }
    },
  };
}

async function callTool(
  gateway: MoodleGateway,
  params: Record<string, unknown> | undefined,
  options: {
    signInUrl?: string;
    fileDownloadBase?: string;
    signFileDownloadUrl?: (ref: string) => Promise<{ url: string; expiresAt: string }>;
    omitStructuredContent?: boolean;
  } = {},
): Promise<Record<string, unknown>> {
  const { signInUrl, fileDownloadBase, signFileDownloadUrl, omitStructuredContent = false } = options;
  const requested = typeof params?.name === "string" ? params.name : "";
  const name = Object.hasOwn(aliases, requested) ? aliases[requested]! : requested;
  if (!Object.hasOwn(intentContracts, name) && !["get_user", "list_activities", "list_forums"].includes(name)) throw new McpCallError("TOOL_NOT_FOUND", `Unknown Moodle tool: ${requested || "<missing>"}`);
  if (WRITE_TOOLS.has(name) && !gateway.submitAssignment) throw new McpCallError("TOOL_NOT_FOUND", `${requested} is only available on a local MCP server with access to the files.`);
  const raw = params?.arguments ?? {};
  if (!isRecord(raw)) throw new McpCallError("INVALID_TOOL_ARGUMENTS", "Tool arguments must be an object.");
  const args = { ...raw };
  if (Object.hasOwn(aliases, requested)) {
    const renames: Record<string, string> = { courseId: "unit", activityId: "ref", discussionId: "discussion_id", source: "ref", todoDays: "days", gradedOnly: "graded_only" };
    for (const [old, key] of Object.entries(renames)) if (old in args) { args[key] = args[old]; delete args[old]; }
    delete args.alertsLimit; delete args.todoLimit;
  }
  const contract = intentContracts[name as ToolName];
  let parsedArgs: Record<string, unknown> | undefined;
  if (contract) {
    const checked = contract.input.safeParse(args);
    if (!checked.success) throw new McpCallError("INVALID_TOOL_ARGUMENTS", `Invalid arguments for ${requested}.`, checked.error.issues);
    parsedArgs = checked.data as Record<string, unknown>;
  }
  try {
    const service = createIntentService(gateway);
    let resultData: Record<string, unknown>;
    let payload: unknown;
    let fileText: string | undefined;
    let fileBlob: string | undefined;
    let fileOmittedBlob = false;
    if (name === "file") {
      const input = parsedArgs! as { ref: string | number; offset?: number; max_bytes?: number };
      const resolvedSource = await service.fileSource(input.ref);
      const wantsSlice = input.offset !== undefined || input.max_bytes !== undefined;
      const buildOmittedMeta = async (base: { name: string; mimeType: string; bytes?: number; uri: string }): Promise<Record<string, unknown>> => {
        const meta: Record<string, unknown> = {
          name: base.name,
          mime_type: base.mimeType,
          ...(base.bytes !== undefined ? { bytes: base.bytes } : {}),
          uri: base.uri,
          omitted_blob: true,
        };
        if (signFileDownloadUrl) {
          const signed = await signFileDownloadUrl(String(resolvedSource));
          meta.download_url = signed.url;
          meta.download_url_expires_at = signed.expiresAt;
          meta.hint = "File exceeds inline MCP limit; fetch download_url directly (short-lived signed link, no auth header needed), read <=1 MiB chunks via offset/max_bytes, or run `moodle dl` locally.";
        } else if (fileDownloadBase) {
          meta.download_url = `${fileDownloadBase}?ref=${encodeURIComponent(String(resolvedSource))}`;
          meta.hint = "File exceeds inline MCP limit; fetch download_url with your MCP Bearer token, read <=1 MiB chunks via offset/max_bytes, or run `moodle dl` locally.";
        } else {
          meta.hint = "File exceeds inline MCP limit; read <=1 MiB chunks via offset/max_bytes, or download locally with `moodle dl`.";
        }
        return meta;
      };

      if (wantsSlice && gateway.getFileRange) {
        const start = input.offset ?? 0;
        const length = Math.min(input.max_bytes ?? MAX_INLINE_BINARY_BYTES, MAX_MCP_CHUNK_BYTES);
        const slice = await gateway.getFileRange({ source: resolvedSource, offset: start, maxBytes: length });
        payload = {
          name: slice.name,
          mimeType: slice.mimeType,
          ...(slice.charset ? { charset: slice.charset } : {}),
          bytes: slice.bytes ?? slice.returnedBytes,
          uri: slice.uri,
          blob: slice.blob,
        } satisfies MoodleFile;
        fileBlob = slice.blob;
        const meta: Record<string, unknown> = {
          name: slice.name,
          mime_type: slice.mimeType,
          ...(slice.bytes !== undefined ? { bytes: slice.bytes } : {}),
          uri: slice.uri,
          offset: slice.offset,
          returned_bytes: slice.returnedBytes,
          ...(slice.hasMore ? { has_more: true } : {}),
        };
        resultData = intentContracts.file.output.parse({ file: meta });
      } else if (!wantsSlice && gateway.openFileStream) {
        const stream = await gateway.openFileStream({ source: resolvedSource });
        const isImage = stream.mimeType.startsWith("image/");
        const isText = !isImage && isTextLikeFile(stream.mimeType, stream.name, stream.charset);
        const inlineByteLimit = isImage
          ? MAX_INLINE_IMAGE_BYTES
          : isText
            ? MAX_INLINE_TEXT_BYTES
            : MAX_INLINE_BINARY_BYTES;
        if (stream.bytes !== undefined && stream.bytes > inlineByteLimit) {
          await stream.cancel();
          fileOmittedBlob = true;
          const meta = await buildOmittedMeta(stream);
          resultData = intentContracts.file.output.parse({ file: meta });
        } else {
          const read = await readStreamUpTo(stream.body, inlineByteLimit);
          if (read.exceeded) {
            fileOmittedBlob = true;
            const meta = await buildOmittedMeta(stream);
            resultData = intentContracts.file.output.parse({ file: meta });
          } else {
            const bytes = read.content;
            const blob = encodeBase64Bytes(bytes);
            const file: MoodleFile = {
              name: stream.name,
              mimeType: stream.mimeType,
              ...(stream.charset ? { charset: stream.charset } : {}),
              bytes: bytes.byteLength,
              uri: stream.uri,
              blob,
            };
            payload = file;
            let meta: Record<string, unknown> = { name: file.name, mime_type: file.mimeType, bytes: file.bytes, uri: file.uri };
            if (!isImage) {
              const decoded = isText ? decodeUtf8StrictBytes(bytes) : undefined;
              if (decoded !== undefined) {
                if (decoded.length > MAX_INLINE_TEXT_CHARS) {
                  fileText = decoded.slice(0, MAX_INLINE_TEXT_CHARS);
                  meta.truncated = true;
                  meta.returned_chars = MAX_INLINE_TEXT_CHARS;
                  meta.total_chars = decoded.length;
                } else {
                  fileText = decoded;
                }
              } else if (file.bytes > MAX_INLINE_BINARY_BYTES) {
                fileOmittedBlob = true;
                meta = await buildOmittedMeta(file);
              }
            }
            resultData = intentContracts.file.output.parse({ file: meta });
          }
        }
      } else {
        payload = await gateway.getFile({ source: resolvedSource });
        const file = payload as MoodleFile;
        let meta: Record<string, unknown> = { name: file.name, mime_type: file.mimeType, bytes: file.bytes, uri: file.uri };
        if (wantsSlice) {
          const start = input.offset ?? 0;
          const length = Math.min(input.max_bytes ?? MAX_INLINE_BINARY_BYTES, MAX_MCP_CHUNK_BYTES);
          const sliced = sliceBase64Bytes(file.blob, file.bytes, start, length);
          fileBlob = sliced.blob;
          meta.offset = start;
          meta.returned_bytes = sliced.returnedBytes;
          if (start + sliced.returnedBytes < file.bytes) meta.has_more = true;
        } else if (file.mimeType.startsWith("image/")) {
          if (file.bytes > MAX_INLINE_IMAGE_BYTES) {
            fileOmittedBlob = true;
            meta = await buildOmittedMeta(file);
          }
        } else {
          const decoded = file.bytes <= MAX_INLINE_TEXT_BYTES ? tryDecodeInlineText(file) : undefined;
          if (decoded !== undefined) {
            if (decoded.length > MAX_INLINE_TEXT_CHARS) {
              fileText = decoded.slice(0, MAX_INLINE_TEXT_CHARS);
              meta.truncated = true;
              meta.returned_chars = MAX_INLINE_TEXT_CHARS;
              meta.total_chars = decoded.length;
            } else {
              fileText = decoded;
            }
          } else if (file.bytes > MAX_INLINE_BINARY_BYTES) {
            fileOmittedBlob = true;
            meta = await buildOmittedMeta(file);
          }
        }
        resultData = intentContracts.file.output.parse({ file: meta });
      }
    } else if (name === "get_user") {
      getLegacySchemas().getUser.parse(args);
      const u = await gateway.getUser();
      resultData = stripEmpty({ user: { id: u.userid, name: u.fullname, siteurl: u.siteurl, timezone: u.timezone } }) as Record<string, unknown>;
    } else if (name === "list_activities") {
      const input = getLegacySchemas().listActivities.parse(args) as { courseId: number; sectionId?: number; includeLabels: boolean; limit: number };
      const { sections } = await gateway.getCourse({ courseId: input.courseId });
      const rows = sections.filter(s => input.sectionId === undefined || s.id === input.sectionId).flatMap(s => s.activities.filter(a => input.includeLabels || a.modname !== "label").map(a => activityRow(a, s)));
      resultData = stripEmpty({ activities: rows.slice(0, input.limit).map(r => activitySchema.parse(stripEmpty(r))), total: rows.length }) as Record<string, unknown>;
    } else if (name === "list_forums") {
      const input = getLegacySchemas().listForums.parse(args) as { courseId?: number; limit: number };
      const rows = await gateway.listForums({ courseId: input.courseId });
      resultData = stripEmpty({ forums: rows.slice(0, input.limit).map(f => ({ id: f.id, name: f.name, unit_id: f.course_id })), total: rows.length }) as Record<string, unknown>;
    } else {
      const toolArgs = name === "item" && parsedArgs!.max_chars === undefined
        ? { ...parsedArgs!, max_chars: DEFAULT_MCP_ITEM_MAX_CHARS }
        : parsedArgs!;
      resultData = await service.run(name as ToolName, toolArgs, { parsed: true });
    }
    return {
      content: toolContent(name === "file" ? "get_file" : name, payload, resultData, fileText, fileOmittedBlob, fileBlob),
      ...(omitStructuredContent ? {} : { structuredContent: resultData }),
      resultType: "complete",
      _meta: RESULT_META,
    };
  } catch (error) {
    if (error instanceof ZodError && !contract) throw new McpCallError("INVALID_TOOL_ARGUMENTS", `Invalid arguments for ${requested}.`, error.issues);
    if (error instanceof ZodError) {
      // Inputs were already validated, so this is the site's data failing the result contract; say so instead of blaming Moodle.
      const mapped = { type: "MOODLE_RESULT_INVALID", message: `Moodle returned ${name} data in an unexpected shape.`, hint: "Retry once; if it persists, run the same command locally with --verbose and report the tool name.", issues: error.issues.slice(0, 5).map(issue => ({ path: issue.path.join("."), message: issue.message })) };
      return {
        content: [{ type: "text", text: JSON.stringify({ error: mapped }) }],
        ...(omitStructuredContent ? {} : { structuredContent: { error: mapped } }),
        isError: true,
        resultType: "complete",
        _meta: RESULT_META,
      };
    }
    const mapped = error instanceof ReferenceError ? { type: error.code, code: error.code, message: error.message, hint: error.hint, candidates: error.candidates } : mapMoodleError(error, WRITE_TOOLS.has(name), signInUrl);
    return {
      content: [{ type: "text", text: JSON.stringify({ error: mapped }) }],
      ...(omitStructuredContent ? {} : { structuredContent: { error: mapped } }),
      isError: true,
      resultType: "complete",
      _meta: RESULT_META,
    };
  }
}

const DEFAULT_MCP_ITEM_MAX_CHARS = 24_000;
const MAX_INLINE_BINARY_BYTES = 256 * 1024;
const MAX_INLINE_TEXT_BYTES = 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_MCP_CHUNK_BYTES = 1024 * 1024;
const MAX_INLINE_TEXT_CHARS = 64_000;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/ecmascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/csv",
  "application/sql",
  "application/x-sh",
  "application/x-python",
  "application/xhtml+xml",
]);
const TEXT_EXTENSIONS = /\.(?:txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|m?[jt]sx?|py|sql|sh|bash|zsh|r|c|h|cpp|hpp|java|tex|log|ics|toml|ini|cfg|conf|env|ipynb)$/iu;

const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function isTextLikeFile(mimeType: string, name: string, explicitCharset?: string): boolean {
  const mime = mimeType.split(";", 1)[0]!.trim().toLowerCase();
  const textLike = mime.startsWith("text/")
    || TEXT_MIME_TYPES.has(mime)
    || mime.endsWith("+json")
    || mime.endsWith("+xml")
    || (mime === "application/octet-stream" && TEXT_EXTENSIONS.test(name));
  if (!textLike) return false;
  const charset = explicitCharset?.toLowerCase()
    ?? /;\s*charset\s*=\s*"?([^";\s]+)"?/iu.exec(mimeType)?.[1]?.toLowerCase();
  return !(charset && charset !== "utf-8" && charset !== "utf8" && charset !== "us-ascii" && charset !== "ascii");
}

function decodeUtf8StrictBytes(bytes: Uint8Array): string | undefined {
  try {
    const decoded = STRICT_UTF8_DECODER.decode(bytes);
    // Guard against non-UTF-8 text (e.g. Latin-1 CSVs) or binary files served with a text MIME/extension.
    return decoded.includes("\u0000") ? undefined : decoded;
  } catch {
    return undefined;
  }
}

async function readStreamUpTo(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ exceeded: true } | { exceeded: false; content: Uint8Array }> {
  if (!body) return { exceeded: false, content: new Uint8Array() };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reachedEof = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        return { exceeded: true };
      }
      chunks.push(value);
    }
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => undefined);
    }
  }
  const content = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { exceeded: false, content };
}

function tryDecodeInlineText(file: MoodleFile): string | undefined {
  if (!isTextLikeFile(file.mimeType, file.name, file.charset)) return undefined;
  return decodeUtf8StrictBytes(decodeBase64Bytes(file.blob));
}

type NodeBufferDecodeCtor = {
  from(input: string, encoding: "base64"): Uint8Array;
  from(buffer: ArrayBufferLike, byteOffset: number, length: number): { toString(encoding: "base64"): string };
};

function decodeBase64Bytes(blob: string): Uint8Array {
  const NodeBuffer = (globalThis as { Buffer?: NodeBufferDecodeCtor }).Buffer;
  if (NodeBuffer) {
    return NodeBuffer.from(blob, "base64");
  }
  const binary = atob(blob);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64Bytes(content: Uint8Array): string {
  const NodeBuffer = (globalThis as { Buffer?: NodeBufferDecodeCtor }).Buffer;
  if (NodeBuffer) {
    return NodeBuffer.from(content.buffer, content.byteOffset, content.byteLength).toString("base64");
  }
  let binary = "";
  for (let offset = 0; offset < content.byteLength; offset += 32_768) {
    binary += String.fromCharCode(...content.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}

function sliceBase64Bytes(blob: string, totalBytes: number, offset: number, maxBytes: number): { blob: string; returnedBytes: number } {
  if (offset === 0 && maxBytes >= totalBytes) {
    return { blob, returnedBytes: totalBytes };
  }
  if (offset >= totalBytes) {
    return { blob: "", returnedBytes: 0 };
  }
  const bytes = decodeBase64Bytes(blob);
  if (offset >= bytes.byteLength) {
    return { blob: "", returnedBytes: 0 };
  }
  const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + maxBytes));
  return { blob: encodeBase64Bytes(slice), returnedBytes: slice.byteLength };
}

function toolContent(
  name: string,
  payload: unknown,
  resultData: unknown,
  fileText?: string,
  fileOmittedBlob = false,
  fileBlob?: string,
): Array<Record<string, unknown>> {
  const text = { type: "text", text: JSON.stringify(resultData) };
  if (name !== "get_file" || !isMoodleFile(payload)) return [text];
  // Hosted clients render images natively as vision content unless the caller requested a raw byte slice.
  if (fileBlob === undefined && !fileOmittedBlob && payload.mimeType.startsWith("image/")) {
    return [text, { type: "image", data: payload.blob, mimeType: payload.mimeType }];
  }
  if (fileText !== undefined) {
    return [
      text,
      {
        type: "resource",
        resource: {
          uri: payload.uri,
          mimeType: payload.mimeType,
          text: fileText,
        },
      },
    ];
  }
  if (fileOmittedBlob) return [text];
  return [
    text,
    {
      type: "resource",
      resource: {
        uri: payload.uri,
        mimeType: payload.mimeType,
        blob: fileBlob ?? payload.blob,
      },
    },
  ];
}

function mapMoodleError(error: unknown, verbatim = false, signInUrl?: string): { type: string; message: string; hint: string; recovery?: Record<string, string>; moodleCode?: string } {
  const record = isRecord(error) ? error : {};
  const code = typeof record.code === "string" ? record.code : "";
  // A refused write must say why (statement text, size limit, closed submissions); read tools keep the fixed phrasing.
  // Gateway errors are this package's own wording, so read tools may show them too.
  const trusted = verbatim || error instanceof MoodleGatewayError;
  const own = trusted && typeof record.message === "string" && record.message.trim() && code !== "auth" ? record.message : undefined;
  const ownHint = trusted && typeof record.hint === "string" && record.hint.trim() ? record.hint : undefined;
  const typeByCode: Record<string, string> = {
    auth: "MOODLE_AUTH_REQUIRED",
    not_found: "MOODLE_NOT_FOUND",
    upstream: "MOODLE_UPSTREAM_ERROR",
    usage: "MOODLE_INVALID_REQUEST",
  };
  const type = code.startsWith("MOODLE_") ? code : typeByCode[code] ?? "MOODLE_UPSTREAM_ERROR";
  const message = type === "MOODLE_AUTH_REQUIRED" ? "Moodle is not signed in, or the session has expired. Sign in again."
    : type === "MOODLE_NOT_FOUND" || type === "MOODLE_COURSE_NOT_FOUND" ? "The requested Moodle item was not found."
    : type === "MOODLE_INVALID_REQUEST" ? "The Moodle request is invalid."
    : "Moodle could not complete the request.";
  const moodleCode = typeof record.moodleErrorCode === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(record.moodleErrorCode) ? record.moodleErrorCode : undefined;
  if (type === "MOODLE_AUTH_REQUIRED") {
    const recovery: { hint: string; recovery: Record<string, string> } = signInUrl
      ? { hint: `Ask the user to open ${signInUrl} and sign in to Moodle there, then retry.`, recovery: { action: "open_url", url: signInUrl, where: "the user's browser", then: "retry this tool" } }
      : { hint: "Run moodle mcp login for a remote server, or moodle auth login locally; then retry.", recovery: { action: "moodle mcp login", where: "machine running moodle-cli", then: "retry this tool" } };
    return { type, message: own ?? message, hint: ownHint ?? recovery.hint, recovery: recovery.recovery, ...(moodleCode ? { moodleCode } : {}) };
  }
  return { type, message: own ?? message, hint: ownHint ?? "Run moodle doctor, or refine the request using units and find.", ...(moodleCode ? { moodleCode } : {}) };
}

class McpCallError extends Error {
  readonly type: string;
  readonly details?: unknown;

  constructor(type: string, message: string, details?: unknown) {
    super(message);
    this.name = "McpCallError";
    this.type = type;
    this.details = details;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMoodleFile(value: unknown): value is MoodleFile {
  return isRecord(value)
    && typeof value.name === "string"
    && typeof value.mimeType === "string"
    && typeof value.bytes === "number"
    && typeof value.uri === "string"
    && typeof value.blob === "string";
}
