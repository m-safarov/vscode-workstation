'use strict';

const { tr } = require('./text');

// An error meant for the user: a short text, optional git output and an
// optional follow-up button (action) the webview shows next to it.
class PanelError extends Error {
  constructor(text, options = {}) {
    super(text);
    this.name = 'PanelError';
    this.details = options.details || '';
    this.action = options.action || null;
  }
}

const RULES = [
  {
    test: /GH007|push declined due to email privacy/i,
    text: () => tr(
      'GitHub отклонил push: в commits указана твоя личная почта.',
      'GitHub rejected the push: the commits contain your private email.',
    ),
    action: 'fixAuthor',
  },
  {
    test: /non-fast-forward|\(fetch first\)|remote contains work that you do not/i,
    text: () => tr(
      'В GitHub есть новые commits этой ветки. Сначала нажми Pull, затем повтори Push.',
      'GitHub has newer commits on this branch. Click Pull first, then Push again.',
    ),
    action: 'syncBranch',
  },
  {
    test: /Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey\)|returned error: 40[13]/i,
    text: () => tr(
      'GitHub не принял вход. Нажми «Войти в GitHub», чтобы открыть GitHub CLI.',
      'GitHub rejected authentication. Click "Sign in to GitHub" to open GitHub CLI.',
    ),
    action: 'signIn',
  },
  {
    test: /would be overwritten|Please commit your changes or stash them/i,
    text: () => tr(
      'Мешают несохранённые изменения. Сделай Commit или используй «Stash и Pull».',
      'Uncommitted changes are in the way. Commit them first or use "Stash & Pull".',
    ),
  },
  {
    test: /index\.lock|HEAD\.lock|Unable to create '.*\.lock': File exists/i,
    text: () => tr(
      'Другой процесс Git занял репозиторий (.git/index.lock). Подожди 2 сек и повтори, либо удали зависший файл .git/index.lock.',
      'Another Git process locked the repository (.git/index.lock). Wait 2 s and retry, or delete the stale .git/index.lock file.',
    ),
  },
  {
    test: /couldn't find remote ref|remote ref does not exist|does not exist on remote/i,
    text: () => tr(
      'Эта ветка удалена или переименована в GitHub. Нажми «Обновить из GitHub» (↻).',
      'That branch was deleted or renamed on GitHub. Click "Update from GitHub" (↻).',
    ),
    action: 'fetch',
  },
  {
    test: /Could not resolve host|Connection (timed out|refused)|Failed to connect/i,
    text: () => tr(
      'Нет связи с GitHub. Проверь интернет/VPN и нажми «Обновить из GitHub».',
      'Cannot reach GitHub. Check your internet/VPN and click "Update from GitHub".',
    ),
    action: 'fetch',
  },
];

function explainError(error) {
  if (error instanceof PanelError) return { text: error.message, details: error.details, action: error.action };
  const output = String(error?.stderr || error?.message || error || '').trim();
  if (error?.timedOut) {
    return { text: tr('Git не ответил вовремя. Проверь интернет и повтори.', 'Git did not answer in time. Check the connection and retry.'), details: output, action: null };
  }
  if (error?.cwdMissing) {
    return { text: tr('Папка проекта не найдена или была перемещена. Открой папку заново.', 'The project folder was not found or was moved. Reopen the folder.'), details: output, action: null };
  }
  if (error?.notFound) {
    return { text: tr('Git не найден. Установи Git for Windows.', 'Git was not found. Install Git for Windows.'), details: output, action: null };
  }
  const rule = RULES.find(item => item.test.test(output));
  if (rule) return { text: rule.text(), details: output, action: rule.action || null };
  return { text: output || tr('Git завершился с ошибкой.', 'Git failed.'), details: '', action: null };
}

module.exports = { PanelError, explainError };
