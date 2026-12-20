import { parse } from "node-html-parser";

import { contentDispositionFilename } from "../content-disposition.js";
import type { SubmissionReceipt, SubmitLocalFilesRequest } from "../moodle-assign-core.js";
import type {
  Activity,
  ActivityDetail,
  QuizAttemptReview,
  CalendarEvent,
  Conversation,
  ConversationDetail,
  Course,
  CourseGrades,
  ForumActivityRef,
  ForumDiscussion,
  ForumDiscussionRef,
  ForumSearchHit,
  Overview,
  Section,
  UserInfo,
  TodoItem,
} from "../models.js";

export interface OverviewInput {
  todoLimit?: number;
  todoDays?: number;
  alertsLimit?: number;
}

export interface CourseInput {
  courseId: number;
  /** Skip scraping HTML course pages solely to fill missing restriction text when the caller only needs section structure or activity names. */
  includeAvailabilityReasons?: boolean;
}

export interface CourseDetail {
  course: Course;
  sections: Section[];
}

export interface ActivityListInput extends CourseInput {
  limit?: number;
}

export interface ActivityInput {
  activityId: number;
}

export interface GradeInput extends CourseInput {}

export interface ForumListInput {
  courseId?: number;
  limit?: number;
}

export interface ForumSearchInput {
  query: string;
  limit?: number;
  courseId?: number;
  forumId?: number;
  includePostText?: boolean;
  titlesOnly?: boolean;
  unreadOnly?: boolean;
  sortBy?: "relevance" | "recent";
  maxForums?: number;
  maxDiscussionsPerForum?: number;
}

export interface ThreadInput {
  discussionId: number;
}

export interface FileInput {
  source: number | string;
}

export interface FileStreamInput extends FileInput {
  /** Optional HTTP Range header (e.g. "bytes=0-1048575") forwarded to Moodle. */
  range?: string;
}

export interface FileRangeInput extends FileInput {
  offset: number;
  maxBytes: number;
}

export interface MoodleFile {
  name: string;
  mimeType: string;
  charset?: string;
  bytes: number;
  uri: string;
  blob: string;
}

export interface MoodleFileStream {
  name: string;
  mimeType: string;
  charset?: string;
  /** Total file size in bytes when Moodle advertised Content-Length or Content-Range. */
  bytes?: number;
  uri: string;
  status: number;
  contentLength?: number;
  contentRange?: string;
  acceptRanges?: string;
  body: ReadableStream<Uint8Array> | null;
  cancel(): Promise<void>;
}

export interface MoodleFileSlice {
  name: string;
  mimeType: string;
  charset?: string;
  /** Total file size in bytes when known from Content-Range, Content-Length, or EOF. */
  bytes?: number;
  uri: string;
  offset: number;
  returnedBytes: number;
  hasMore: boolean;
  blob: string;
}

export const MAX_MCP_FILE_BYTES = 16 * 1024 * 1024;

export interface MoodleGateway {
  getUser(): Promise<UserInfo>;
  getConversations?(limit?: number, offset?: number): Promise<Conversation[]>;
  getConversation?(id: number, limit?: number, offset?: number): Promise<ConversationDetail>;
  getCalendar?(days?: number, courseId?: number): Promise<CalendarEvent[]>;
  getOverview(input: OverviewInput): Promise<Overview>;
  getDue?(days: number, courseId?: number): Promise<TodoItem[]>;
  listCourses(): Promise<Course[]>;
  getCourse(input: CourseInput): Promise<CourseDetail>;
  listActivities(input: ActivityListInput): Promise<Activity[]>;
  getActivity(input: ActivityInput): Promise<ActivityDetail & { type: string }>;
  getQuizAttempt?(attemptId: number): Promise<QuizAttemptReview>;
  getGrades(input: GradeInput): Promise<CourseGrades>;
  listForums(input: ForumListInput): Promise<ForumActivityRef[]>;
  searchForums(input: ForumSearchInput): Promise<ForumSearchHit[]>;
  getThread(input: ThreadInput): Promise<ForumDiscussion>;
  getFile(input: FileInput): Promise<MoodleFile>;
  openFileStream?(input: FileStreamInput): Promise<MoodleFileStream>;
  getFileRange?(input: FileRangeInput): Promise<MoodleFileSlice>;
  listThreads?(forumId: number): Promise<ForumDiscussionRef[]>;
  listNewsForums?(courseId?: number): Promise<ForumActivityRef[]>;
  /** Present only where the client can read local files; the remote Worker never offers it. */
  submitAssignment?(input: SubmitLocalFilesRequest): Promise<SubmissionReceipt>;
}

