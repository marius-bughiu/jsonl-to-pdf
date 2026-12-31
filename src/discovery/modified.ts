export function utcDay(date: Date) {
  return date.toISOString().slice(0, 10);
}

export function isUtcDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  // Date can normalize an impossible day (e.g. February 29) into the next month.
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && utcDay(date) === value;
}

export function formatModifiedAt(date: Date) {
  return date.toISOString().slice(0, 19).replace("T", " ") + " UTC";
}
