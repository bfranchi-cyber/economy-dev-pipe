import { z } from 'zod';
import {
  fail,
  ok,
  TicketKeySchema,
  TicketSnapshotSchema,
  type TicketSnapshot,
  type TicketSummary,
  type ToolEnvelope,
} from '../engine/schemas.js';

/** The Ticket source the server uses. A webhook source can implement the same interface later (AD-21). */
export interface TicketSource {
  listTickets(jql: string): Promise<ToolEnvelope<TicketSummary[]>>;
  getTicket(key: string): Promise<ToolEnvelope<TicketSnapshot>>;
}

/** The part of `fetch` this source uses. Tests inject a fake; the server passes the global `fetch`. */
export type FetchFunction = (
  url: string,
  init?: { method: string; headers: Record<string, string>; body?: string },
) => Promise<Response>;

export interface JiraSourceOptions {
  env: Record<string, string | undefined>;
  fetch: FetchFunction;
}

/** A node of Atlassian Document Format (ADF), the rich-text shape Jira Cloud returns. */
export interface AdfNode {
  type: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: AdfMark[];
  content?: AdfNode[];
}

interface AdfMark {
  type: string;
  attrs?: Record<string, unknown>;
}

type TicketLink = TicketSnapshot['links'][number];
type LinkedIssue = TicketSnapshot['linked_issues'][number];

const SEARCH_PATH = '/rest/api/3/search/jql';
const SEARCH_PAGE_SIZE = 100;
const COMMENT_PAGE_SIZE = 100;
const HTTP_URL = /^https?:\/\//;
const BLOCK_NODES = new Set(['paragraph', 'heading', 'codeBlock', 'blockquote', 'panel']);
const CARD_NODES = new Set(['inlineCard', 'blockCard', 'embedCard']);

const JiraEnvSchema = z.object({
  JIRA_BASE_URL: z.url(),
  JIRA_EMAIL: z.string().min(1),
  JIRA_API_TOKEN: z.string().min(1),
});

const AdfMarkSchema: z.ZodType<AdfMark> = z.object({
  type: z.string(),
  attrs: z.record(z.string(), z.unknown()).optional(),
});

const AdfNodeSchema: z.ZodType<AdfNode> = z.lazy(() =>
  z.object({
    type: z.string(),
    text: z.string().optional(),
    attrs: z.record(z.string(), z.unknown()).optional(),
    marks: z.array(AdfMarkSchema).optional(),
    content: z.array(AdfNodeSchema).optional(),
  }),
);

const SearchPageSchema = z.object({
  issues: z.array(z.object({ key: TicketKeySchema, fields: z.object({ summary: z.string() }) })),
  nextPageToken: z.string().min(1).optional(),
  isLast: z.boolean().optional(),
});

const IssueLinkSchema = z.object({
  type: z.object({ name: z.string(), inward: z.string(), outward: z.string() }),
  inwardIssue: z.object({ key: TicketKeySchema }).optional(),
  outwardIssue: z.object({ key: TicketKeySchema }).optional(),
});
type IssueLink = z.infer<typeof IssueLinkSchema>;

const AttachmentSchema = z.object({
  id: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string(),
  size: z.number().int().nonnegative(),
});

const IssueSchema = z.object({
  key: TicketKeySchema,
  fields: z.object({
    summary: z.string().min(1),
    description: AdfNodeSchema.nullish(),
    attachment: z.array(AttachmentSchema).default([]),
    issuelinks: z.array(IssueLinkSchema).default([]),
  }),
});
type Issue = z.infer<typeof IssueSchema>;

const CommentSchema = z.object({
  id: z.string().min(1),
  author: z.object({ displayName: z.string() }).nullish(),
  body: AdfNodeSchema.nullish(),
});
type Comment = z.infer<typeof CommentSchema>;

const CommentPageSchema = z.object({
  total: z.number().int().nonnegative(),
  comments: z.array(CommentSchema),
});

const LinkedIssueSchema = z.object({
  key: TicketKeySchema,
  fields: z.object({ summary: z.string(), description: AdfNodeSchema.nullish() }),
});

interface JiraClient {
  baseUrl: string;
  authorization: string;
  fetch: FetchFunction;
}

