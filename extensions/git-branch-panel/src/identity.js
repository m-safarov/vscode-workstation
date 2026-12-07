'use strict';

// Use the signed-in GitHub CLI account and its GitHub-provided private address.
// Save the Git author in the repository so local work can continue offline.
const fs = require('fs');
const { runGit } = require('./git-runner');
const { parseGitHubRemote } = require('./git-state');

const MEMORY_KEY = 'workstationGithubPanel.repositoryAuthors';
const MAX_REMEMBERED_REPOS = 100;
// Before 1.9.3 the owner's public profile became the author of every clone
// and was remembered under this key, also on a collaborator's computer.
const LEGACY_MEMORY_KEY = 'workstationGithubPanel.repositoryIdentities';

// GitHub's private addresses: 12345+login@… and, for accounts from before
// 2017, login@…. Each one belongs to exactly one GitHub account.
const GITHUB_NOREPLY = /^(?:\d+\+)?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?@users\.noreply\.github\.com$/i;

const sameLogin = (left, right) => String(left || '').toLowerCase() === String(right || '').toLowerCase();

function noreplyEmail(id, login) {
  return `${id}+${login}@users.noreply.github.com`;
}

// True for an address that always shows its GitHub account on a commit. Any
// other address shows the account only if its owner added it on GitHub.
function isGitHubEmail(email) {
  return GITHUB_NOREPLY.test(String(email || '').trim());
}

function identityFromSession(session) {
  const login = String(session?.account?.label || '');
  const id = String(session?.account?.id || '');
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(login) || !/^\d+$/.test(id)) return null;
  const name = String(session?.account?.name || '').replace(/[<>\r\n]/g, ' ').trim() || login;
  const avatar = session.account.avatarUrl;
  let trustedAvatar = false;
  if (typeof avatar === 'string' && avatar) {
    try {
      const parsed = new URL(avatar);
      trustedAvatar = parsed.protocol === 'https:' && parsed.hostname === 'avatars.githubusercontent.com' &&
        !parsed.port && !parsed.username && !parsed.password && parsed.pathname === '/u/' + id;
    } catch {}
  }
  return { login, id, name, email: noreplyEmail(id, login), ...(trustedAvatar ? { avatarUrl: avatar } : {}) };
}

function gitAuthorEnv(identity) {
  if (!identity) return undefined;
  return { GIT_AUTHOR_NAME: identity.name, GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name, GIT_COMMITTER_EMAIL: identity.email };
}

// The identity plain `git commit` would use: local config first, then global.
async function hasGitIdentity(cwd) {
  const { name, email } = await readGitIdentity(cwd);
  return Boolean(name) && Boolean(email);
}

// The name and address plain `git commit` would use; '' for what is not set.
async function readGitIdentity(cwd) {
  const read = key => runGit(['config', '--get', key], cwd).catch(() => '');
  const [name, email] = await Promise.all([read('user.name'), read('user.email')]);
  return { name, email };
}

async function readLocalIdentity(cwd) {
  const read = key => runGit(['config', '--local', '--get', key], cwd).catch(() => '');
  const [name, email] = await Promise.all([read('user.name'), read('user.email')]);
  return { name, email };
}

// Returns true when the repository config had to be changed.
async function writeLocalIdentity(cwd, identity) {
  const current = await readLocalIdentity(cwd);
  if (current.name === identity.name && current.email === identity.email) return false;
  await runGit(['config', '--local', 'user.name', identity.name], cwd);
  await runGit(['config', '--local', 'user.email', identity.email], cwd);
  return true;
}

// Finds the person who commits in a repository root and remembers them
// together with the owner of its origin for offline local work.
class RepositoryIdentities {
  constructor(authentication, memory) {
    this.authentication = authentication;
    this.memory = memory;
    this.guessCleanups = new Map();
  }

  forgetSession() {
    this.authentication.invalidate?.();
  }

  async currentAccount(options) {
    return identityFromSession(await this.authentication.getSession(options));
  }

  async token() {
    return (await this.authentication.getSession({ fresh: true }))?.accessToken || null;
  }

  remembered(root, owner) {
    const saved = this.memory?.get(MEMORY_KEY, {}) || {};
    const entry = saved[root];
    if (!entry || !sameLogin(entry.owner, owner)) return null;
    return identityFromSession({ account: { label: entry.login, id: entry.id, name: entry.name } });
  }

