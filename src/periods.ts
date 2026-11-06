import type { Period, ReportKind } from './types.js';

const DAY = 86_400_000;
const MOSCOW_OFFSET = 3 * 60 * 60 * 1_000;

export function moscowDate(now: Date): string {
  return new Date(now.getTime() + MOSCOW_OFFSET).toISOString().slice(0, 10);
}

function midnight(date: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error('Дата должна иметь формат YYYY-MM-DD.');
  }
  const result = new Date(`${date}T00:00:00+03:00`);
  if (!Number.isFinite(result.getTime()) || moscowDate(result) !== date) {
    throw new Error('Несуществующая дата.');
  }
  return result;
}

export function reportPeriod(kind: ReportKind, reportDate: string): Period {
  const end = midnight(reportDate);
  if (kind === 'daily') {
    const weekday = new Date(end.getTime() + MOSCOW_OFFSET).getUTCDay();
    if (weekday === 0 || weekday === 6) {
      throw new Error('Ежедневная сводка отправляется только по будням.');
    }
    return {
      id: `daily:${reportDate}`,
      kind,
      reportDate,
      from: new Date(
        end.getTime() - (weekday === 1 ? 3 : 1) * DAY,
      ).toISOString(),
      to: end.toISOString(),
    };
  }
  const first = midnight(`${reportDate.slice(0, 7)}-01`);
  const lastMonthDate = moscowDate(new Date(first.getTime() - DAY));
  return {
    id: `monthly:${lastMonthDate.slice(0, 7)}`,
    kind,
    reportDate,
    from: midnight(`${lastMonthDate.slice(0, 7)}-01`).toISOString(),
    to: first.toISOString(),
  };
}

export function inPeriod(
  at: string | null | undefined,
  period: Period,
): boolean {
  if (!at) return false;
  const time = Date.parse(at);
  return time >= Date.parse(period.from) && time < Date.parse(period.to);
}

export function duePeriods(now: Date): Period[] {
  const local = new Date(now.getTime() + MOSCOW_OFFSET);
  if (local.getUTCHours() < 10) return [];
  const date = moscowDate(now);
  const periods: Period[] = [];
  if (local.getUTCDay() !== 0 && local.getUTCDay() !== 6) {
    periods.push(reportPeriod('daily', date));
  }
  if (local.getUTCDate() === 1) periods.push(reportPeriod('monthly', date));
  return periods;
}
