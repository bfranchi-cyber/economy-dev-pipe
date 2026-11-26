import { describe, expect, it } from 'vitest';
import { fail, ok } from '../../src/engine/schemas.js';
import {
  adfToText,
  adfUrls,
  createJiraSource,
  type FetchFunction,
  type TicketSource,
} from '../../src/remote/jira.js';

const BASE = 'https://example.atlassian.net';
const env = {
  JIRA_BASE_URL: BASE,
  JIRA_EMAIL: 'dev@example.com',
  JIRA_API_TOKEN: 'token-value-123',
};
const expectedAuthorization = `Basic ${Buffer.from('dev@example.com:token-value-123').toString('base64')}`;

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

/** A fake fetch that records every request and answers with the route, or a 404 when the route has none. */
function fakeJira(route: (request: RecordedRequest) => Response | undefined) {
  const requests: RecordedRequest[] = [];
  const fetch: FetchFunction = async (url, init) => {
    const request: RecordedRequest = {
      url,
      method: init?.method ?? 'GET',
      headers: init?.headers ?? {},
      body: init?.body,
    };
    requests.push(request);
    return route(request) ?? new Response('not found', { status: 404 });
  };
  return { fetch, requests };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pathOf(request: RecordedRequest): string {
  return new URL(request.url).pathname;
}

function bodyOf(request: RecordedRequest | undefined): Record<string, unknown> {
  return JSON.parse(request?.body ?? '{}') as Record<string, unknown>;
}

function paragraph(text: string) {
  return { type: 'paragraph', content: [{ type: 'text', text }] };
}

const description = {
  type: 'doc',
  version: 1,
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: 'Users sign in with ' },
        { type: 'text', text: 'email', marks: [{ type: 'strong' }] },
      ],
    },
    {
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: 'Spec',
          marks: [{ type: 'link', attrs: { href: 'https://example.com/spec' } }],
        },
      ],
    },
  ],
};

const issueBody = {
  key: 'PROJ-123',
  fields: {
    summary: 'Add login',
    description,
    attachment: [
      {
        id: '20001',
        filename: 'mock.png',
        mimeType: 'image/png',
        size: 2048,
        author: { displayName: 'Ada' },
      },
    ],
    issuelinks: [
      {
        id: '30001',
        type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
        outwardIssue: { key: 'PROJ-99', fields: { summary: 'Session store' } },
      },
    ],
  },
};

const commentsBody = {
  startAt: 0,
  maxResults: 100,
  total: 1,
  comments: [
    {
      id: '10001',
      author: { displayName: 'Ada' },
      body: {
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'See ' },
              {
                type: 'text',
                text: 'the mock',
                marks: [{ type: 'link', attrs: { href: 'https://example.com/mock' } }],
              },
            ],
          },
        ],
      },
    },
  ],
};

const linkedBody = {
  key: 'PROJ-99',
  fields: { summary: 'Session store', description: paragraph('Short sessions.') },
};

/** The route table for a complete Ticket: the issue, its comments and its depth-1 linked issue. */
function ticketRoutes(request: RecordedRequest): Response | undefined {
  switch (pathOf(request)) {
    case '/rest/api/3/issue/PROJ-123':
      return json(issueBody);
    case '/rest/api/3/issue/PROJ-123/comment':
      return json(commentsBody);
    case '/rest/api/3/issue/PROJ-99':
      return json(linkedBody);
    default:
      return undefined;
  }
}

