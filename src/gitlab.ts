import type { Config } from './config.js';
import { requireGitlab } from './config.js';
import { inPeriod } from './periods.js';
import type {
  Action,
  CommitSummary,
  FileChange,
  Period,
  ProjectActivity,
  ReportInput,
  SourceScope,
  WorkItem,
} from './types.js';

export type Fetch = typeof globalThis.fetch;

interface User {
  id: number;
  email?: string | null;
  public_email?: string | null;
  commit_email?: string | null;
}

interface Project {
  id: number;
  name: string;
  path_with_namespace: string;
  empty_repo?: boolean;
  repository_access_level?: string;
}

interface Commit {
  id: string;
  title: string;
  author_email: string;
  committed_date: string;
  parent_ids?: string[];
  stats?: { additions: number; deletions: number };
}

interface Event {
  author_id: number;
  project_id: number;
  created_at: string;
  push_data?: {
    action: string;
    commit_count: number;
    commit_from: string | null;
    commit_to: string | null;
    ref: string | null;
    ref_type?: string;
  };
}

interface MergeRequest {
  iid: number;
  title: string;
  description: string | null;
  author: { id: number };
  created_at: string;
  merged_at: string | null;
  merge_user?: { id: number } | null;
  merged_by?: { id: number } | null;
  target_branch?: string;
  merge_commit_sha?: string | null;
  squash_commit_sha?: string | null;
  changes_count?: string;
}

interface DiffVersion {
  id: number;
  created_at: string;
  state: string;
  real_size: string | null;
  base_commit_sha?: string | null;
  head_commit_sha?: string | null;
  commits: Commit[];
  diffs: RawDiff[];
}

interface Note {
  author: { id: number };
  created_at: string;
  body: string;
  system: boolean;
}

interface RawDiff {
  old_path: string;
  new_path: string;
  new_file: boolean;
  renamed_file: boolean;
  deleted_file: boolean;
  collapsed?: boolean;
  too_large?: boolean;
  diff?: string;
}

interface OwnCommit {
  commit: Commit;
  actions: Action[];
}

export class Gitlab {
  constructor(
    private readonly config: Config,
    private readonly fetcher: Fetch = globalThis.fetch,
  ) {}

