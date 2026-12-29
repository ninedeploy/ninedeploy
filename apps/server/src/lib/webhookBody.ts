import type { FastifyInstance } from 'fastify';
import { badRequest } from './errors.js';

/**
 * A push that merges a lot of files is far over the panel's 1 MiB default, and
 * a refused delivery is a deploy that silently never happens. GitHub stops at
 * 25 MiB; this holds every payload short of an extreme one without letting an
 * unauthenticated sender fill a small server's memory.
 */
export const WEBHOOK_BODY_LIMIT = 5 * 1024 * 1024;

/**
 * GitHub's "Content type" is `application/x-www-form-urlencoded` until someone
 * changes it: the same JSON in a `payload` field, signed as the form was sent.
 * Registered on the receiver's own scope, so no other route reads forms.
 */
export function readWebhookForms(app: FastifyInstance): void {
  const json = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'buffer' }, (req, body, done) => {
    req.rawBody = body as Buffer;
    const payload = new URLSearchParams(body.toString('utf8')).get('payload');
    if (!payload) {
      done(badRequest('The form has no payload field'));
      return;
    }
    json(req, payload, done);
  });
}
