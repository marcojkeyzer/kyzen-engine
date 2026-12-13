import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameBudget } from '../src/engine/renderer/three/FrameBudget.ts';

const frames = (budget, ms, count) => {
  for (let i = 0; i < count; i++) budget.sample(ms);
};

test('adaptive resolution ignores spikes and lowers sustained GPU load in steps', () => {
  const budget = new FrameBudget();
  frames(budget, 12, 16);
  budget.sample(100);
  frames(budget, 12, 16);
  assert.equal(budget.scale, 1);
  frames(budget, 30, 24);
  assert.ok(budget.scale < 1 && budget.scale > 0.5);
  frames(budget, 50, 100);
  assert.equal(budget.scale, 0.5);
});

test('adaptive resolution recovers slowly, respects the manual limit and resets cleanly', () => {
  const budget = new FrameBudget();
  budget.reset(0.8);
  frames(budget, 35, 60);
  assert.equal(budget.scale, 0.5);
  frames(budget, 7, 10);
  assert.equal(budget.scale, 0.5);
  frames(budget, 7, 110);
  assert.equal(budget.scale, 0.8);
  budget.reset(0.65);
  frames(budget, Number.NaN, 25);
  assert.equal(budget.scale, 0.65);
});
