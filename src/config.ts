import { resolve } from 'node:path';

export interface Config {
  gitlabUrl: string;
  gitlabToken: string;
  openrouterKey: string;
  model: string;
  telegramToken: string;
  chatId: string;
  sendEnabled: boolean;
  dataDir: string;
  maxPayloadChars: number;
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const gitlabUrl = (env.GITLAB_URL ?? '').trim().replace(/\/+$/, '');
  if (gitlabUrl) {
    let url: URL;
    try {
      url = new URL(gitlabUrl);
    } catch {
      throw new Error('GITLAB_URL должен быть корректным HTTPS-адресом.');
    }
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error('GITLAB_URL: нужен HTTPS без credentials, query и hash.');
    }
  }
  const maxPayloadChars = Number(env.MAX_PAYLOAD_CHARS ?? 200_000);
  if (!Number.isSafeInteger(maxPayloadChars) || maxPayloadChars < 1_000) {
    throw new Error(
      'MAX_PAYLOAD_CHARS должен быть целым числом не меньше 1000.',
    );
  }
  const sendFlag = env.TELEGRAM_SEND_ENABLED ?? 'false';
  if (sendFlag !== 'true' && sendFlag !== 'false') {
    throw new Error('TELEGRAM_SEND_ENABLED: допустимы только true или false.');
  }
  const chatId = (env.TELEGRAM_CHAT_ID ?? '').trim();
  if (chatId && !/^[1-9]\d*$/.test(chatId)) {
    throw new Error('TELEGRAM_CHAT_ID должен быть ID личного чата (> 0).');
  }
  return {
    gitlabUrl,
    gitlabToken: env.GITLAB_TOKEN?.trim() ?? '',
    openrouterKey: env.OPENROUTER_API_KEY?.trim() ?? '',
    model: env.OPENROUTER_MODEL?.trim() || 'google/gemini-3.1-flash-lite',
    telegramToken: env.TELEGRAM_BOT_TOKEN?.trim() ?? '',
    chatId,
    sendEnabled: sendFlag === 'true',
    dataDir: resolve(env.DATA_DIR || './data'),
    maxPayloadChars,
  };
}

export function requireGitlab(config: Config): void {
  if (!config.gitlabUrl || !config.gitlabToken) {
    throw new Error('Заполните GITLAB_URL и GITLAB_TOKEN в локальном .env.');
  }
}
