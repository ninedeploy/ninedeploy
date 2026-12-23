/** Manifest creator fields typed key by key, as a person does. */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Route } from '@ninedeploy/schemas';
import { type ComponentType, useState } from 'react';
import { expect, it } from 'vitest';
import { ResourcesSection } from '../src/routes/manifestCreator/sections/ResourcesSection.js';
import { RoutingSection } from '../src/routes/manifestCreator/sections/RoutingSection.js';
import { VolumeSection } from '../src/routes/manifestCreator/sections/VolumeSection.js';

/** Types the text into the field; returns the manifest section it left and what the field shows. */
async function typed<T>(Section: ComponentType<{ value: T; onChange: (next: T) => void }>, start: T, placeholder: string, text: string) {
  let held = start;
  function Host() {
    const [value, setValue] = useState(start);
    held = value;
    return <Section value={value} onChange={setValue} />;
  }
  const { unmount } = render(<Host />);
  const field = screen.getByPlaceholderText(placeholder) as HTMLInputElement;
  await userEvent.type(field, text);
  const shown = field.value;
  unmount();
  return { held, shown };
}

it('takes a part of a core', async () => {
  for (const [text, milli] of [['2', 2000], ['0.5', 500], ['1,5', 1500], ['.25', 250]] as const) {
    const { held, shown } = await typed(ResourcesSection, undefined, 'e.g. 0.5', text);
    expect([held?.cpuLimitMilli, shown]).toEqual([milli, text]);
  }
});
it('takes a rate limit', async () => {
  const start: Route[] = [{ host: 'a.example.com', path: '/', ssl: true }];
  const whole = await typed(RoutingSection, start, '50/100 (average/burst)', '50/100');
  expect([whole.held?.[0]?.rateLimit, whole.shown]).toEqual([{ average: 50, burst: 100 }, '50/100']);
  // Taken back to an unfinished one, no limit is left behind.
  const cut = await typed(RoutingSection, start, '50/100 (average/burst)', '50/1{Backspace}');
  expect([cut.held?.[0]?.rateLimit, cut.shown]).toEqual([undefined, '50/']);
});
it('takes a cron schedule', async () => {
  const { held, shown } = await typed(VolumeSection, { mount: '/data' }, '0 3 * * *', '0 3 * * *');
  expect([held?.backups?.schedule, shown]).toEqual(['0 3 * * *', '0 3 * * *']);
});