export interface MoodleClientPort {
  readonly baseUrl: string;
  getSiteInfo(): Promise<UserInfo>;
  getConversations?(limit?: number, offset?: number): Promise<Conversation[]>;
  getConversation?(id: number, limit?: number, offset?: number): Promise<ConversationDetail>;
  getCalendar?(days?: number, courseId?: number): Promise<CalendarEvent[]>;
  getOverview(todoLimit?: number, todoDays?: number, alertsLimit?: number): Promise<Overview>;
  getTodo?(limit?: number, days?: number, courseId?: number): Promise<TodoItem[]>;
  getCourses(): Promise<Course[]>;
  getCourseContents(courseId: number, options?: { includeAvailabilityReasons?: boolean }): Promise<Section[]>;
  getActivities(courseId: number): Promise<Activity[]>;
  getActivity(activityId: number): Promise<ActivityDetail & { type: string }>;
  getQuizAttempt?(attemptId: number): Promise<QuizAttemptReview>;
  getCourseGrades(courseId: number): Promise<CourseGrades>;
  getForums(courseId?: number): Promise<ForumActivityRef[]>;
  searchForumContent(options: {
    query: string;
    limit?: number;
    courseId?: number;
    forumCmid?: number;
    includePostText?: boolean;
    titlesOnly?: boolean;
    unreadOnly?: boolean;
    sortBy?: "relevance" | "recent";
    maxForums?: number;
    maxDiscussionsPerForum?: number;
  }): Promise<ForumSearchHit[]>;
  getForumDiscussion(discussionId: number, options?: { group?: boolean }): Promise<ForumDiscussion>;
  getForumDiscussionRefs?(forumId: number): Promise<ForumDiscussionRef[]>;
  getNewsForums?(courseId?: number): Promise<ForumActivityRef[]>;
  submitAssignmentFiles?(input: SubmitLocalFilesRequest): Promise<SubmissionReceipt>;
  requestAbsolute(url: string, init?: RequestInit, options?: { allowErrorStatus?: boolean }): Promise<Response>;
}

// Messages are this package's own wording with numeric ids only, never upstream text,
// so the MCP server may show them as they are.
export class MoodleGatewayError extends Error {
  readonly code: string;
  readonly hint: string | undefined;

  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "MoodleGatewayError";
    this.code = code;
    this.hint = hint;
  }
}

export interface GatewayHooks {
  /** Progress of a submission's slow steps, for a spinner; the intent contract carries no callbacks. */
  readonly onSubmitProgress?: (message: string) => void;
}