/**
 * The Jira Cloud source. Credentials are read from the environment on every call, so a missing
 * variable fails only the Jira calls, never server startup. Calls are outbound only.
 */
export function createJiraSource(options: JiraSourceOptions): TicketSource {
  return {
    listTickets: (jql) => listTickets(options, jql),
    getTicket: (key) => getTicket(options, key),
  };
}

/** Plain text of an ADF document: text, hard breaks, mentions, emoji and card URLs, a newline after each block. */
export function adfToText(doc: AdfNode | null | undefined): string {
  return doc ? nodeText(doc).trim() : '';
}

/** Every http(s) link mark and card URL in an ADF document, once each, in document order. */
export function adfUrls(doc: AdfNode | null | undefined): string[] {
  const urls = new Set<string>();
  const visit = (node: AdfNode): void => {
    const candidates = (node.marks ?? []).map((mark) => attributeOf(mark, 'href'));
    if (CARD_NODES.has(node.type)) candidates.push(attributeOf(node, 'url'));
    for (const candidate of candidates) {
      if (HTTP_URL.test(candidate)) urls.add(candidate);
    }
    for (const child of node.content ?? []) visit(child);
  };
  if (doc) visit(doc);
  return [...urls];
}

function nodeText(node: AdfNode): string {
  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hardBreak':
      return '\n';
    case 'mention':
    case 'emoji':
      return attributeOf(node, 'text');
    case 'inlineCard':
      return attributeOf(node, 'url');
    default: {
      const inner = (node.content ?? []).map(nodeText).join('');
      return BLOCK_NODES.has(node.type) ? `${inner}\n` : inner;
    }
  }
}

function attributeOf(node: { attrs?: Record<string, unknown> }, name: string): string {
  const value = node.attrs?.[name];
  return typeof value === 'string' ? value : '';
}

async function listTickets(
  options: JiraSourceOptions,
  jql: string,
): Promise<ToolEnvelope<TicketSummary[]>> {
  const client = readClient(options);
  if (!client.ok) return client;

  const summaries: TicketSummary[] = [];
  let nextPageToken: string | undefined;
  let more = true;
  while (more) {
    const page = await requestJson(client.data, SearchPageSchema, 'POST', SEARCH_PATH, {
      jql,
      fields: ['summary'],
      maxResults: SEARCH_PAGE_SIZE,
      ...(nextPageToken === undefined ? {} : { nextPageToken }),
    });
    if (!page.ok) return page;
    summaries.push(
      ...page.data.issues.map((issue) => ({ key: issue.key, summary: issue.fields.summary })),
    );
    nextPageToken = page.data.nextPageToken;
    more = nextPageToken !== undefined && page.data.isLast !== true;
  }
  return ok(summaries);
}

async function getTicket(
  options: JiraSourceOptions,
  key: string,
): Promise<ToolEnvelope<TicketSnapshot>> {
  if (!TicketKeySchema.safeParse(key).success) {
    return fail({ code: 'E_BAD_INPUT', message: 'Ticket key must look like PROJ-123.' });
  }
  const client = readClient(options);
  if (!client.ok) return client;

  const issue = await requestJson(
    client.data,
    IssueSchema,
    'GET',
    `/rest/api/3/issue/${key}?fields=summary,description,attachment,issuelinks`,
  );
  if (!issue.ok) return issue;
  const comments = await listComments(client.data, key);
  if (!comments.ok) return comments;
  const links = issue.data.fields.issuelinks.flatMap(linkEntries);
  const linked = await loadLinkedIssues(
    client.data,
    links.map((link) => link.key),
  );
  if (!linked.ok) return linked;
  return buildSnapshot(issue.data, comments.data, links, linked.data);
}

function linkEntries(link: IssueLink): TicketLink[] {
  const entries: TicketLink[] = [];
  if (link.inwardIssue) {
    entries.push({ key: link.inwardIssue.key, type: link.type.inward, direction: 'inward' });
  }
  if (link.outwardIssue) {
    entries.push({ key: link.outwardIssue.key, type: link.type.outward, direction: 'outward' });
  }
  return entries;
}