  private async get<T>(
    path: string,
    query: Record<string, string> = {},
  ): Promise<{ data: T; next: string | null }> {
    const url = new URL(`${this.config.gitlabUrl}/api/v4${path}`);
    for (const [key, value] of Object.entries(query))
      url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        headers: { 'PRIVATE-TOKEN': this.config.gitlabToken },
        signal: AbortSignal.timeout(30_000),
        redirect: 'error',
      });
    } catch {
      throw new Error(
        `GitLab: сетевой сбой при чтении ${path}; отчёт не создан.`,
      );
    }
    if (!response.ok) {
      throw new Error(
        `GitLab: HTTP ${response.status} при чтении ${path}; отчёт не создан.`,
      );
    }
    try {
      return {
        data: (await response.json()) as T,
        next: response.headers.get('x-next-page'),
      };
    } catch {
      throw new Error(`GitLab: некорректный JSON при чтении ${path}.`);
    }
  }

  private async list<T>(
    path: string,
    query: Record<string, string> = {},
    take = 5_000,
  ): Promise<T[]> {
    const items: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const result = await this.get<T[]>(path, {
        ...query,
        per_page: '100',
        page: String(page),
      });
      if (!Array.isArray(result.data))
        throw new Error(`GitLab: ожидался список ${path}.`);
      items.push(...result.data);
      if (items.length >= take && take < 5_000) return items.slice(0, take);
      if (items.length > 5_000)
        throw new Error(
          `GitLab: слишком большой список ${path}; сузьте период/репозитории.`,
        );
      if (result.next === '' || (!result.next && result.data.length < 100))
        return items;
    }
    throw new Error(
      `GitLab: превышен лимит пагинации ${path}; неполный отчёт запрещён.`,
    );
  }

  async projects(): Promise<Project[]> {
    if (!this.config.gitlabUrl || !this.config.gitlabToken) {
      throw new Error('Заполните GITLAB_URL и GITLAB_TOKEN.');
    }
    return this.list<Project>('/projects', {
      membership: 'true',
      simple: 'true',
      order_by: 'name',
      sort: 'asc',
    });
  }

  async collect(
    period: Period,
  ): Promise<{ input: ReportInput; scope: SourceScope }> {
    requireGitlab(this.config);
    const user = (await this.get<User>('/user')).data;
    if (!Number.isSafeInteger(user.id))
      throw new Error('GitLab не вернул ID текущего пользователя.');
    const emails = await this.list<{
      email: string;
      confirmed_at?: string | null;
    }>('/user/emails');
    const authorEmails = new Set(
      [
        user.email,
        user.public_email,
        user.commit_email,
        ...emails
          .filter((email) => Boolean(email.confirmed_at))
          .map((email) => email.email),
      ]
        .filter((email): email is string => Boolean(email))
        .map((email) => email.trim().toLowerCase()),
    );
    if (!authorEmails.size) {
      throw new Error(
        'GitLab не вернул адресов авторства. Проверьте email профиля и разрешения токена.',
      );
    }
    const events = (
      await this.list<Event>(`/users/${user.id}/events`, {
        // Events API фильтрует даты, а не точные timestamps; берём запас и режем по МСК локально.
        after: new Date(Date.parse(period.from) - 86_400_000)
          .toISOString()
          .slice(0, 10),
        before: new Date(Date.parse(period.to) + 86_400_000)
          .toISOString()
          .slice(0, 10),
      })
    ).filter(
      (event) =>
        event.author_id === user.id && inPeriod(event.created_at, period),
    );
    const projects: Project[] = await this.projects();
    const identifiers = [
      ...new Set(events.map((event) => String(event.project_id))),
    ];
    for (const identifier of identifiers) {
      if (projects.some((project) => String(project.id) === identifier))
        continue;
      const project = (
        await this.get<Project>(`/projects/${encodeURIComponent(identifier)}`)
      ).data;
      if (!projects.some((other) => other.id === project.id))
        projects.push(project);
    }
    const result: ProjectActivity[] = [];
    for (const project of projects.sort((a, b) => a.id - b.id)) {
      result.push(
        await this.collectProject(
          project,
          user.id,
          authorEmails,
          events,
          period,
        ),
      );
    }
    return {
      input: {
        period,
        projects: result.filter((project) => project.items.length),
      },
      scope: {
        gitlabUrl: this.config.gitlabUrl,
        userId: user.id,
        projectIds: projects.map((project) => project.id),
        authorEmails: [...authorEmails],
      },
    };
  }

  private async collectProject(
    project: Project,
    userId: number,
    emails: Set<string>,
    events: Event[],
    period: Period,
  ): Promise<ProjectActivity> {
    const prefix = `/projects/${project.id}`;
    if (project.empty_repo === undefined) {
      project = (await this.get<Project>(prefix)).data;
    }
    if (project.empty_repo || project.repository_access_level === 'disabled') {
      if (
        events.some(
          (event) => event.project_id === project.id && event.push_data,
        )
      ) {
        throw new Error(
          `GitLab: репозиторий ${project.path_with_namespace} теперь пуст/отключён, но содержит события периода. История недоступна.`,
        );
      }
      return { id: project.id, name: project.name, items: [] };
    }
    const mergeRequests = await this.list<MergeRequest>(
      `${prefix}/merge_requests`,
      {
        scope: 'all',
        state: 'all',
        updated_after: period.from,
        order_by: 'updated_at',
        sort: 'asc',
        // updated_before здесь потерял бы MR, обновлённые ещё раз после конца периода.
      },
    );
    const mergePushes = new Set<string>();
    const squashCommits = new Set<string>();
    for (const mr of mergeRequests) {
      if (mr.squash_commit_sha) squashCommits.add(mr.squash_commit_sha);
      if (!inPeriod(mr.merged_at, period) || !mr.target_branch) continue;
      for (const sha of [mr.merge_commit_sha, mr.squash_commit_sha]) {
        if (sha) mergePushes.add(`${mr.target_branch}:${sha}`);
      }
    }
    const own = new Map<string, OwnCommit>();
    const isOwn = (commit: Commit): boolean =>
      emails.has(commit.author_email.trim().toLowerCase());
    const add = (commit: Commit, action: Action): void => {
      if (!isOwn(commit)) return;
      // Служебные merge/squash-коммиты не означают, что пользователь написал их изменения.
      if ((commit.parent_ids?.length ?? 0) > 1 || squashCommits.has(commit.id))
        return;
      const existing = own.get(commit.id);
      if (existing) {
        if (
          !existing.actions.some(
            (entry) => entry.kind === action.kind && entry.at === action.at,
          )
        )
          existing.actions.push(action);
      } else {
        own.set(commit.id, { commit, actions: [action] });
      }
    };
    for (const email of emails) {
      const authored = await this.list<Commit>(`${prefix}/repository/commits`, {
        all: 'true',
        author: email,
        since: period.from,
        until: period.to,
        with_stats: 'true',
      });
      for (const commit of authored) {
        if (inPeriod(commit.committed_date, period))
          add(commit, { kind: 'committed', at: commit.committed_date });
      }
    }
    for (const event of events.filter(
      (event) => event.project_id === project.id && event.push_data,
    )) {
      const push = event.push_data!;
      if (push.action === 'removed' || push.ref_type === 'tag') continue;
      if (
        push.ref &&
        push.commit_to &&
        mergePushes.has(`${push.ref}:${push.commit_to}`)
      )
        continue;
      if (!push.commit_to || !push.ref) {
        throw new Error(
          `GitLab: push в ${project.path_with_namespace} не содержит списка коммитов (bulk push). Нельзя надёжно собрать этот период.`,
        );
      }
      if (!push.commit_count) continue;
      const hasBase = push.commit_from && !/^0+$/.test(push.commit_from);
      const commits = await this.list<Commit>(
        `${prefix}/repository/commits`,
        {
          ref_name: hasBase
            ? `${push.commit_from}..${push.commit_to}`
            : push.commit_to,
          with_stats: 'true',
        },
        hasBase ? 5_000 : push.commit_count,
      );
      for (const commit of commits)
        add(commit, { kind: 'pushed', at: event.created_at });
    }
    mergeRequests.sort(
      (a, b) =>
        Number(b.author.id === userId) - Number(a.author.id === userId) ||
        a.iid - b.iid,
    );
    const assigned = new Set<string>();
    const items: WorkItem[] = [];
    for (const mr of mergeRequests) {
      if (Date.parse(mr.created_at) >= Date.parse(period.to)) continue;
      const mrPrefix = `${prefix}/merge_requests/${mr.iid}`;
      const discussions = await this.list<{ notes: Note[] }>(
        `${mrPrefix}/discussions`,
      );
      const actions: Action[] = [];
      const comments: string[] = [];
      if (mr.author.id === userId && inPeriod(mr.created_at, period))
        actions.push({ kind: 'opened', at: mr.created_at });
      if (
        (mr.merge_user ?? mr.merged_by)?.id === userId &&
        inPeriod(mr.merged_at, period)
      )
        actions.push({ kind: 'merged', at: mr.merged_at! });
      for (const note of discussions.flatMap(
        (discussion) => discussion.notes,
      )) {
        if (note.author.id !== userId || !inPeriod(note.created_at, period))
          continue;
        if (!note.system) {
          comments.push(note.body);
          actions.push({
            kind: mr.author.id === userId ? 'commented' : 'review_commented',
            at: note.created_at,
          });
        } else if (/^approved this merge request\b/i.test(note.body)) {
          actions.push({ kind: 'approved', at: note.created_at });
        } else if (/^merged\b/i.test(note.body)) {
          actions.push({ kind: 'merged', at: note.created_at });
        } else if (/^closed\s*$/i.test(note.body)) {
          actions.push({ kind: 'closed', at: note.created_at });
        }
      }
      const hasWorkAction = actions.some((action) => action.kind !== 'merged');
      if (!hasWorkAction && !own.size) continue;
      const versions = (await this.list<DiffVersion>(`${mrPrefix}/versions`))
        .filter(
          (version) => Date.parse(version.created_at) < Date.parse(period.to),
        )
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
      // Не берём текущий diff: в него уже могли попасть изменения следующего дня.
      const version = versions[0]
        ? (
            await this.get<DiffVersion>(
              `${mrPrefix}/versions/${versions[0].id}`,
            )
          ).data
        : null;
      const mrCommits = version?.commits ?? [];
      const linked = mrCommits.filter(
        (commit) => own.has(commit.id) && !assigned.has(commit.id),
      );
      if (!hasWorkAction && !linked.length) continue;
      if (version) {
        const collected =
          version.state === 'collected' &&
          typeof version.real_size === 'string' &&
          !version.real_size.endsWith('+');
        // GitLab оставляет empty и real_size=null при отсутствии коммитов.
        // Одинаковые SHA доказывают нулевой diff, а не недоступную историю.
        const verifiedEmpty =
          version.state === 'empty' &&
          Boolean(version.base_commit_sha) &&
          version.base_commit_sha === version.head_commit_sha &&
          version.commits.length === 0 &&
          version.diffs.length === 0 &&
          (version.real_size === null || version.real_size === '0');
        if (!collected && !verifiedEmpty)
          throw new Error(
            `GitLab: ${project.path_with_namespace} MR !${mr.iid} имеет неполную версию diff (${version.state}); неполный отчёт запрещён.`,
          );
      }
      const summaries: CommitSummary[] = [];
      for (const commit of linked) {
        const evidence = own.get(commit.id)!;
        summaries.push(await this.commitSummary(prefix, evidence.commit));
        actions.push(...evidence.actions);
        assigned.add(commit.id);
      }
      items.push({
        id: `p${project.id}:mr:${mr.iid}`,
        type: 'merge_request',
        title: mr.title,
        description: mr.description ?? '',
        authoredByMe: mr.author.id === userId,
        actions: uniqueActions(actions),
        comments,
        ownCommits: summaries,
        files: (version?.diffs ?? []).map(fileMetadata),
      });
    }
    for (const [sha, evidence] of own) {
      if (assigned.has(sha)) continue;
      items.push({
        id: `p${project.id}:commit:${sha}`,
        type: 'commit',
        title: evidence.commit.title,
        description: '',
        authoredByMe: true,
        actions: uniqueActions(evidence.actions),
        comments: [],
        ownCommits: [await this.commitSummary(prefix, evidence.commit)],
        files: (
          await this.list<RawDiff>(
            `${prefix}/repository/commits/${encodeURIComponent(sha)}/diff`,
          )
        ).map(fileMetadata),
      });
    }
    return {
      id: project.id,
      name: project.name,
      items: items.sort((a, b) => a.id.localeCompare(b.id)),
    };
  }

  private async commitSummary(
    prefix: string,
    commit: Commit,
  ): Promise<CommitSummary> {
    const stats =
      commit.stats ??
      (
        await this.get<Commit>(
          `${prefix}/repository/commits/${encodeURIComponent(commit.id)}`,
        )
      ).data.stats;
    if (!stats) throw new Error('GitLab не вернул статистику коммита.');
    return {
      sha: commit.id,
      title: commit.title,
      additions: stats.additions,
      deletions: stats.deletions,
    };
  }
}

function uniqueActions(actions: Action[]): Action[] {
  return [
    ...new Map(
      actions.map((action) => [`${action.kind}:${action.at}`, action]),
    ).values(),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind));
}

export function fileMetadata(diff: RawDiff): FileChange {
  const available =
    !diff.collapsed && !diff.too_large && typeof diff.diff === 'string';
  const lines = available ? diff.diff!.split('\n') : [];
  return {
    path: diff.new_path,
    previousPath: diff.renamed_file ? diff.old_path : null,
    kind: diff.deleted_file
      ? 'deleted'
      : diff.renamed_file
        ? 'renamed'
        : diff.new_file
          ? 'added'
          : 'modified',
    additions: available
      ? lines.filter((line) => line.startsWith('+') && !line.startsWith('+++'))
          .length
      : null,
    deletions: available
      ? lines.filter((line) => line.startsWith('-') && !line.startsWith('---'))
          .length
      : null,
  };
}
