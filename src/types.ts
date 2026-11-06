export type ReportKind = 'daily' | 'monthly';

export interface Period {
  id: string;
  kind: ReportKind;
  reportDate: string;
  from: string;
  to: string;
}

export type ActionKind =
  | 'committed'
  | 'pushed'
  | 'opened'
  | 'commented'
  | 'review_commented'
  | 'approved'
  | 'merged'
  | 'closed';

export interface Action {
  kind: ActionKind;
  at: string;
}

export interface FileChange {
  path: string;
  previousPath: string | null;
  kind: 'added' | 'modified' | 'deleted' | 'renamed';
  additions: number | null;
  deletions: number | null;
}

export interface CommitSummary {
  sha: string;
  title: string;
  additions: number;
  deletions: number;
}

export interface WorkItem {
  id: string;
  type: 'commit' | 'merge_request';
  title: string;
  description: string;
  authoredByMe: boolean;
  actions: Action[];
  comments: string[];
  ownCommits: CommitSummary[];
  // Для MR это область всего MR, не доказательство авторства всех изменений.
  files: FileChange[];
}

export interface ProjectActivity {
  id: number;
  name: string;
  items: WorkItem[];
}

export interface ReportInput {
  period: Period;
  projects: ProjectActivity[];
}

export interface SourceScope {
  gitlabUrl: string;
  userId: number;
  projectIds: number[];
  authorEmails: string[];
}

export interface ModelRequest {
  model: string;
  messages: { role: 'system' | 'user'; content: string }[];
  temperature: number;
  max_tokens: number;
  provider: {
    data_collection: 'deny';
    zdr: true;
    require_parameters: true;
  };
  response_format: {
    type: 'json_schema';
    json_schema: { name: string; strict: true; schema: object };
  };
}

export interface PreparedReport {
  id: string;
  input: ReportInput;
  request: ModelRequest;
  requestHash: string;
  policyHash: string;
  selectionHash: string;
}

export interface Generation {
  text: string;
  promptTokens: number | null;
  completionTokens: number | null;
  cost: number | null;
}

export type ReportStatus =
  | 'prepared'
  | 'generating'
  | 'generation_failed'
  | 'generated'
  | 'sending'
  | 'uncertain'
  | 'sent';

export interface StoredReport extends PreparedReport {
  status: ReportStatus;
  generation: Generation | null;
  messageId: number | null;
}