export function createMoodleGateway(client: MoodleClientPort, hooks: GatewayHooks = {}): MoodleGateway {
  return {
    getUser: () => client.getSiteInfo(),
    ...(client.getConversations ? { getConversations: (limit?: number, offset?: number) => client.getConversations!(limit, offset) } : {}),
    ...(client.getConversation ? { getConversation: (id: number, limit?: number, offset?: number) => client.getConversation!(id, limit, offset) } : {}),
    ...(client.getCalendar ? { getCalendar: (days?: number, courseId?: number) => client.getCalendar!(days, courseId) } : {}),
    listThreads: (id) => client.getForumDiscussionRefs ? client.getForumDiscussionRefs(id) : Promise.resolve([]),
    listNewsForums: (id) => client.getNewsForums ? client.getNewsForums(id) : Promise.resolve([]),
    getOverview: (input) => client.getOverview(input.todoLimit, input.todoDays, input.alertsLimit),
    ...(client.getTodo ? { getDue: (days: number, courseId?: number) => client.getTodo!(Number.MAX_SAFE_INTEGER, days, courseId) } : {}),
    ...(client.submitAssignmentFiles ? { submitAssignment: (input: SubmitLocalFilesRequest) => client.submitAssignmentFiles!({ ...input, ...(hooks.onSubmitProgress ? { onProgress: hooks.onSubmitProgress } : {}) }) } : {}),
    listCourses: () => client.getCourses(),
    async getCourse({ courseId, includeAvailabilityReasons }) {
      const [courses, sections] = await Promise.all([
        client.getCourses(),
        includeAvailabilityReasons === false
          ? client.getCourseContents(courseId, { includeAvailabilityReasons: false })
          : client.getCourseContents(courseId),
      ]);
      const course = courses.find((item) => item.id === courseId);
      if (!course) {
        throw new MoodleGatewayError("MOODLE_COURSE_NOT_FOUND", `Course ${courseId} was not found.`);
      }
      return { course, sections };
    },
    async listActivities({ courseId, limit }) {
      const activities = await client.getActivities(courseId);
      return limit === undefined ? activities : activities.slice(0, limit);
    },
    getActivity: ({ activityId }) => client.getActivity(activityId),
    ...(client.getQuizAttempt ? { getQuizAttempt: (attemptId: number) => client.getQuizAttempt!(attemptId) } : {}),
    getGrades: ({ courseId }) => client.getCourseGrades(courseId),
    async listForums({ courseId, limit }) {
      const forums = await client.getForums(courseId);
      return limit === undefined ? forums : forums.slice(0, limit);
    },
    searchForums: ({ forumId, ...input }) => client.searchForumContent({ ...input, forumCmid: forumId }),
    // Thread and news results never show groups, so the group page load is skipped.
    getThread: ({ discussionId }) => client.getForumDiscussion(discussionId, { group: false }),
    async getFile({ source }) {
      const opened = await openResolvedFile(client, source);
      if (opened.bytes !== undefined && opened.bytes > MAX_MCP_FILE_BYTES) {
        await opened.response.body?.cancel().catch(() => undefined);
        throw fileTooLarge();
      }
      const content = await readBoundedBody(opened.response, MAX_MCP_FILE_BYTES);
      return {
        name: opened.name,
        mimeType: opened.mimeType,
        ...(opened.charset ? { charset: opened.charset } : {}),
        bytes: content.byteLength,
        // The Moodle-origin URL, never the post-redirect CDN one: stripping query parameters from
        // a signed CDN link leaves an address that can only ever answer MissingKey.
        uri: opened.uri,
        blob: encodeBase64(content),
      };
    },
    async openFileStream({ source, range }) {
      const opened = await openResolvedFile(client, source, range);
      return {
        name: opened.name,
        mimeType: opened.mimeType,
        ...(opened.charset ? { charset: opened.charset } : {}),
        ...(opened.bytes !== undefined ? { bytes: opened.bytes } : {}),
        uri: opened.uri,
        status: opened.status,
        ...(opened.contentLength !== undefined ? { contentLength: opened.contentLength } : {}),
        ...(opened.contentRange ? { contentRange: opened.contentRange } : {}),
        ...(opened.acceptRanges ? { acceptRanges: opened.acceptRanges } : {}),
        body: opened.response.body,
        cancel: () => opened.response.body?.cancel().catch(() => undefined) ?? Promise.resolve(),
      };
    },
    async getFileRange({ source, offset, maxBytes }) {
      const start = Math.max(0, Math.trunc(offset));
      const limit = Math.min(Math.max(1, Math.trunc(maxBytes)), MAX_MCP_FILE_BYTES);
      const opened = await openResolvedFile(client, source, `bytes=${start}-${start + limit - 1}`);
      if (opened.status === 416) {
        await opened.response.body?.cancel().catch(() => undefined);
        return {
          name: opened.name,
          mimeType: opened.mimeType,
          ...(opened.charset ? { charset: opened.charset } : {}),
          ...(opened.bytes !== undefined ? { bytes: opened.bytes } : {}),
          uri: opened.uri,
          offset: start,
          returnedBytes: 0,
          hasMore: false,
          blob: "",
        };
      }
      let skip = 0;
      if (opened.status === 206) {
        if (opened.rangeStart !== undefined && opened.rangeStart > start) {
          await opened.response.body?.cancel().catch(() => undefined);
          throw new MoodleGatewayError("MOODLE_UPSTREAM_ERROR", "Moodle returned an unexpected byte range for the requested file.");
        }
        skip = opened.rangeStart !== undefined ? start - opened.rangeStart : 0;
      } else {
        skip = start;
      }
      const sliced = await readStreamSlice(opened.response.body, skip, limit, opened.bytes !== undefined);
      const totalBytes = opened.bytes ?? (opened.status === 200 && sliced.reachedEof ? sliced.skipped + sliced.content.byteLength : undefined);
      const hasMore = totalBytes !== undefined
        ? start + sliced.content.byteLength < totalBytes
        : opened.status === 206
          ? sliced.hasMoreFromStream || sliced.content.byteLength === limit
          : sliced.hasMoreFromStream;
      return {
        name: opened.name,
        mimeType: opened.mimeType,
        ...(opened.charset ? { charset: opened.charset } : {}),
        ...(totalBytes !== undefined ? { bytes: totalBytes } : {}),
        uri: opened.uri,
        offset: start,
        returnedBytes: sliced.content.byteLength,
        hasMore,
        blob: encodeBase64(sliced.content),
      };
    },
  };
}

