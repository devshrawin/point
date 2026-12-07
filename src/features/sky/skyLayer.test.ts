import { describe, expect, it } from 'vitest';
import { makeProjector } from './project';
import { brightLimbAngle } from './skyLayer';

const cam = { hfovDeg: 60, width: 600, height: 800 };

describe('brightLimbAngle', () => {
  it('northern sky: moon due south, sun to the west -> lit limb faces screen right (and a bit down)', () => {
    const proj = makeProjector({ heading: 180, pitch: 30, roll: 0 }, cam);
    const a = brightLimbAngle(proj, { az: 180, alt: 40 }, { az: 250, alt: 5 })!;
    expect(Math.cos(a)).toBeGreaterThan(0.8);
    expect(Math.sin(a)).toBeGreaterThan(0); // down on screen (y grows downward)
  });
  it('southern sky: moon due north, sun to the west -> lit limb faces screen LEFT (the "waxing = right" rule fails here)', () => {
    const proj = makeProjector({ heading: 0, pitch: 30, roll: 0 }, cam);
    const a = brightLimbAngle(proj, { az: 0, alt: 40 }, { az: 270, alt: 5 })!;
    expect(Math.cos(a)).toBeLessThan(-0.8);
  });
  it('sun straight below the moon -> lit limb faces down', () => {
    const proj = makeProjector({ heading: 90, pitch: 20, roll: 0 }, cam);
    const a = brightLimbAngle(proj, { az: 90, alt: 20 }, { az: 90, alt: -30 })!;
    expect(Math.sin(a)).toBeGreaterThan(0.99);
  });
  it('rolling the phone rotates the lit side with the picture', () => {
    const lvl = makeProjector({ heading: 90, pitch: 20, roll: 0 }, cam);
    const rolled = makeProjector({ heading: 90, pitch: 20, roll: 90 }, cam);
    const a0 = brightLimbAngle(lvl, { az: 90, alt: 20 }, { az: 90, alt: -30 })!;
    const a1 = brightLimbAngle(rolled, { az: 90, alt: 20 }, { az: 90, alt: -30 })!;
    expect(Math.abs(Math.atan2(Math.sin(a1 - a0), Math.cos(a1 - a0)))).toBeCloseTo(Math.PI / 2, 1);
  });
  it('new/full moon (sun on the moon axis) has no direction', () => {
    const proj = makeProjector({ heading: 90, pitch: 20, roll: 0 }, cam);
    expect(brightLimbAngle(proj, { az: 90, alt: 20 }, { az: 90, alt: 20 })).toBeNull();
  });
});
