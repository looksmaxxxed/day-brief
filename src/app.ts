import type { Config } from './config.js';
import { Gitlab, type Fetch } from './gitlab.js';
import { OpenRouter } from './openrouter.js';
import { duePeriods } from './periods.js';
import { hash, policyHash, safeInput, selectionHash } from './privacy.js';
import { modelRequest } from './prompts.js';
import { Store } from './store.js';
import { Telegram, TelegramRejected } from './telegram.js';
import type { Generation, Period, PreparedReport } from './types.js';

export class App {
  readonly gitlab: Gitlab;
  private readonly model: OpenRouter;
  private readonly telegram: Telegram;

  constructor(
    private readonly config: Config,
    readonly store: Store,
    fetcher: Fetch = globalThis.fetch,
  ) {
    this.gitlab = new Gitlab(config, fetcher);
    this.model = new OpenRouter(config, fetcher);
    this.telegram = new Telegram(config, fetcher);
  }

  async preview(period: Period): Promise<PreparedReport> {
    const { input: raw, scope } = await this.gitlab.collect(period);
    const input = safeInput(raw, this.config);
    const request = modelRequest(input, this.config.model);
    if (JSON.stringify(request).length > this.config.maxPayloadChars) {
      throw new Error(
        'Preview превышает MAX_PAYLOAD_CHARS: данные не сохранены и модели не отправлены. Проверьте объём данных и осознанно измените лимит.',
      );
    }
    const report: PreparedReport = {
      id: period.id,
      input,
      request,
      requestHash: hash(request),
      policyHash: policyHash(scope, request),
      selectionHash: selectionHash(this.config),
    };
    this.store.save(report);
    return report;
  }

  async generate(id: string): Promise<Generation> {
    const report = this.store.required(id);
    if (report.generation) return report.generation;
    if (report.status !== 'prepared')
      throw new Error(
        `Отчёт имеет статус ${report.status}. Автоповтор генерации запрещён; проверьте status.`,
      );
    if (
      report.selectionHash !== selectionHash(this.config) ||
      hash(modelRequest(report.input, this.config.model)) !==
        report.requestHash ||
      hash(report.request) !== report.requestHash
    ) {
      throw new Error(
        'Настройки/политика/данные изменились. Обновите preview и одобрите его заново.',
      );
    }
    if (report.input.projects.length) this.store.assertApproved(report);
    this.store.claim(id, 'prepared', 'generating');
    try {
      const generation = await this.model.generate(report);
      this.store.generated(id, generation, report.input.projects.length > 0);
      return generation;
    } catch (error) {
      this.store.claim(id, 'generating', 'generation_failed');
      throw error;
    }
  }

  async send(id: string): Promise<string> {
    const report = this.store.required(id);
    if (report.status === 'sent') return 'Уже отправлен; повтор пропущен.';
    this.telegram.checkEnabled();
    if (report.status !== 'generated' || !report.generation)
      throw new Error(
        `Отправка запрещена в состоянии ${report.status}. Проверьте status.`,
      );
    this.store.claim(id, 'generated', 'sending');
    try {
      const messageId = await this.telegram.send(report.generation.text);
      this.store.sent(id, messageId);
      return `Отправлен ${id}.`;
    } catch (error) {
      this.store.claim(
        id,
        'sending',
        error instanceof TelegramRejected ? 'generated' : 'uncertain',
      );
      throw error;
    }
  }

  async run(now = new Date()): Promise<string[]> {
    const periods = duePeriods(now);
    if (!periods.length) return ['Сейчас нет запланированных отчётов.'];
    this.telegram.checkEnabled();
    const messages: string[] = [];
    const errors: string[] = [];
    for (const period of periods) {
      try {
        if (this.store.get(period.id)?.status === 'sent') {
          messages.push(`${period.id}: уже отправлен.`);
          continue;
        }
        if (!this.store.get(period.id)) await this.preview(period);
        await this.generate(period.id);
        messages.push(await this.send(period.id));
      } catch (error) {
        errors.push(
          `${period.id}: ${error instanceof Error ? error.message : 'неизвестная ошибка'}`,
        );
      }
    }
    if (errors.length) throw new Error([...messages, ...errors].join('\n'));
    return messages;
  }
}
