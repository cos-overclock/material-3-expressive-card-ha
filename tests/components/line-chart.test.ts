// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../src/components/m3e-line-chart';
import type { M3eLineChart } from '../../src/components/m3e-line-chart';
import { $, settle } from '../helpers/dom';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function chartWithLateData(): Promise<M3eLineChart> {
  const chart = document.createElement('m3e-line-chart') as M3eLineChart;
  document.body.appendChild(chart);
  await settle(chart);
  chart.values = [10, 20, 30, 40, 50];
  await settle(chart);
  return chart;
}

describe('m3e-line-chart reveal', () => {
  it('is not left clipped after the wipe-in, without needing another update', async () => {
    const animate = vi.fn();
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.spyOn(HTMLElement.prototype, 'animate').mockImplementation(animate);
    const chart = await chartWithLateData();
    expect($(chart, '.line')).not.toBeNull();
    expect($(chart, '.plot')!.classList.contains('hidden')).toBe(false);
    expect(animate).toHaveBeenCalledTimes(1);

    // Later data morphs the line; it doesn't wipe in again.
    chart.values = [50, 40, 30, 20, 10];
    await settle(chart);
    expect($(chart, '.plot')!.classList.contains('hidden')).toBe(false);
    expect(animate).toHaveBeenCalledTimes(1);
  });

  it('shows the chart at once with reduced motion', async () => {
    const animate = vi.fn();
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.spyOn(HTMLElement.prototype, 'animate').mockImplementation(animate);
    const chart = await chartWithLateData();
    expect($(chart, '.line')).not.toBeNull();
    expect($(chart, '.plot')!.classList.contains('hidden')).toBe(false);
    expect(animate).not.toHaveBeenCalled();
  });
});
