export const DOTS = '••••••••';

/** The connection address with its password covered. An address of another shape is covered whole. */
export function coverPassword(uri: string): string {
  const covered = uri.replace(/^([a-z][a-z0-9+.-]*:\/\/[^:@/]*:)[^@/]*(@)/i, `$1${DOTS}$2`);
  return covered === uri ? DOTS : covered;
}
