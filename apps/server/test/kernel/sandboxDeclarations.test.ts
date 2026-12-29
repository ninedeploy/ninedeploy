import { describe, expect, it } from 'vitest';
import { configDeclaration, menuDeclaration } from '../../src/kernel/sandbox/declarations.js';

describe('what a sandbox plugin declares about itself', () => {
  it('keeps a proper declaration as it is', () => {
    const def = { key: 'url', type: 'enum', isSecret: false, label: 'URL', description: 'd', category: 'c', tags: ['t'], options: ['a'], required: true, defaultValue: 'a' };
    expect(configDeclaration(def)).toEqual(def);
    const item = { id: 'm', slot: 'sidebar:main', route: '/plugins/m', label: 'Menu', icon: 'Box', order: 3, title: 't', description: 'd', component: 'C', props: { a: 1 }, badge: { text: '2', variant: 'info' }, permission: 'admin' };
    expect(menuDeclaration(item)).toEqual(item);
    expect(menuDeclaration({ id: 'm', route: 'https://docs.example.com', label: 'Docs' })).toMatchObject({ route: 'https://docs.example.com' });
  });

  it('replaces or drops a field that the panel could not draw', () => {
    expect(configDeclaration({ key: 'k', type: { a: 1 }, label: [1], options: 'x', tags: [1, 'a'], isSecret: 'no', description: 4, category: {} })).toEqual({
      key: 'k',
      type: 'string',
      isSecret: true,
      label: 'k',
      tags: ['a'],
    });
    expect(menuDeclaration({ id: 'm', route: '/x', label: { a: 1 }, icon: 42, order: 'z', props: [], badge: { text: 1 }, title: null })).toEqual({ id: 'm', route: '/x', label: 'm' });
  });

  it('refuses a route that leaves the panel in another way than a web address', () => {
    for (const route of ['javascript:alert(1)', '//evil.example', 'data:text/html,x', 'relative']) expect(menuDeclaration({ id: 'm', route, label: 'M' })).toBeNull();
  });
});