async function resolveFileTarget(
  client: MoodleClientPort,
  rawSource: number | string,
): Promise<{ url: string; name?: string }> {
  const source = String(rawSource).trim();
  if (/^\d+$/u.test(source)) {
    const activityId = Number(source);
    if (!Number.isSafeInteger(activityId) || activityId < 1) throw invalidFileSource();
    return validateFileTarget(client, await fileFromActivity(client, activityId));
  }

  let url: URL;
  try {
    url = new URL(source);
  } catch {
    throw invalidFileSource();
  }
  const site = new URL(client.baseUrl);
  const sitePath = site.pathname.replace(/\/$/u, "");
  if (url.origin !== site.origin) throw invalidFileSource();
  if (url.pathname.startsWith(`${sitePath}/`) && /^\/mod\/\w+\/view\.php$/u.test(url.pathname.slice(sitePath.length))) {
    const activityId = Number(url.searchParams.get("id"));
    if (!Number.isSafeInteger(activityId) || activityId < 1) throw invalidFileSource();
    return validateFileTarget(client, await fileFromActivity(client, activityId));
  }
  if (!url.pathname.startsWith(`${sitePath}/pluginfile.php/`)) throw invalidFileSource();
  return { url: url.toString(), name: urlFilename(url.toString()) };
}

function validateFileTarget<T extends { url: string }>(client: MoodleClientPort, target: T): T {
  let url: URL;
  try {
    url = new URL(target.url);
  } catch {
    throw invalidFileSource();
  }
  const site = new URL(client.baseUrl);
  const sitePath = site.pathname.replace(/\/$/u, "");
  const supportedPath = url.pathname === `${sitePath}/mod/resource/view.php`
    || url.pathname.startsWith(`${sitePath}/pluginfile.php/`);
  if (url.origin !== site.origin || !supportedPath) throw invalidFileSource();
  return target;
}

