import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hash } from './privacy.js';
import type {
  Generation,
  PreparedReport,
  ReportStatus,
  StoredReport,
} from './types.js';

interface Row {
  prepared_json: string;
  status: ReportStatus;
  generation_json: string | null;
  message_id: number | null;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:')
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        prepared_json TEXT NOT NULL,
        generation_json TEXT,
        message_id INTEGER,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS approval (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        policy_hash TEXT NOT NULL,
        first_request_hash TEXT NOT NULL,
        activated INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  get(id: string): StoredReport | null {
    const row = this.db
      .prepare('SELECT * FROM reports WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) return null;
    return {
      ...(JSON.parse(row.prepared_json) as PreparedReport),
      status: row.status,
      generation: row.generation_json
        ? (JSON.parse(row.generation_json) as Generation)
        : null,
      messageId: row.message_id,
    };
  }

  list(): { id: string; status: string; updated_at: string }[] {
    return this.db
      .prepare(
        'SELECT id, status, updated_at FROM reports ORDER BY updated_at DESC LIMIT 50',
      )
      .all() as { id: string; status: string; updated_at: string }[];
  }

  save(report: PreparedReport): void {
    const result = this.db
      .prepare(
        `
      INSERT INTO reports (id, status, prepared_json) VALUES (?, 'prepared', ?)
      ON CONFLICT(id) DO UPDATE SET prepared_json = excluded.prepared_json, updated_at = CURRENT_TIMESTAMP
      WHERE reports.status = 'prepared'
    `,
      )
      .run(report.id, JSON.stringify(report));
    if (!result.changes)
      throw new Error(
        'Отчёт уже генерировался. Preview не перезаписывает готовые/незавершённые отправки.',
      );
  }

  approve(id: string, requestHash: string): void {
    const report = this.required(id);
    if (
      report.status !== 'prepared' ||
      report.requestHash !== requestHash ||
      hash(report.request) !== requestHash
    ) {
      throw new Error('Нужен hash актуального preview в состоянии prepared.');
    }
    if (!report.input.projects.length)
      throw new Error(
        'Для первого одобрения выберите непустой период: нужен пример реальных полей.',
      );
    this.db
      .prepare(
        `
      INSERT INTO approval (singleton, policy_hash, first_request_hash, activated) VALUES (1, ?, ?, 0)
      ON CONFLICT(singleton) DO UPDATE SET policy_hash = excluded.policy_hash,
        first_request_hash = excluded.first_request_hash, activated = 0
    `,
      )
      .run(report.policyHash, report.requestHash);
  }

  assertApproved(report: PreparedReport): void {
    const approval = this.db
      .prepare('SELECT * FROM approval WHERE singleton = 1')
      .get() as
      | {
          policy_hash: string;
          first_request_hash: string;
          activated: number;
        }
      | undefined;
    if (!approval || approval.policy_hash !== report.policyHash) {
      throw new Error(
        'Перед передачей данных модели нужен просмотр preview и команда approve.',
      );
    }
    if (
      !approval.activated &&
      approval.first_request_hash !== report.requestHash
    ) {
      throw new Error(
        'Первый запрос должен точно совпадать с одобренным preview. Сначала сгенерируйте именно его.',
      );
    }
  }

  required(id: string): StoredReport {
    const report = this.get(id);
    if (!report)
      throw new Error(`Отчёт ${id} не найден. Сначала выполните preview.`);
    return report;
  }

  claim(id: string, from: ReportStatus, to: ReportStatus): void {
    const result = this.db
      .prepare(
        'UPDATE reports SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = ?',
      )
      .run(to, id, from);
    if (!result.changes)
      throw new Error(
        `Отчёт ${id} занят другим запуском или имеет неподходящий статус. Проверьте status.`,
      );
  }

  generated(id: string, generation: Generation, activate: boolean): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          "UPDATE reports SET status = 'generated', generation_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'generating'",
        )
        .run(JSON.stringify(generation), id);
      if (activate) {
        const report = this.required(id);
        this.db
          .prepare(
            'UPDATE approval SET activated = 1 WHERE singleton = 1 AND policy_hash = ?',
          )
          .run(report.policyHash);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  sent(id: string, messageId: number | null): void {
    this.db
      .prepare(
        "UPDATE reports SET status = 'sent', message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('sending', 'uncertain')",
      )
      .run(messageId, id);
  }

  retryGeneration(id: string): void {
    const report = this.required(id);
    if (report.status !== 'generation_failed' && report.status !== 'generating')
      throw new Error(
        'Повтор разрешён только для неуспешной/прерванной генерации.',
      );
    this.claim(id, report.status, 'prepared');
  }

  resolveSend(id: string, wasSent: boolean): void {
    const report = this.required(id);
    if (report.status !== 'sending' && report.status !== 'uncertain')
      throw new Error('Нет неопределённой отправки для этого отчёта.');
    if (wasSent) this.sent(id, null);
    else this.claim(id, report.status, 'generated');
  }
}
