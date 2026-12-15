import { describe, expect, it } from 'vitest';
import { HeadingSmoother, RouteProgressError } from '../src/index.js';

describe('HeadingSmoother', () => {
  it('adopts the first heading directly', () => {
    const s = new HeadingSmoother();
    expect(s.state).toBeNull();
    expect(s.update(123)).toEqual({ headingDeg: 123, rotationDeg: 123 });
  });

  it('turns through north the short way (350° -> 10°)', () => {
    const s = new HeadingSmoother({ alpha: 0.5 });
    s.update(350);
    let previous = 350;
    for (let i = 0; i < 20; i++) {
      const state = s.update(10);
      if (state === null) throw new Error('unreachable');
      expect(state.rotationDeg).toBeGreaterThanOrEqual(previous);
      expect(state.rotationDeg).toBeLessThanOrEqual(370);
      previous = state.rotationDeg;
    }
    expect(s.rotationDeg).toBeCloseTo(370, 3);
    expect(s.headingDeg).toBeCloseTo(10, 3);
  });

  it('turns back through north the short way (10° -> 350°)', () => {
    const s = new HeadingSmoother({ alpha: 1 });
    s.update(10);
    expect(s.update(350)).toEqual({ headingDeg: 350, rotationDeg: -10 });
  });

  it('tracks cumulative unwrapped rotation over full circles', () => {
    const s = new HeadingSmoother({ alpha: 1 });
    const rotations = [0, 90, 180, 270, 0, 90].map((h) => s.update(h)?.rotationDeg);
    expect(rotations).toEqual([0, 90, 180, 270, 360, 450]);
    expect(s.headingDeg).toBe(90);
  });

  it('holds on null (stationary vehicle)', () => {
    const s = new HeadingSmoother();
    expect(s.update(null)).toBeNull();
    s.update(45);
    expect(s.update(null)).toEqual({ headingDeg: 45, rotationDeg: 45 });
  });

  it('applies a deadband', () => {
    const s = new HeadingSmoother({ alpha: 1, deadbandDeg: 5 });
    s.update(100);
    expect(s.update(103)?.headingDeg).toBe(100);
    expect(s.update(110)?.headingDeg).toBe(110);
  });

  it('uses a time constant when provided', () => {
    const s = new HeadingSmoother({ timeConstantMs: 1000 });
    s.update(0);
    const state = s.update(90, 1000);
    expect(state?.headingDeg).toBeCloseTo(90 * (1 - Math.exp(-1)), 6);
    // Without elapsed time it falls back to alpha.
    const t = new HeadingSmoother({ timeConstantMs: 1000, alpha: 1 });
    t.update(0);
    expect(t.update(90)?.headingDeg).toBe(90);
  });

  it('jumpTo snaps without spinning and reset forgets', () => {
    const s = new HeadingSmoother({ alpha: 1 });
    s.update(350);
    s.update(10); // rotation 370
    expect(s.jumpTo(300)).toEqual({ headingDeg: 300, rotationDeg: 300 });
    s.reset();
    expect(s.state).toBeNull();
  });

  it('validates options and inputs', () => {
    expect(() => new HeadingSmoother({ alpha: 0 })).toThrow(RouteProgressError);
    expect(() => new HeadingSmoother({ alpha: 1.5 })).toThrow(RouteProgressError);
    expect(() => new HeadingSmoother({ timeConstantMs: 0 })).toThrow(RouteProgressError);
    expect(() => new HeadingSmoother().update(Number.NaN)).toThrow(RouteProgressError);
    expect(() => new HeadingSmoother().update(1, -5)).toThrow(RouteProgressError);
  });
});
