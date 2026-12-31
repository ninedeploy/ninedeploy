/**
 * Whether Go's regexp (RE2) would compile an expression, for text a user
 * writes and Traefik compiles. JavaScript's grammar is another one: it reads
 * `\u0041`, `[^]` or `(a{100}){100}`, which RE2 refuses. So this walks the
 * expression by RE2's own rules (Go `regexp/syntax`, Perl flags) and refuses
 * everything it does not know. Compared with `regexp.Compile` on generated
 * expressions: it accepted none that Go refuses.
 */

/** The POSIX classes RE2 knows inside a bracket expression. */
const POSIX_CLASSES = new Set(['alnum', 'alpha', 'ascii', 'blank', 'cntrl', 'digit', 'graph', 'lower', 'print', 'punct', 'space', 'upper', 'word', 'xdigit']);
/** RE2 refuses a repeat count above this, and nested repeats whose counts multiply to more. */
const MAX_REPEAT = 1000;
/** The general categories RE2 knows, by their short names (Go before 1.25 knows no long ones), and `Any`. */
const CATEGORY = /^(?:Any|C[cfos]?|L[lmotu]?|M[cen]?|N[dlo]?|P[cdefios]?|S[ckmo]?|Z[lps]?)$/;
/** The scripts whose full name has four letters. Any other name of four is an ISO code, which RE2 does not know. */
const FOUR_LETTER_SCRIPTS = new Set(['Ahom', 'Cham', 'Kawi', 'Lisu', 'Miao', 'Modi', 'Newa', 'Thai', 'Toto']);

/** Whether RE2 has a Unicode class of this name: a general category, or a script by its full name, which JavaScript knows too. */
function isUnicodeClass(name: string): boolean {
  if (CATEGORY.test(name)) return true;
  if (!/^\w+$/.test(name) || (name.length === 4 && !FOUR_LETTER_SCRIPTS.has(name))) return false;
  try {
    new RegExp(`\\p{Script=${name}}`, 'u');
    return true;
  } catch {
    return false;
  }
}

class Refused extends Error {}
const refuse = (reason: string): never => {
  throw new Refused(reason);
};

/** One parsed piece: how often it is repeated (1 when it is not), and what is in it. */
interface Piece {
  repeat: number;
  inner: Piece[];
}
const LITERAL: Piece = { repeat: 1, inner: [] };

/** Go's `repeatIsValid`: each repeat divides what is left for the repeats inside it. */
function fitsRepeatLimit(piece: Piece, left: number): boolean {
  if (piece.repeat === 0) return true;
  if (piece.repeat > left) return false;
  const rest = Math.floor(left / piece.repeat);
  return piece.inner.every((p) => fitsRepeatLimit(p, rest));
}

