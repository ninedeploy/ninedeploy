import { describe, expect, it } from 'vitest';
import { composePreviewRelease, composePreviewRequest, composePreviewResponse } from '../src/service.js';

describe('composePreview', () => {
  it('takes a file and an optional port; no empty file, no port 0, nothing over 256 KiB', () => {
    expect(composePreviewRequest.parse({ content: 'services: {}' })).toEqual({ content: 'services: {}' });
    expect(composePreviewRequest.parse({ content: 'services: {}', port: 8080 })).toEqual({ content: 'services: {}', port: 8080 });
    for (const bad of [{ content: '' }, { content: 'services: {}', port: 0 }, { content: 'services: {}', port: 65536 }, { content: 'x'.repeat(262_145) }, {}]) {
      expect(composePreviewRequest.safeParse(bad).success, JSON.stringify(bad).slice(0, 40)).toBe(false);
    }
  });

  it("carries what the file says about its next deploy's record (N14)", () => {
    const release = { recordable: false, blockers: [{ service: 'web', field: 'volumes', message: 'a bind mount' }], dependsOn: ['PASS'], carries: 0 };
    const response = {
      ok: true,
      reasons: [],
      warnings: [],
      services: ['web'],
      suggestedService: 'web',
      magicTokens: [],
      openPlaceholders: [],
      configurableEnv: [],
      release,
    };
    expect(composePreviewResponse.parse(response)).toEqual(response);
    expect(composePreviewRelease.parse(response.release)).toEqual(release);
    // A blocker of the whole file has no service; a recordable file has no blocker.
    const wholeFile = { recordable: false, blockers: [{ service: null, field: 'services', message: 'none' }], dependsOn: [], carries: 0 };
    expect(composePreviewRelease.parse(wholeFile).blockers[0]!.service).toBeNull();
    // How many files the record would carry (N14): a whole number, never negative, always said.
    expect(composePreviewRelease.parse({ recordable: true, blockers: [], dependsOn: [], carries: 2 }).carries).toBe(2);
    const withoutCarries = { ...release, carries: undefined };
    for (const bad of [
      { ...response, release: undefined },
      { ...response, release: { recordable: 'yes', blockers: [], dependsOn: [], carries: 0 } },
      { ...response, release: { recordable: true, blockers: [], dependsOn: 'PASS', carries: 0 } },
      { ...response, release: withoutCarries },
      { ...response, release: { ...release, carries: -1 } },
      { ...response, release: { ...release, carries: 1.5 } },
    ]) {
      expect(composePreviewResponse.safeParse(bad).success).toBe(false);
    }
  });
});
