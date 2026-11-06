import type { Config } from './config.js';
import type { Fetch } from './gitlab.js';
import { sanitizer } from './privacy.js';
import type {
  Generation,
  PreparedReport,
  ProjectActivity,
  ReportInput,
} from './types.js';

export class OpenRouter {
  constructor(
    private readonly config: Config,
    private readonly fetcher: Fetch = globalThis.fetch,
  ) {}

  async generate(report: PreparedReport): Promise<Generation> {
    if (!report.input.projects.length) {
      return {
        text: 'За этот период активности в GitLab не нашлось.',
        promptTokens: 0,
        completionTokens: 0,
        cost: 0,
      };
    }
    if (!this.config.openrouterKey)
      throw new Error('Заполните OPENROUTER_API_KEY.');
    if (report.request.model !== this.config.model)
      throw new Error('Модель изменилась: создайте и одобрите новый preview.');
    const body = JSON.stringify(report.request);
    if (body.length > this.config.maxPayloadChars)
      throw new Error('Запрос превышает MAX_PAYLOAD_CHARS.');
    let response: Response;
    try {
      response = await this.fetcher(
        'https://openrouter.ai/api/v1/chat/completions',
        {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(90_000),
          headers: {
            Authorization: `Bearer ${this.config.openrouterKey}`,
            'Content-Type': 'application/json',
          },
          body,
        },
      );
    } catch {
      throw new Error(
        'OpenRouter: сетевой сбой. Автоповтора нет: запрос мог быть оплачен.',
      );
    }
    if (!response.ok)
      throw new Error(
        `OpenRouter: HTTP ${response.status}. Автоматического повтора нет.`,
      );
    let data: {
      error?: unknown;
      choices?: {
        finish_reason: string;
        message: { content: string | null };
      }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        cost?: number;
      };
    };
    try {
      data = (await response.json()) as typeof data;
    } catch {
      throw new Error('OpenRouter вернул некорректный JSON.');
    }
    const choice = data.choices?.[0];
    if (
      data.error ||
      !choice ||
      choice.finish_reason !== 'stop' ||
      !choice.message.content
    ) {
      throw new Error(
        'OpenRouter не вернул завершённый ответ. Повтор может стоить дополнительных денег.',
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(choice.message.content);
    } catch {
      throw new Error('Модель не вернула JSON требуемого формата.');
    }
    const clean = sanitizer([
      this.config.gitlabToken,
      this.config.openrouterKey,
      this.config.telegramToken,
    ]);
    const text = clean(renderResponse(parsed, report.input), 1_000_000);
    if (!text) throw new Error('Модель вернула пустой отчёт.');
    if (text.length > 4_096)
      throw new Error(
        'Отчёт длиннее лимита Telegram; текст не обрезан и не отправлен.',
      );
    return {
      text,
      promptTokens: finite(data.usage?.prompt_tokens),
      completionTokens: finite(data.usage?.completion_tokens),
      cost: finite(data.usage?.cost),
    };
  }
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Некорректная структура ответа модели.');
  return value as Record<string, unknown>;
}

export function renderResponse(value: unknown, input: ReportInput): string {
  const data = record(value);
  if (input.period.kind === 'monthly') {
    if (!Array.isArray(data.weights))
      throw new Error('В месячном ответе нет weights.');
    const weights = data.weights.map((item) => {
      const row = record(item);
      if (
        typeof row.projectId !== 'number' ||
        !Number.isSafeInteger(row.projectId) ||
        typeof row.weight !== 'number' ||
        !Number.isFinite(row.weight) ||
        row.weight <= 0 ||
        row.weight > 1_000
      ) {
        throw new Error('Модель вернула некорректный вес проекта.');
      }
      return { projectId: row.projectId, weight: row.weight };
    });
    return percentages(weights, input.projects)
      .map((row) => `${row.name} — ${row.percent}%`)
      .join('\n');
  }
  if (!Array.isArray(data.items) || data.items.length < 1)
    throw new Error('Ежедневный ответ должен содержать хотя бы один пункт.');
  const sourceIds = new Set(
    input.projects.flatMap((project) => project.items.map((item) => item.id)),
  );
  return data.items
    .map((entry) => {
      const item = record(entry);
      if (
        typeof item.text !== 'string' ||
        !item.text.trim() ||
        item.text.length > 450 ||
        !Array.isArray(item.sourceIds) ||
        !item.sourceIds.length ||
        item.sourceIds.some(
          (id) => typeof id !== 'string' || !sourceIds.has(id),
        )
      ) {
        throw new Error(
          'Пункт сводки не соответствует формату или ссылается на неизвестные факты.',
        );
      }
      return `• ${item.text.replace(/\s+/g, ' ').trim()}`;
    })
    .join('\n');
}

export function percentages(
  weights: { projectId: number; weight: number }[],
  projects: Pick<ProjectActivity, 'id' | 'name'>[],
): { id: number; name: string; percent: number }[] {
  const ids = new Set(projects.map((project) => project.id));
  if (
    !projects.length ||
    weights.length !== projects.length ||
    new Set(weights.map((row) => row.projectId)).size !== ids.size ||
    weights.some(
      (row) =>
        !ids.has(row.projectId) ||
        !Number.isFinite(row.weight) ||
        row.weight <= 0 ||
        row.weight > 1_000,
    )
  ) {
    throw new Error(
      'Месячный ответ должен содержать каждый активный проект ровно один раз.',
    );
  }
  const total = weights.reduce((sum, row) => sum + row.weight, 0);
  const rows = weights.map((row) => {
    const exact = (row.weight / total) * 100;
    return {
      id: row.projectId,
      name: projects.find((project) => project.id === row.projectId)!.name,
      percent: Math.floor(exact),
      remainder: exact - Math.floor(exact),
    };
  });
  rows.sort((a, b) => b.remainder - a.remainder || a.id - b.id);
  const left = 100 - rows.reduce((sum, row) => sum + row.percent, 0);
  for (let index = 0; index < left; index++) rows[index]!.percent++;
  return rows
    .sort((a, b) => b.percent - a.percent || a.id - b.id)
    .map(({ id, name, percent }) => ({ id, name, percent }));
}
