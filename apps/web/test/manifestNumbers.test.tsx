import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import './web-utils.js';
import { RunSection } from '../src/routes/manifestCreator/sections/RunSection.js';
import { NetworkSection } from '../src/routes/manifestCreator/sections/NetworkSection.js';
import { ResourcesSection } from '../src/routes/manifestCreator/sections/ResourcesSection.js';
import { PreviewsSection } from '../src/routes/manifestCreator/sections/PreviewsSection.js';
import { VolumeSection } from '../src/routes/manifestCreator/sections/VolumeSection.js';
import { AlertsSection } from '../src/routes/manifestCreator/sections/AlertsSection.js';

it('preserves the numeric input for port', () => {
  const onChange = vi.fn();
  render(<RunSection value={undefined} onChange={onChange} />);
  const field = screen.getByPlaceholderText('3000') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0].port;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('3e3');
  expect(actual).toBe(3000);
});

it('preserves the numeric input for publishPort', () => {
  const onChange = vi.fn();
  render(<NetworkSection value={undefined} onChange={onChange} />);
  const field = screen.getByPlaceholderText('8080') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0].publishPort;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('8e3');
  expect(actual).toBe(8000);
});

it('preserves the numeric input for cpuShares', () => {
  const onChange = vi.fn();
  render(<ResourcesSection value={undefined} onChange={onChange} />);
  const field = screen.getByPlaceholderText('1024') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0].cpuShares;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('1e3');
  expect(actual).toBe(1000);
});

it('preserves the numeric input for replicas', () => {
  const onChange = vi.fn();
  render(<ResourcesSection value={undefined} onChange={onChange} />);
  const field = screen.getByPlaceholderText('1') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0].replicas;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('1e1');
  expect(actual).toBe(10);
});

it('preserves the numeric input for memMb', () => {
  const onChange = vi.fn();
  render(<ResourcesSection value={undefined} onChange={onChange} />);
  const field = screen.getByPlaceholderText('512') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0].memMb;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('5e2');
  expect(actual).toBe(500);
});

it('preserves the numeric input for maxActive', () => {
  const onChange = vi.fn();
  render(<PreviewsSection value={{ enabled: true, pattern: 'pr-{n}.example.com', maxActive: 5, autoDestroyOnClose: true }} onChange={onChange} />);
  const field = screen.getByRole('spinbutton') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0].maxActive;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('2e1');
  expect(actual).toBe(20);
});

it('preserves the numeric input for retention', () => {
  const onChange = vi.fn();
  render(<VolumeSection value={{ mount: '/data', backups: { schedule: '0 3 * * *', retention: 7 } }} onChange={onChange} />);
  const field = screen.getByRole('spinbutton') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0].backups.retention;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('3e1');
  expect(actual).toBe(30);
});

it('preserves the numeric input for thresholdMs', () => {
  const onChange = vi.fn();
  render(<AlertsSection value={[{ when: 'slowResponses', channel: 'ops', thresholdMs: 100 }]} onChange={onChange} />);
  const field = screen.getByRole('spinbutton') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0][0].thresholdMs;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('2e3');
  expect(actual).toBe(2000);
});

it('preserves the numeric input for thresholdPct', () => {
  const onChange = vi.fn();
  render(<AlertsSection value={[{ when: 'highCpu', channel: 'ops', thresholdPct: 60 }]} onChange={onChange} />);
  const field = screen.getByRole('spinbutton') as HTMLInputElement;
  function edit(value: string) {
    onChange.mockClear();
    fireEvent.change(field, { target: { value } });
    expect(field.type).toBe('number');
    expect(onChange).toHaveBeenCalledOnce();
    return onChange.mock.calls[0]![0][0].thresholdPct;
  }
  expect(edit('4')).toBe(4);
  const actual = edit('9e1');
  expect(actual).toBe(90);
});