/** Why RE2 refuses the expression, or null. */
export function re2Problem(regex: string): string | null {
  let at = 0;
  /** The match of a sticky pattern here, consumed. */
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at;
    const m = pattern.exec(regex);
    if (m) at += m[0].length;
    return m;
  };

  /** `\p{Greek}`, `\p{^Lu}`, `\pL`. */
  const unicodeClass = (): boolean => {
    const m = take(/\\[pP](?:\{\^?([^}]*)\}|([^{]))?/uy);
    if (!m) return false;
    if (!isUnicodeClass(m[1] ?? m[2] ?? '')) refuse(`${m[0]} is not a Unicode class Go RE2 knows`);
    return true;
  };

  /** An escape that stands for one character: its code point. */
  const charEscape = (): number => {
    const hex = take(/\\x(?:([0-9A-Fa-f]{2})|\{([0-9A-Fa-f]+)\})/y);
    if (hex) {
      const code = Number.parseInt(hex[1] ?? hex[2] ?? '', 16);
      if (code > 0x10ffff) refuse(`${hex[0]} is above the last Unicode character`);
      return code;
    }
    const octal = take(/\\0[0-7]{0,2}/y);
    if (octal) return Number.parseInt(octal[0].slice(1), 8);
    const letter = take(/\\([aftnrv])/y);
    if (letter) return { a: 7, f: 12, t: 9, n: 10, r: 13, v: 11 }[letter[1] as 'a'];
    const mark = take(/\\([\0-/:-@[-`{-\x7f])/y);
    if (mark) return mark[0].charCodeAt(1);
    const bad = /\\[\s\S]?/uy;
    bad.lastIndex = at;
    const text = bad.exec(regex)?.[0] ?? '\\';
    if (text === '\\x') refuse('\\x must be followed by two hex digits or {hex} (Traefik uses Go RE2)');
    return refuse(`${text} is not an escape Go RE2 knows (Traefik uses Go RE2)`);
  };

  /** One character of a bracket expression, `lo` or `hi` of a range. */
  const classChar = (): number => {
    if (at >= regex.length) refuse('a [ is not closed');
    if (regex[at] === '\\') {
      if (/^\\[bBAzQE]/.test(regex.slice(at))) refuse(`${regex.slice(at, at + 2)} is not allowed inside [ ] (Traefik uses Go RE2)`);
      return charEscape();
    }
    const code = regex.codePointAt(at) ?? 0;
    at += code > 0xffff ? 2 : 1;
    return code;
  };

  const bracket = (): void => {
    take(/\[\^?/y);
    // The first `]` is a character of the set, so `[]` and `[^]` are open.
    for (let first = true; first || regex[at] !== ']'; first = false) {
      if (at >= regex.length) refuse('a [ is not closed (Go RE2 reads a ] right after [ or [^ as a character)');
      const posix = take(/\[:([\s\S]*?):\]/y);
      if (posix) {
        if (!POSIX_CLASSES.has((posix[1] ?? '').replace(/^\^/, ''))) refuse(`${posix[0]} is not a POSIX class Go RE2 knows`);
        continue;
      }
      if (unicodeClass() || take(/\\[dDsSwW]/y)) continue;
      const lo = classChar();
      if (regex[at] === '-' && at + 1 < regex.length && regex[at + 1] !== ']') {
        at++;
        if (classChar() < lo) refuse('a range in [ ] ends before it starts');
      }
    }
    at++;
  };

  /** One thing a repeat can follow. */
  const atom = (): Piece => {
    const c = regex[at];
    if (c === '(') return group();
    if (c === '[') {
      bracket();
      return LITERAL;
    }
    if (c === '\\') {
      const quoted = take(/\\Q([\s\S]*?)(?:\\E|$)/y);
      if (quoted) {
        if (!quoted[1]) refuse('\\Q quotes nothing');
      } else if (!unicodeClass() && !take(/\\[dDsSwWbBAz]/y)) charEscape();
      return LITERAL;
    }
    if (c === '*' || c === '+' || c === '?') refuse(`${c} has nothing to repeat`);
    at++;
    return LITERAL;
  };

  const group = (): Piece => {
    if (!take(/\((?!\?)|\(\?(?:[imsU]+(?:-[imsU]+)?|-[imsU]+)?:/y)) {
      const name = take(/\(\?P?<(\w+)>/y)?.[1];
      if (!name) {
        return refuse(/^\(\?<?[=!]/.test(regex.slice(at))
          ? 'lookahead / lookbehind are not supported (Traefik uses Go RE2)'
          : `${regex.slice(at, at + 3)} is not a group Go RE2 knows`);
      }
    }
    const inner = alternatives();
    if (regex[at] !== ')') refuse('a ( is not closed');
    at++;
    return { repeat: 1, inner };
  };

  /** Everything up to the end or the `)` that closes the group around it. */
  const alternatives = (): Piece[] => {
    const pieces: Piece[] = [];
    let repeatable = false;
    while (at < regex.length && regex[at] !== ')') {
      if (regex[at] === '|') {
        at++;
        repeatable = false;
        continue;
      }
      const counted = /\{(\d+)(?:,(\d*))?\}/y;
      counted.lastIndex = at;
      if (counted.test(regex) && !repeatable) refuse('{ } has nothing to repeat');
      const piece = atom();
      repeatable = true;
      const sign = take(/([*+?]|\{(\d+)(?:(,)(\d*))?\})\??/y);
      if (!sign) {
        pieces.push(piece);
        continue;
      }
      if (/^(?:[*+?]|\{\d+(?:,\d*)?\})/.test(regex.slice(at))) refuse(`${sign[0]} is followed by another repeat`);
      const lo = Number(sign[2] ?? 1);
      const hi = sign[4] ? Number(sign[4]) : lo;
      if (lo > MAX_REPEAT || hi > MAX_REPEAT) refuse(`the repeat count ${sign[1]} is above Go RE2's limit of ${MAX_REPEAT}`);
      if (hi < lo) refuse(`the repeat ${sign[1]} ends before it starts`);
      const repeated: Piece = { repeat: hi, inner: [piece] };
      if (!fitsRepeatLimit(repeated, MAX_REPEAT)) refuse(`nested repeats multiply to more than Go RE2's limit of ${MAX_REPEAT}`);
      pieces.push(repeated);
    }
    return pieces;
  };

  try {
    alternatives();
    return at < regex.length ? 'a ) closes nothing' : null;
  } catch (err) {
    if (err instanceof Refused) return err.message;
    throw err;
  }
}
