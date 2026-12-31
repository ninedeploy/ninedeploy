/** Match the server's parseId. NaN lets each command keep its own usage error. */
export function resourceId(raw: string | undefined): number {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) return Number.NaN;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : Number.NaN;
}
