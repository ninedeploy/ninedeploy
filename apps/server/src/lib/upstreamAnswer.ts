import { HttpError } from './errors.js';

/**
 * Reading what an outside service answered. A 200 is not yet an answer: a proxy, a captive portal
 * or a changed API sends something else, and code that trusted the shape either broke with "Cannot
 * read properties of undefined" or took "no list" for "an empty list" and acted on it.
 */

/** 502 with words for the person at the screen; `what` names the part that is missing. */
export const oddAnswer = (service: string, what = 'it is not the JSON of its API'): HttpError =>
  new HttpError(502, 'upstream_answer_invalid', `${service} sent an answer that the panel cannot use: ${what}. A proxy or a sign-in page on the way can cause this.`);

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The JSON object in a response; anything else is an {@link oddAnswer}. */
export async function answerObject<T extends object>(res: Pick<Response, 'json'>, service: string): Promise<T> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw oddAnswer(service);
  }
  if (!isObject(body)) throw oddAnswer(service);
  return body as T;
}

/** `value` when it is a list of objects. A missing list is never an empty one. */
export function answerList<T extends object>(value: T[] | null | undefined, service: string, name: string): T[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw oddAnswer(service, `the list of ${name} is missing`);
  return value;
}

/** The JSON list in a response. */
export async function answerListBody<T extends object>(res: Pick<Response, 'json'>, service: string, name: string): Promise<T[]> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw oddAnswer(service);
  }
  return answerList(body as T[], service, name);
}
