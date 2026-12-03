#!/usr/bin/env node
// Zero-Docker, zero-dependency GitHub MCP server for Antigravity Workstation.
// Reads the OAuth token strictly at runtime from Windows Credential Manager
// via official GitHub CLI (`gh auth token -h github.com`) or GITHUB_TOKEN/GH_TOKEN.
// Never stores plaintext tokens on disk and never prints credentials.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER_NAME = 'workstation-github-mcp';
const SERVER_VERSION = '1.0.0';
const API_BASE = 'https://api.github.com';
const TOKEN_TTL_MS = 60_000;
const SLUG_PART = /^[A-Za-z0-9._-]+$/;
const SECRET_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/gi;

export function redactSecrets(text) {
  return String(text || '').replace(SECRET_PATTERN, '[REDACTED]');
}

export function validateSlugPart(value, label) {
  const s = String(value || '').trim();
  if (!s || s === '.' || s === '..' || s.includes('..') || !SLUG_PART.test(s)) {
    throw new Error(`Invalid ${label}: expected letters, numbers, '.', '_' or '-'`);
  }
  return s;
}

export function formatNoreplyEmail(id, login) {
  const numId = String(id || '').trim();
  const cleanLogin = String(login || '').trim();
  if (!/^\d+$/.test(numId) || !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(cleanLogin)) return '';
  return `${numId}+${cleanLogin}@users.noreply.github.com`;
}

export function findGitHubCli(env = process.env, exists = fs.existsSync) {
  const candidates = [];
  if (env.GH_PATH) candidates.push(env.GH_PATH);
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(pf, 'GitHub CLI', 'gh.exe'),
      path.join(pf86, 'GitHub CLI', 'gh.exe'),
      path.join(localApp, 'Programs', 'GitHub CLI', 'gh.exe'),
    );
  }
  for (const candidate of candidates) {
    if (candidate && exists(candidate)) return candidate;
  }
  return process.platform === 'win32' ? 'gh.exe' : 'gh';
}

export function createTokenResolver(options = {}) {
  const env = options.env || process.env;
  const runExec = options.execFileSync || execFileSync;
  const exists = options.existsSync || fs.existsSync;
  let cached = null;
  let cachedAt = 0;

  return function resolveToken(force = false) {
    const envToken = (env.GITHUB_TOKEN || env.GH_TOKEN || '').trim();
    if (envToken) return { token: envToken, source: 'env' };
    if (!force && cached && (Date.now() - cachedAt) < TOKEN_TTL_MS) return cached;
    try {
      const gh = findGitHubCli(env, exists);
      const token = String(runExec(gh, ['auth', 'token', '-h', 'github.com'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 8000,
      }) || '').trim();
      if (token) {
        cached = { token, source: 'gh-keyring' };
        cachedAt = Date.now();
        return cached;
      }
    } catch {
      // GitHub CLI not installed or not signed in yet.
    }
    return { token: '', source: 'none' };
  };
}

