import type { Config } from './config.js';
import type { Fetch } from './gitlab.js';

export class TelegramRejected extends Error {}

export class Telegram {
  constructor(
    private readonly config: Config,
    private readonly fetcher: Fetch = globalThis.fetch,
  ) {}

  checkEnabled(): void {
    if (!this.config.sendEnabled)
      throw new Error(
        'Отправка выключена: после настройки задайте TELEGRAM_SEND_ENABLED=true.',
      );
    if (!this.config.telegramToken || !this.config.chatId)
      throw new Error('Заполните TELEGRAM_BOT_TOKEN и TELEGRAM_CHAT_ID.');
  }

  async privateChats(): Promise<{ id: number }[]> {
    if (!this.config.telegramToken)
      throw new Error(
        'Заполните TELEGRAM_BOT_TOKEN и отправьте своему боту /start.',
      );
    let response: Response;
    try {
      response = await this.fetcher(
        `https://api.telegram.org/bot${this.config.telegramToken}/getUpdates?timeout=0`,
        {
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
        },
      );
    } catch {
      throw new Error('Telegram: не удалось прочитать getUpdates.');
    }
    const data = (await response.json()) as {
      ok?: boolean;
      result?: { message?: { chat: { id: number; type: string } } }[];
    };
    if (!response.ok || !data.ok || !Array.isArray(data.result))
      throw new Error(
        'Telegram: не удалось получить chat ID. Проверьте token и отсутствие webhook у этого нового бота.',
      );
    return [
      ...new Set(
        data.result
          .filter((update) => update.message?.chat.type === 'private')
          .map((update) => update.message!.chat.id),
      ),
    ].map((id) => ({ id }));
  }

  async send(text: string): Promise<number> {
    this.checkEnabled();
    if (!text.trim() || text.length > 4_096)
      throw new TelegramRejected(
        'Сообщение пустое или длиннее лимита Telegram.',
      );
    let response: Response;
    try {
      response = await this.fetcher(
        `https://api.telegram.org/bot${this.config.telegramToken}/sendMessage`,
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(30_000),
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: this.config.chatId,
            text,
            link_preview_options: { is_disabled: true },
          }),
        },
      );
    } catch {
      // URL содержит токен: исходную сетевую ошибку намеренно не пробрасываем.
      throw new Error(
        'Telegram: результат отправки неизвестен после сетевого сбоя. Сначала проверьте чат.',
      );
    }
    let data: { ok?: boolean; result?: { message_id: number } };
    try {
      data = (await response.json()) as typeof data;
    } catch {
      throw new Error(
        'Telegram: некорректный ответ, результат отправки неизвестен. Проверьте чат.',
      );
    }
    if (data.ok === false)
      throw new TelegramRejected(
        `Telegram отклонил отправку (HTTP ${response.status}). Проверьте chat ID, /start и права бота.`,
      );
    if (
      !response.ok ||
      data.ok !== true ||
      !Number.isSafeInteger(data.result?.message_id)
    )
      throw new Error(
        'Telegram: нет подтверждения отправки. Проверьте чат перед повтором.',
      );
    return data.result!.message_id;
  }
}