  async remember(root, owner, identity) {
    const saved = { ...this.memory?.get(MEMORY_KEY, {}) };
    const entry = saved[root];
    if (entry?.login === identity.login && entry?.id === identity.id && entry?.owner === owner && entry?.name === identity.name) return;
    delete saved[root];
    saved[root] = { login: identity.login, id: identity.id, name: identity.name, owner };
    const keys = Object.keys(saved);
    if (keys.length > MAX_REMEMBERED_REPOS) {
      const candidates = keys.filter(oldRoot => oldRoot !== root);
      const existsFlags = await Promise.all(
        candidates.map(oldRoot => fs.promises.access(oldRoot).then(() => true, () => false)),
      );
      for (let i = 0; i < candidates.length; i++) {
        if (Object.keys(saved).length <= MAX_REMEMBERED_REPOS) break;
        if (!existsFlags[i]) delete saved[candidates[i]];
      }
      for (const oldRoot of Object.keys(saved)) {
        if (Object.keys(saved).length <= MAX_REMEMBERED_REPOS) break;
        if (oldRoot !== root) delete saved[oldRoot];
      }
    }
    await this.memory?.update(MEMORY_KEY, saved);
  }

  // The author for a repository on github.com, or null when git's own
  // identity stays in use. source: 'owner' when the person owns the
  // repository, 'account' for anyone else signed in (a collaborator or a
  // member of the organisation).
  async forRepository(root, remote, options) {
    const owner = parseGitHubRemote(remote)?.owner;
    if (!owner) return null;
    let person = null;
    let lookupError = null;
    try {
      person = await this.currentAccount(options);
    } catch (error) {
      lookupError = error;
    }
    if (!person) {
      const authState = this.authentication?.authState;
      if (authState === 'signed-out' || authState === 'unauthorized') return null;
      const saved = this.remembered(root, owner);
      if (authState === 'offline') {
        const activeUser = this.authentication?.activeCliUser || '';
        if (saved && (!activeUser || sameLogin(activeUser, saved.login))) {
          person = saved;
        } else {
          throw lookupError;
        }
      } else if (lookupError) {
        throw lookupError;
      } else {
        // Legacy/plain authentication providers without authState.
        person = saved;
      }
    }
    if (!person) return null;
    await this.remember(root, owner, person);
    return { ...person, source: sameLogin(person.login, owner) ? 'owner' : 'account' };
  }

  // Removes the owner identity that an earlier version wrote into this
  // repository's config by guessing, so the owner is not the author of
  // someone else's commits. Only that exact identity is removed; any other
  // local identity stays. Calls for one repository that overlap (activation,
  // refresh and a commit) share one run. Resolves true when the repository
  // config changed.
  removeOwnerGuess(cwd, root, remote) {
    if (!this.guessCleanups.has(root)) {
      this.guessCleanups.set(root, this.cleanOwnerGuess(cwd, root, remote).finally(() => this.guessCleanups.delete(root)));
    }
    return this.guessCleanups.get(root);
  }

  async cleanOwnerGuess(cwd, root, remote) {
    const entry = this.memory?.get(LEGACY_MEMORY_KEY, {})?.[root];
    if (!entry) return false;
    const owner = parseGitHubRemote(remote)?.owner;
    const guess = owner && sameLogin(entry.owner, owner) && sameLogin(entry.login, owner)
      ? identityFromSession({ account: { label: entry.login, id: entry.id } })
      : null;
    const local = guess ? await readLocalIdentity(cwd) : null;
    const guessed = Boolean(guess) && local.name === guess.name && local.email === guess.email;
    if (guessed) {
      await runGit(['config', '--local', '--unset', 'user.name'], cwd);
      await runGit(['config', '--local', '--unset', 'user.email'], cwd);
    }
    // The entry goes only after the config is clean, so a failed run is retried.
    const rest = { ...this.memory?.get(LEGACY_MEMORY_KEY, {}) };
    delete rest[root];
    await this.memory?.update(LEGACY_MEMORY_KEY, rest);
    return guessed;
  }
}

module.exports = {
  identityFromSession,
  gitAuthorEnv,
  isGitHubEmail,
  writeLocalIdentity,
  hasGitIdentity,
  readGitIdentity,
  RepositoryIdentities,
};