async function fileFromActivity(
  client: MoodleClientPort,
  activityId: number,
): Promise<{ url: string; name?: string }> {
  const activity = await client.getActivity(activityId);
  // Resources, folders and assignments all list their files; one file is unambiguous.
  const entries = "file_entries" in activity && Array.isArray(activity.file_entries) ? activity.file_entries : undefined;
  if (!entries) {
    throw new MoodleGatewayError("MOODLE_FILE_SOURCE_INVALID", `Activity ${activityId} has no files.`, "Call find for a resource, folder or assignment in the same section.");
  }
  if (entries.length === 1) return { url: entries[0].url, name: entries[0].name };
  if (!entries.length && activity.type === "resource") {
    const resource = activity as typeof activity & { target_name?: string; target_url?: string; url?: string };
    const url = resource.target_url || resource.url;
    if (url) return { url, name: resource.target_name || undefined };
  }
  if (!entries.length) throw new MoodleGatewayError("MOODLE_FILE_NOT_FOUND", `Activity ${activityId} has no attached files.`);
  throw new MoodleGatewayError(
    "MOODLE_FILE_SOURCE_AMBIGUOUS",
    `Activity ${activityId} has ${entries.length} files.`,
    `Call item ${activityId} for their URLs, then file with one URL.`,
  );
}

function resourceLinks(html: string, baseUrl: string): Array<{ name: string; url: string }> {
  const root = parse(html);
  const seen = new Set<string>();
  const result: Array<{ name: string; url: string }> = [];
  for (const link of root.querySelectorAll(".resourceworkaround a[href], .resourcecontent a[href], a.resourceworkaround[href]")) {
    const url = new URL(link.getAttribute("href") ?? "", baseUrl).toString();
    if (url === baseUrl || seen.has(url)) continue;
    seen.add(url);
    result.push({ name: link.textContent.trim(), url });
  }
  return result;
}

interface OpenedResolvedFile {
  name: string;
  mimeType: string;
  charset?: string;
  bytes?: number;
  uri: string;
  status: number;
  contentLength?: number;
  contentRange?: string;
  acceptRanges?: string;
  rangeStart?: number;
  response: Response;
}

function requestFile(
  client: MoodleClientPort,
  url: string,
  init: RequestInit | undefined,
  allowErrorStatus: boolean,
): Promise<Response> {
  if (allowErrorStatus) return client.requestAbsolute(url, init, { allowErrorStatus: true });
  return init ? client.requestAbsolute(url, init) : client.requestAbsolute(url);
}