describe('Jira Ticket source', () => {
  it('lists Tickets with the JQL, Basic auth from the environment, and key and summary per Ticket', async () => {
    const { fetch, requests } = fakeJira((request) =>
      pathOf(request) === '/rest/api/3/search/jql'
        ? json({ issues: [{ key: 'PROJ-1', fields: { summary: 'First' } }], isLast: true })
        : undefined,
    );
    const source = createJiraSource({ env, fetch });

    expect(await source.listTickets('assignee = currentUser()')).toEqual(
      ok([{ key: 'PROJ-1', summary: 'First' }]),
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: `${BASE}/rest/api/3/search/jql`,
      method: 'POST',
      headers: { Authorization: expectedAuthorization },
    });
    expect(bodyOf(requests[0])).toMatchObject({
      jql: 'assignee = currentUser()',
    });
  });

  it('follows nextPageToken until Jira reports the last page', async () => {
    const { fetch, requests } = fakeJira((request) => {
      if (pathOf(request) !== '/rest/api/3/search/jql') return undefined;
      return bodyOf(request).nextPageToken === 'page-2'
        ? json({ issues: [{ key: 'PROJ-2', fields: { summary: 'Second' } }], isLast: true })
        : json({
            issues: [{ key: 'PROJ-1', fields: { summary: 'First' } }],
            nextPageToken: 'page-2',
          });
    });
    const source = createJiraSource({ env, fetch });

    expect(await source.listTickets('project = PROJ')).toEqual(
      ok([
        { key: 'PROJ-1', summary: 'First' },
        { key: 'PROJ-2', summary: 'Second' },
      ]),
    );
    expect(requests).toHaveLength(2);
  });

  it.each(['JIRA_BASE_URL', 'JIRA_EMAIL', 'JIRA_API_TOKEN'])(
    'fails with E_CREDENTIALS_MISSING naming %s and makes no request when it is absent',
    async (name) => {
      const { fetch, requests } = fakeJira(() => json({}));
      const source = createJiraSource({ env: { ...env, [name]: undefined }, fetch });

      expect(await source.listTickets('project = PROJ')).toMatchObject({
        ok: false,
        error: { code: 'E_CREDENTIALS_MISSING', message: expect.stringContaining(name) as string },
      });
      expect(await source.getTicket('PROJ-123')).toMatchObject({
        ok: false,
        error: { code: 'E_CREDENTIALS_MISSING' },
      });
      expect(requests).toHaveLength(0);
    },
  );

  it('returns the Ticket snapshot with comments, link and attachment metadata, linked issues and external URLs, fetching no external URL', async () => {
    const { fetch, requests } = fakeJira(ticketRoutes);
    const source = createJiraSource({ env, fetch });

    expect(await source.getTicket('PROJ-123')).toEqual(
      ok({
        key: 'PROJ-123',
        summary: 'Add login',
        description: 'Users sign in with email\nSpec',
        comments: [{ id: '10001', author: 'Ada', text: 'See the mock' }],
        links: [{ key: 'PROJ-99', type: 'blocks', direction: 'outward' }],
        attachments: [{ id: '20001', filename: 'mock.png', mime_type: 'image/png', size: 2048 }],
        linked_issues: [
          { key: 'PROJ-99', summary: 'Session store', description: 'Short sessions.' },
        ],
        external_urls: ['https://example.com/spec', 'https://example.com/mock'],
      }),
    );
    expect(requests.every((request) => new URL(request.url).host === 'example.atlassian.net')).toBe(
      true,
    );
  });

  it('returns E_REMOTE_FAILED with the HTTP status, and never the token, when Jira answers with an error', async () => {
    const { fetch } = fakeJira(() => json({ errorMessages: ['Unauthorized'] }, 401));
    const source = createJiraSource({ env, fetch });

    const result = await source.listTickets('project = PROJ');

    expect(result).toMatchObject({
      ok: false,
      error: { code: 'E_REMOTE_FAILED', message: expect.stringContaining('401') as string },
    });
    expect(JSON.stringify(result)).not.toContain('token-value-123');
  });

  it('returns E_REMOTE_FAILED when the network fails', async () => {
    const source = createJiraSource({
      env,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });

    expect(await source.getTicket('PROJ-123')).toMatchObject({
      ok: false,
      error: {
        code: 'E_REMOTE_FAILED',
        message: expect.stringContaining('could not be reached') as string,
      },
    });
  });

  it('returns E_REMOTE_FAILED for a body that is not JSON or does not match the expected shape', async () => {
    const notJson = createJiraSource({
      env,
      fetch: async () => new Response('<html>maintenance</html>', { status: 200 }),
    });
    const wrongShape = createJiraSource({
      env,
      fetch: fakeJira(() => json({ issues: [{ key: 'PROJ-1' }] })).fetch,
    });

    expect(await notJson.listTickets('project = PROJ')).toMatchObject({
      ok: false,
      error: { code: 'E_REMOTE_FAILED' },
    });
    expect(await wrongShape.listTickets('project = PROJ')).toMatchObject({
      ok: false,
      error: { code: 'E_REMOTE_FAILED' },
    });
  });

  it('rejects a malformed Ticket key with E_BAD_INPUT before any request', async () => {
    const { fetch, requests } = fakeJira(ticketRoutes);
    const source = createJiraSource({ env, fetch });

    expect(await source.getTicket('../PROJ-123')).toMatchObject({
      ok: false,
      error: { code: 'E_BAD_INPUT' },
    });
    expect(requests).toHaveLength(0);
  });

  it('converts Atlassian Document Format to plain text', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Hello ' },
            { type: 'mention', attrs: { id: 'u1', text: '@Ada' } },
            { type: 'text', text: '!' },
          ],
        },
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Line one' },
            { type: 'hardBreak' },
            { type: 'text', text: 'Line two' },
          ],
        },
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [paragraph('one')] },
            { type: 'listItem', content: [paragraph('two')] },
          ],
        },
        { type: 'codeBlock', content: [{ type: 'text', text: 'x = 1' }] },
      ],
    };

    expect(adfToText(doc)).toBe('Hello @Ada!\nLine one\nLine two\none\ntwo\nx = 1');
    expect(adfToText(null)).toBe('');
  });

  it('lists each http(s) link mark and card URL once, in order, and skips other schemes', () => {
    const doc = {
      type: 'doc',
      version: 1,
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: 'a',
              marks: [{ type: 'link', attrs: { href: 'https://example.com/a' } }],
            },
            {
              type: 'text',
              text: 'mail',
              marks: [{ type: 'link', attrs: { href: 'mailto:someone@example.com' } }],
            },
            { type: 'inlineCard', attrs: { url: 'https://example.com/a' } },
          ],
        },
        { type: 'blockCard', attrs: { url: 'https://example.com/b' } },
      ],
    };

    expect(adfUrls(doc)).toEqual(['https://example.com/a', 'https://example.com/b']);
  });

  it('is satisfied by a test double of the TicketSource interface, so another source can replace Jira', async () => {
    const double: TicketSource = {
      listTickets: async () => ok([{ key: 'FAKE-1', summary: 'Fake' }]),
      getTicket: async () => fail({ code: 'E_REMOTE_FAILED', message: 'offline' }),
    };

    expect(await double.listTickets('project = FAKE')).toEqual(
      ok([{ key: 'FAKE-1', summary: 'Fake' }]),
    );
    expect(await double.getTicket('FAKE-1')).toMatchObject({
      ok: false,
      error: { code: 'E_REMOTE_FAILED' },
    });
  });
});