export const TOOLS = [
  {
    name: 'auth_status',
    description: 'Check connected GitHub account, noreply commit email, and auth source (Windows Credential Manager / env).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'list_repositories',
    description: 'List repositories for the authenticated GitHub user, sorted by last updated.',
    inputSchema: {
      type: 'object',
      properties: {
        per_page: { type: 'number', description: 'Max repositories to return (1-50, default 20).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_repository',
    description: 'Get metadata for a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner or organization.' },
        repo: { type: 'string', description: 'Repository name.' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_repository',
    description: 'Create a new repository in the authenticated user account.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Repository name.' },
        description: { type: 'string', description: 'Short repository description.' },
        private: { type: 'boolean', description: 'Create as private repository (default true).' },
        auto_init: { type: 'boolean', description: 'Initialize with README (default false).' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_branches',
    description: 'List branches in a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        per_page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_commits',
    description: 'List recent commits on a branch in a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        sha: { type: 'string', description: 'Optional branch name or commit SHA.' },
        per_page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_file_contents',
    description: 'Read a text file from a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        path: { type: 'string', description: 'Path inside repository.' },
        ref: { type: 'string', description: 'Optional branch, tag, or commit SHA.' },
      },
      required: ['owner', 'repo', 'path'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_issues',
    description: 'List issues in a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        per_page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_issue',
    description: 'Create an issue in a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
      },
      required: ['owner', 'repo', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_pull_requests',
    description: 'List pull requests in a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        state: { type: 'string', enum: ['open', 'closed', 'all'] },
        per_page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'create_pull_request',
    description: 'Create a pull request in a GitHub repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        title: { type: 'string' },
        head: { type: 'string' },
        base: { type: 'string' },
        body: { type: 'string' },
        draft: { type: 'boolean' },
      },
      required: ['owner', 'repo', 'title', 'head', 'base'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_workflow_runs',
    description: 'List recent GitHub Actions workflow runs for a repository.',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string' },
        repo: { type: 'string' },
        per_page: { type: 'number' },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
];

function clampPerPage(value, fallback = 20, max = 50) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}

export function createServerHandlers(options = {}) {
  const resolveToken = options.resolveToken || createTokenResolver(options);
  const fetchImpl = options.fetch || globalThis.fetch;
  const apiBase = (options.apiBase || API_BASE).replace(/\/+$/, '');

  async function githubRequest(endpoint, { method = 'GET', body = null, requireAuth = true } = {}) {
    const auth = resolveToken(false);
    if (requireAuth && !auth.token) {
      throw new Error('GitHub is not connected yet. Run `gh auth login -h github.com -p https -w` (or rerun Workstation setup) to connect once via browser.');
    }
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `${SERVER_NAME}/${SERVER_VERSION}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
    if (body !== null) headers['Content-Type'] = 'application/json';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetchImpl(`${apiBase}${endpoint}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }
      if (!response.ok) {
        const msg = (data && typeof data === 'object' && data.message) ? data.message : `HTTP ${response.status}`;
        throw new Error(redactSecrets(`GitHub API error (${response.status}): ${msg}`));
      }
      return { data, headers: response.headers, authSource: auth.source };
    } finally {
      clearTimeout(timer);
    }
  }

  async function callTool(name, args = {}) {
    if (name === 'auth_status') {
      const auth = resolveToken(true);
      if (!auth.token) {
        return {
          authenticated: false,
          source: 'none',
          connectCommand: 'gh auth login -h github.com -p https -w -s "repo,workflow,read:user,user:email"',
          message: 'Not signed in to GitHub yet. Connect once via official browser OAuth; token is kept in Windows Credential Manager.',
        };
      }
      const { data, headers } = await githubRequest('/user');
      return {
        authenticated: true,
        source: auth.source,
        login: data.login,
        id: data.id,
        name: data.name || data.login,
        noreplyEmail: formatNoreplyEmail(data.id, data.login),
        scopes: headers?.get?.('x-oauth-scopes') || '',
      };
    }

    if (name === 'list_repositories') {
      const perPage = clampPerPage(args.per_page, 20, 50);
      const { data } = await githubRequest(`/user/repos?sort=updated&per_page=${perPage}`);
      return (Array.isArray(data) ? data : []).map(r => ({
        full_name: r.full_name,
        private: Boolean(r.private),
        default_branch: r.default_branch,
        html_url: r.html_url,
        updated_at: r.updated_at,
      }));
    }

    if (name === 'get_repository') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
      return {
        full_name: data.full_name,
        description: data.description || '',
        private: Boolean(data.private),
        default_branch: data.default_branch,
        html_url: data.html_url,
        clone_url: data.clone_url,
      };
    }

    if (name === 'create_repository') {
      const repoName = validateSlugPart(args.name, 'name');
      const { data } = await githubRequest('/user/repos', {
        method: 'POST',
        body: {
          name: repoName,
          description: typeof args.description === 'string' ? args.description : '',
          private: args.private !== false,
          auto_init: Boolean(args.auto_init),
        },
      });
      return {
        full_name: data.full_name,
        private: Boolean(data.private),
        html_url: data.html_url,
        clone_url: data.clone_url,
      };
    }

    if (name === 'list_branches') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const perPage = clampPerPage(args.per_page, 30, 100);
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=${perPage}`);
      return (Array.isArray(data) ? data : []).map(b => ({ name: b.name, sha: b.commit?.sha || '', protected: Boolean(b.protected) }));
    }

    if (name === 'list_commits') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const perPage = clampPerPage(args.per_page, 15, 50);
      const shaParam = args.sha ? `&sha=${encodeURIComponent(String(args.sha))}` : '';
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?per_page=${perPage}${shaParam}`);
      return (Array.isArray(data) ? data : []).map(c => ({
        sha: String(c.sha || '').slice(0, 7),
        message: String(c.commit?.message || '').split('\n')[0],
        author: c.author?.login || c.commit?.author?.name || '',
        date: c.commit?.author?.date || '',
      }));
    }

    if (name === 'get_file_contents') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const cleanPath = String(args.path || '').replace(/^\/+/, '');
      if (!cleanPath || cleanPath.includes('..')) throw new Error('Invalid file path');
      const refParam = args.ref ? `?ref=${encodeURIComponent(String(args.ref))}` : '';
      const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}${refParam}`);
      const content = data?.encoding === 'base64' && typeof data.content === 'string'
        ? Buffer.from(data.content.replace(/\s+/g, ''), 'base64').toString('utf8')
        : '';
      return { path: data.path, sha: data.sha, size: data.size, content };
    }

    if (name === 'list_issues') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const state = ['open', 'closed', 'all'].includes(args.state) ? args.state : 'open';
      const perPage = clampPerPage(args.per_page, 20, 50);
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=${state}&per_page=${perPage}`);
      return (Array.isArray(data) ? data : []).filter(i => !i.pull_request).map(i => ({
        number: i.number,
        title: i.title,
        state: i.state,
        author: i.user?.login || '',
        html_url: i.html_url,
      }));
    }

    if (name === 'create_issue') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const title = String(args.title || '').trim();
      if (!title) throw new Error('Issue title is required');
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`, {
        method: 'POST',
        body: { title, body: typeof args.body === 'string' ? args.body : '' },
      });
      return { number: data.number, title: data.title, html_url: data.html_url };
    }

    if (name === 'list_pull_requests') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const state = ['open', 'closed', 'all'].includes(args.state) ? args.state : 'open';
      const perPage = clampPerPage(args.per_page, 20, 50);
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=${state}&per_page=${perPage}`);
      return (Array.isArray(data) ? data : []).map(pr => ({
        number: pr.number,
        title: pr.title,
        state: pr.state,
        head: pr.head?.ref || '',
        base: pr.base?.ref || '',
        html_url: pr.html_url,
      }));
    }

    if (name === 'create_pull_request') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const title = String(args.title || '').trim();
      const head = String(args.head || '').trim();
      const base = String(args.base || '').trim();
      if (!title || !head || !base) throw new Error('title, head, and base are required');
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`, {
        method: 'POST',
        body: { title, head, base, body: typeof args.body === 'string' ? args.body : '', draft: Boolean(args.draft) },
      });
      return { number: data.number, title: data.title, html_url: data.html_url };
    }

    if (name === 'list_workflow_runs') {
      const owner = validateSlugPart(args.owner, 'owner');
      const repo = validateSlugPart(args.repo, 'repo');
      const perPage = clampPerPage(args.per_page, 10, 30);
      const { data } = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/runs?per_page=${perPage}`);
      return (Array.isArray(data?.workflow_runs) ? data.workflow_runs : []).map(run => ({
        id: run.id,
        name: run.name,
        status: run.status,
        conclusion: run.conclusion,
        head_sha: String(run.head_sha || '').slice(0, 7),
        html_url: run.html_url,
      }));
    }

    throw new Error(`Unknown tool: ${name}`);
  }

  async function handleRequest(message) {
    if (!message || typeof message !== 'object') return null;
    const { id, method, params } = message;
    if (method === 'notifications/initialized' || id === undefined) return null;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }

    if (method === 'tools/call') {
      try {
        const output = await callTool(params?.name, params?.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          },
        };
      } catch (error) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: redactSecrets(error?.message || String(error)) }],
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }

  return { handleRequest, callTool };
}

function startStdioServer() {
  const { handleRequest } = createServerHandlers();
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n');
        continue;
      }
      Promise.resolve(handleRequest(parsed)).then(reply => {
        if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
      }).catch(error => {
        if (parsed && parsed.id !== undefined) {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: redactSecrets(error?.message || String(error)) },
          }) + '\n');
        }
      });
    }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) startStdioServer();