async function listComments(client: JiraClient, key: string): Promise<ToolEnvelope<Comment[]>> {
  const comments: Comment[] = [];
  let startAt = 0;
  let total = Number.POSITIVE_INFINITY;
  while (startAt < total) {
    const page = await requestJson(
      client,
      CommentPageSchema,
      'GET',
      `/rest/api/3/issue/${key}/comment?startAt=${startAt}&maxResults=${COMMENT_PAGE_SIZE}`,
    );
    if (!page.ok) return page;
    if (page.data.comments.length === 0) break;
    comments.push(...page.data.comments);
    startAt += page.data.comments.length;
    total = page.data.total;
  }
  return ok(comments);
}

/** Depth-1 linked issues: each distinct linked key's summary and description. */
async function loadLinkedIssues(
  client: JiraClient,
  keys: string[],
): Promise<ToolEnvelope<LinkedIssue[]>> {
  const linked: LinkedIssue[] = [];
  for (const key of new Set(keys)) {
    const found = await requestJson(
      client,
      LinkedIssueSchema,
      'GET',
      `/rest/api/3/issue/${key}?fields=summary,description`,
    );
    if (!found.ok) return found;
    linked.push({
      key: found.data.key,
      summary: found.data.fields.summary,
      description: adfToText(found.data.fields.description),
    });
  }
  return ok(linked);
}

function buildSnapshot(
  issue: Issue,
  comments: Comment[],
  links: TicketLink[],
  linked: LinkedIssue[],
): ToolEnvelope<TicketSnapshot> {
  const externalUrls = new Set([
    ...adfUrls(issue.fields.description),
    ...comments.flatMap((comment) => adfUrls(comment.body)),
  ]);
  const snapshot = {
    key: issue.key,
    summary: issue.fields.summary,
    description: adfToText(issue.fields.description),
    comments: comments.map((comment) => ({
      id: comment.id,
      author: comment.author?.displayName ?? '',
      text: adfToText(comment.body),
    })),
    links,
    attachments: issue.fields.attachment.map((attachment) => ({
      id: attachment.id,
      filename: attachment.filename,
      mime_type: attachment.mimeType,
      size: attachment.size,
    })),
    linked_issues: linked,
    external_urls: [...externalUrls],
  };
  const parsed = TicketSnapshotSchema.safeParse(snapshot);
  if (!parsed.success) {
    return fail({
      code: 'E_REMOTE_FAILED',
      message: `Jira Ticket ${issue.key} could not be converted to a ticket snapshot.`,
    });
  }
  return ok(parsed.data);
}

function readClient({ env, fetch }: JiraSourceOptions): ToolEnvelope<JiraClient> {
  const parsed = JiraEnvSchema.safeParse(env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0])))];
    return fail({
      code: 'E_CREDENTIALS_MISSING',
      message: `Jira is not configured: set ${names.join(', ')} in the MCP server environment.`,
    });
  }
  const { JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN } = parsed.data;
  return ok({
    baseUrl: JIRA_BASE_URL.replace(/\/+$/, ''),
    authorization: `Basic ${Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`, 'utf8').toString('base64')}`,
    fetch,
  });
}

/** One Jira call. Every failure (network, HTTP status, non-JSON, unexpected shape) is E_REMOTE_FAILED. */
async function requestJson<T>(
  client: JiraClient,
  schema: z.ZodType<T>,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<ToolEnvelope<T>> {
  const label = `${method} ${path}`;
  const headers: Record<string, string> = {
    Authorization: client.authorization,
    Accept: 'application/json',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response: Response;
  try {
    response = await client.fetch(`${client.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    return fail({
      code: 'E_REMOTE_FAILED',
      message: `Jira ${label} could not be reached: ${errorMessage(error)}.`,
    });
  }
  if (!response.ok) {
    return fail({
      code: 'E_REMOTE_FAILED',
      message: `Jira ${label} returned HTTP ${response.status}.`,
    });
  }

  let document: unknown;
  try {
    document = await response.json();
  } catch {
    return fail({ code: 'E_REMOTE_FAILED', message: `Jira ${label} did not return JSON.` });
  }
  const parsed = schema.safeParse(document);
  if (!parsed.success) {
    const where = parsed.error.issues.map((issue) => issue.path.map(String).join('.')).join(', ');
    return fail({
      code: 'E_REMOTE_FAILED',
      message: `Jira ${label} returned an unexpected body at ${where || '(root)'}.`,
    });
  }
  return ok(parsed.data);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
