import { describe, expect, it } from 'vitest';
import { distToBox, pickNearest } from './pick';

const mk = (id: string, top: number) => ({ id, left: 100, top, width: 80, height: 18 });
const col = [mk('a', 100), mk('b', 122), mk('c', 144)]; // 22 px pitch

describe('pickNearest', () => {
  it('inside a box picks it', () => expect(pickNearest(140, 131, col)).toBe('b'));
  it('gap tap goes to the nearest neighbour, not the first', () => {
    expect(pickNearest(140, 119.5, col)).toBe('a'); // 1.5 below a, 2.5 above b
    expect(pickNearest(140, 120.5, col)).toBe('b');
  });
  it('slop above and below the stack, none beyond 22 px', () => {
    expect(pickNearest(140, 100 - 21, col)).toBe('a');
    expect(pickNearest(140, 100 - 23, col)).toBeNull();
    expect(pickNearest(140, 162 + 21, col)).toBe('c');
    expect(pickNearest(300, 110, col)).toBeNull();
  });
  it('corner distance is euclidean', () => {
    expect(distToBox(100 - 15, 100 - 15, col[0]!)).toBeCloseTo(21.2, 1);
    expect(pickNearest(85, 85, col)).toBe('a');
    expect(pickNearest(80, 80, col)).toBeNull();
  });
  it('empty list', () => expect(pickNearest(1, 1, [])).toBeNull());
});
