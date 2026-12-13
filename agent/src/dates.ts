const shanghaiPartFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function getShanghaiParts(ts: number) {
  const parts = shanghaiPartFormat.formatToParts(ts);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  const year = map.year || '1970';
  const month = map.month || '01';
  const day = map.day || '01';
  const hour = map.hour || '00';
  const minute = map.minute || '00';
  return {
    year: Number(year),
    month: Number(month),
    day: Number(day),
    ymd: `${year}-${month}-${day}`,
    ym: `${year}-${month}`,
    hm: `${hour}:${minute}`,
  };
}

export function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year
    && check.getUTCMonth() + 1 === month
    && check.getUTCDate() === day
  );
}

export function parseLocalDateTime(value: string | undefined, dateOnlySuffix: string): number {
  if (!value) return NaN;
  const normalized = value.trim().replace(' ', 'T');
  const dateOnlyMatch = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (!isValidCalendarDate(year, month, day)) return NaN;
    return Date.parse(normalized + dateOnlySuffix);
  }
  const localDtMatch = normalized.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (localDtMatch) {
    const year = Number(localDtMatch[1]);
    const month = Number(localDtMatch[2]);
    const day = Number(localDtMatch[3]);
    const hour = Number(localDtMatch[4]);
    const minute = Number(localDtMatch[5]);
    const second = localDtMatch[6] ? Number(localDtMatch[6]) : 0;
    if (!isValidCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
      return NaN;
    }
    return Date.parse(normalized + '+08:00');
  }
  const isoPrefix = normalized.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (isoPrefix) {
    const year = Number(isoPrefix[1]);
    const month = Number(isoPrefix[2]);
    const day = Number(isoPrefix[3]);
    if (!isValidCalendarDate(year, month, day)) return NaN;
  }
  return Date.parse(normalized);
}

export function deadlineTime(deadline?: string): number {
  return parseLocalDateTime(deadline, 'T23:59:59+08:00');
}

export function eventTime(eventDate?: string): number {
  return parseLocalDateTime(eventDate, 'T00:00:00+08:00');
}

export function formatCountdown(targetTs: number, nowTs: number) {
  const hours = Math.floor(Math.max(0, targetTs - nowTs) / 3600000);
  return '剩余 ' + Math.floor(hours / 24) + ' 天 ' + hours % 24 + ' 小时';
}