async function openResolvedFile(
  client: MoodleClientPort,
  source: number | string,
  range?: string,
): Promise<OpenedResolvedFile> {
  let target = await resolveFileTarget(client, source);
  const init: RequestInit | undefined = range ? { headers: { range } } : undefined;
  let response = await requestFile(client, target.url, init, Boolean(range));
  if (isHtml(response)) {
    if (response.status === 206) {
      await response.body?.cancel().catch(() => undefined);
      response = await requestFile(client, target.url, undefined, false);
    }
    const html = await response.text();
    if (looksLikeLoginPage(html)) throw fileAuthenticationRequired();
    if (range && !response.ok) {
      if (response.status === 404) throw new MoodleGatewayError("MOODLE_FILE_NOT_FOUND", "The requested Moodle file was not found.");
      if (response.status === 401 || response.status === 403) throw fileAuthenticationRequired();
      throw new MoodleGatewayError("MOODLE_UPSTREAM_ERROR", `Moodle returned HTTP ${response.status} for the requested file.`);
    }
    const links = resourceLinks(html, target.url);
    if (links.length !== 1) {
      const code = links.length ? "MOODLE_FILE_SOURCE_AMBIGUOUS" : "MOODLE_FILE_NOT_FOUND";
      throw new MoodleGatewayError(code, "The Moodle resource did not resolve to exactly one file.");
    }
    const resolved = await resolveFileTarget(client, links[0].url);
    target = { ...resolved, name: target.name || links[0].name || resolved.name };
    response = await requestFile(client, target.url, init, Boolean(range));
    if (isHtml(response)) {
      if (looksLikeLoginPage(await response.text())) throw fileAuthenticationRequired();
      throw new MoodleGatewayError("MOODLE_FILE_NOT_FOUND", "Moodle did not return a downloadable file.");
    }
  }

  if (!response.ok && response.status !== 416) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 404) throw new MoodleGatewayError("MOODLE_FILE_NOT_FOUND", "The requested Moodle file was not found.");
    if (response.status === 401) throw fileAuthenticationRequired();
    throw new MoodleGatewayError("MOODLE_UPSTREAM_ERROR", `Moodle returned HTTP ${response.status} for the requested file.`);
  }

  const name = safeFilename(contentDispositionFilename(response.headers.get("content-disposition")))
    ?? safeFilename(target.name)
    ?? safeFilename(urlFilename(response.url || target.url));
  if (!name) {
    await response.body?.cancel().catch(() => undefined);
    throw new MoodleGatewayError("MOODLE_FILE_NAME_MISSING", "Moodle did not provide a safe filename.");
  }

  const contentLength = parseHeaderBytes(response.headers.get("content-length"));
  const contentRange = response.headers.get("content-range")?.trim() || undefined;
  const acceptRanges = response.headers.get("accept-ranges")?.trim() || undefined;
  const parsedRange = parseContentRange(contentRange);
  const bytes = parsedRange?.total ?? (response.status === 200 ? contentLength : undefined);
  return {
    name,
    mimeType: contentType(response),
    charset: contentCharset(response),
    bytes,
    uri: publicFileUrl(target.url),
    status: response.status,
    contentLength,
    contentRange,
    acceptRanges,
    rangeStart: parsedRange?.start,
    response,
  };
}

function parseHeaderBytes(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseContentRange(header: string | undefined): { start?: number; end?: number; total?: number } | undefined {
  if (!header) return undefined;
  const partial = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/iu.exec(header);
  if (partial) {
    const start = Number(partial[1]);
    const end = Number(partial[2]);
    const total = partial[3] === "*" ? undefined : Number(partial[3]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return undefined;
    return { start, end, ...(total !== undefined && Number.isSafeInteger(total) ? { total } : {}) };
  }
  const unsatisfied = /^bytes\s+\*\/(\d+)$/iu.exec(header);
  if (unsatisfied) {
    const total = Number(unsatisfied[1]);
    return Number.isSafeInteger(total) ? { total } : undefined;
  }
  return undefined;
}

async function readStreamSlice(
  body: ReadableStream<Uint8Array> | null,
  skipBytes: number,
  maxBytes: number,
  totalKnown: boolean,
): Promise<{ content: Uint8Array; skipped: number; hasMoreFromStream: boolean; reachedEof: boolean }> {
  if (!body) return { content: new Uint8Array(), skipped: 0, hasMoreFromStream: false, reachedEof: true };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let skipped = 0;
  let collected = 0;
  let hasMoreFromStream = false;
  let reachedEof = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        reachedEof = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      let chunk = value;
      if (skipped < skipBytes) {
        const remainingSkip = skipBytes - skipped;
        if (chunk.byteLength <= remainingSkip) {
          skipped += chunk.byteLength;
          continue;
        }
        chunk = chunk.subarray(remainingSkip);
        skipped = skipBytes;
      }
      if (collected >= maxBytes) {
        hasMoreFromStream = true;
        break;
      }
      const need = maxBytes - collected;
      if (chunk.byteLength > need) {
        chunks.push(chunk.subarray(0, need));
        collected += need;
        hasMoreFromStream = true;
        break;
      }
      chunks.push(chunk);
      collected += chunk.byteLength;
      if (collected >= maxBytes && totalKnown) {
        break;
      }
    }
  } finally {
    if (!reachedEof) {
      await reader.cancel().catch(() => undefined);
    }
  }
  const content = new Uint8Array(collected);
  let pos = 0;
  for (const chunk of chunks) {
    content.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return { content, skipped, hasMoreFromStream, reachedEof };
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw fileTooLarge();
    }
    chunks.push(value);
  }
  const content = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return content;
}

