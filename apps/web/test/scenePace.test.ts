import { expect, it } from 'vitest';
import { drawsInSoftware, watchPace } from '../src/scene/pace.js';

it('knows a computer that draws on its processor', () => {
  expect(drawsInSoftware('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)')).toBe(true);
  expect(drawsInSoftware('Mesa/X.org, llvmpipe (LLVM 15.0.7, 256 bits)')).toBe(true);
  expect(drawsInSoftware('ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11)')).toBe(true);
  expect(drawsInSoftware('ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)')).toBe(false);
  expect(drawsInSoftware('Apple M2')).toBe(false);
});

it('gives the animation up when frames keep coming late, not for a hiccup', () => {
  const slow = watchPace();
  expect(Array.from({ length: 8 }, () => slow(400))).toEqual([...Array(7).fill(false), true]);
  const fine = watchPace();
  const mixed = [500, 500, 500, ...Array(20).fill(16), 300, 300, ...Array(20).fill(33)];
  expect(mixed.map((gap) => fine(gap)).some(Boolean)).toBe(false);
});
