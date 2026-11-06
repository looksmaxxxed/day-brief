import { createHash } from 'node:crypto';
import { promptPolicy } from './prompts.js';
import type { Config } from './config.js';
import type {
  FileChange,
  ModelRequest,
  ReportInput,
  SourceScope,
} from './types.js';

export const POLICY_VERSION = 'metadata-only-v1';

export function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function selectionHash(config: Config): string {
  return hash({
    url: config.gitlabUrl,
    model: config.model,
  });
}

export function sanitizer(
  secrets: string[],
): (text: string, limit?: number) => string {
  return (text, limit = 4_000) => {
    let clean = text;
    for (const secret of secrets.filter((value) => value.length >= 6)) {
      clean = clean.split(secret).join('[SECRET]');
    }
    return clean
      .replace(
        /-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g,
        '[PRIVATE KEY]',
      )
      .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, '[CODE BLOCK]')
      .replace(/`[^`\n]*`/g, '[INLINE CODE]')
      .replace(/(?:glpat-|sk-or-v1-|sk-)[A-Za-z0-9_-]{8,}/g, '[TOKEN]')
      .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, '[BOT TOKEN]')
      .replace(/\bBearer\s+\S+/gi, 'Bearer [TOKEN]')
      .replace(
        /\b(password|secret|token|api[_-]?key)\s*[:=]\s*["']?[^\s"',;]+/gi,
        '$1=[SECRET]',
      )
      .replace(/https?:\/\/\S+/g, '[URL]')
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .slice(0, limit)
      .trim();
  };
}

// Ни raw GitLab-объекты, ни поле diff за этой границей не допускаются.
export function safeInput(input: ReportInput, config: Config): ReportInput {
  const clean = sanitizer([
    config.gitlabToken,
    config.openrouterKey,
    config.telegramToken,
  ]);
  const file = (value: FileChange): FileChange => ({
    path: clean(value.path, 1_000),
    previousPath: value.previousPath ? clean(value.previousPath, 1_000) : null,
    kind: value.kind,
    additions: value.additions,
    deletions: value.deletions,
  });
  return {
    period: {
      id: input.period.id,
      kind: input.period.kind,
      reportDate: input.period.reportDate,
      from: input.period.from,
      to: input.period.to,
    },
    projects: input.projects.map((project) => ({
      id: project.id,
      name: clean(project.name, 200).replace(/\s+/g, ' '),
      items: project.items.map((item) => ({
        id: item.id,
        type: item.type,
        title: clean(item.title, 500),
        description: clean(item.description),
        authoredByMe: item.authoredByMe,
        actions: item.actions.map((action) => ({
          kind: action.kind,
          at: action.at,
        })),
        comments: item.comments.map((comment) => clean(comment, 1_000)),
        ownCommits: item.ownCommits.map((commit) => ({
          sha: commit.sha,
          title: clean(commit.title, 500),
          additions: commit.additions,
          deletions: commit.deletions,
        })),
        files: item.files.map(file),
      })),
    })),
  };
}

export function policyHash(scope: SourceScope, request: ModelRequest): string {
  return hash({
    version: POLICY_VERSION,
    source: {
      gitlabUrl: scope.gitlabUrl,
      userId: scope.userId,
      selection: 'membership-and-activity',
      authorEmails: [...scope.authorEmails].sort(),
    },
    model: request.model,
    provider: request.provider,
    templates: promptPolicy,
    temperature: request.temperature,
    max_tokens: request.max_tokens,
    // Оба формата одобряются одной политикой; конкретный первый пакет — отдельно.
  });
}