function invalidFileSource(): MoodleGatewayError {
  return new MoodleGatewayError(
    "MOODLE_FILE_SOURCE_INVALID",
    "Use a positive activity ID, a same-site activity URL, or a same-site pluginfile URL.",
  );
}

function fileTooLarge(): MoodleGatewayError {
  return new MoodleGatewayError(
    "MOODLE_FILE_TOO_LARGE",
    `Moodle files returned inline through MCP cannot exceed ${MAX_MCP_FILE_BYTES / 1024 / 1024} MiB.`,
    "Use the signed download_url from file, read chunks with offset/max_bytes, or run `moodle dl` locally.",
  );
}

function fileAuthenticationRequired(): MoodleGatewayError {
  return new MoodleGatewayError(
    "MOODLE_AUTH_REQUIRED",
    "Moodle returned a login page instead of the requested file.",
  );
}

function isHtml(response: Response): boolean {
  if (/\battachment\b/iu.test(response.headers.get("content-disposition") ?? "")) return false;
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  return type.includes("text/html") || type.includes("application/xhtml+xml");
}

function looksLikeLoginPage(html: string): boolean {
  if (/<title>\s*(?:log in|login)/iu.test(html)) return true;
  if (!html.includes("/login/") && !html.includes("password") && !html.includes("page-login-index")) return false;
  const root = parse(html);
  return root.querySelector('form[action*="/login/"], input[name="password"], #page-login-index') !== null;
}

function contentType(response: Response): string {
  return response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream";
}

function contentCharset(response: Response): string | undefined {
  const header = response.headers.get("content-type");
  if (!header) return undefined;
  return /;\s*charset\s*=\s*"?([^";\s]+)"?/iu.exec(header)?.[1]?.trim().toLowerCase() || undefined;
}

function urlFilename(value: string): string | undefined {
  try {
    const encoded = new URL(value).pathname.split("/").at(-1) ?? "";
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  } catch {
    return undefined;
  }
}

function safeFilename(value: string | undefined): string | undefined {
  const name = value?.split(/[\\/]/u).at(-1)?.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  return name && name !== "." && name !== ".." ? name : undefined;
}

function publicFileUrl(value: string): string {
  const url = new URL(value);
  url.username = "";
  url.password = "";
  const isResourceView = /\/mod\/resource\/view\.php$/u.test(url.pathname);
  const resourceIds = isResourceView ? url.searchParams.getAll("id") : [];
  const validResourceId = resourceIds.length === 1 && /^[1-9]\d*$/u.test(resourceIds[0]!.trim())
    ? resourceIds[0]!.trim()
    : undefined;
  for (const key of [...url.searchParams.keys()]) {
    if (key === "forcedownload" || key === "download") continue;
    if (key === "id" && validResourceId !== undefined) {
      url.searchParams.set("id", validResourceId);
      continue;
    }
    url.searchParams.delete(key);
  }
  return url.toString();
}

type NodeBufferCtor = {
  from(buffer: ArrayBufferLike, byteOffset: number, length: number): { toString(encoding: "base64"): string };
};

function encodeBase64(content: Uint8Array): string {
  const NodeBuffer = (globalThis as { Buffer?: NodeBufferCtor }).Buffer;
  if (NodeBuffer) {
    return NodeBuffer.from(content.buffer, content.byteOffset, content.byteLength).toString("base64");
  }
  let binary = "";
  for (let offset = 0; offset < content.byteLength; offset += 32_768) {
    binary += String.fromCharCode(...content.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}
