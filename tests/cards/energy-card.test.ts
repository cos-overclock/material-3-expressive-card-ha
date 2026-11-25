// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { M3eEnergyCard } from '../../src/cards/energy-card';
import '../../src/cards/energy-flow-card';
import '../../src/cards/energy-sankey-card';
import { $, $$, deferred, ent, mockHass, mount, quietWarnings, settle, text } from '../helpers/dom';

afterEach(() => {
  document.body.innerHTML = '';
});

const prefs = { energy_sources: [{ type: 'grid', flow_from: [{ stat_energy_from: 'sensor.grid_in' }], flow_to: [] }], device_consumption: [] };

describe('m3e-energy-flow-card', () => {
  it('shows a failure (not an empty chart) when the energy settings can’t be read, and retries', async () => {
    const warn = quietWarnings();
    // A fresh connection object per test: the energy settings are cached per connection.
    const hass = mockHass([], { connection: {} as never });
    hass.callWS.mockImplementation(async (msg: { type: string }) => {
      if (msg.type === 'energy/get_prefs') throw new Error('offline');
      return {};
    });
    const card = await mount('m3e-energy-flow-card', {}, hass);
    expect(text($(card, 'm3e-fetch-status'))).toContain('電力量の記録を取得できませんでした');
    expect(text(card)).not.toContain('読み込んでいます');

    hass.callWS.mockImplementation(async (msg: { type: string; statistic_ids?: string[] }) => {
      if (msg.type === 'energy/get_prefs') return prefs;
      return { 'sensor.grid_in': [{ start: Date.now(), change: 1.5 }] };
    });
    $(card, 'm3e-fetch-status', 'button.retry')!.click();
    await settle(card);
    expect($(card, '.flow')).not.toBeNull();
    expect(text($(card, 'm3e-fetch-status'))).toMatch(/\d+:\d\d 更新/);
    warn.mockRestore();
  });

  it('fetches again when the period changes', async () => {
    const hass = mockHass([], { connection: {} as never });
    hass.callWS.mockImplementation(async (msg: { type: string }) => (msg.type === 'energy/get_prefs' ? prefs : {}));
    const card = await mount('m3e-energy-flow-card', {}, hass);
    const stats = () => hass.callWS.mock.calls.filter(([m]) => (m as { type: string }).type === 'recorder/statistics_during_period');
    expect(stats()).toHaveLength(1);
    card.setConfig({ type: 'custom:m3e-energy-flow-card', period: 'month' });
    await settle(card);
    expect(stats()).toHaveLength(2);
    expect((stats()[1][0] as { period: string }).period).toBe('day');
    expect(text(card)).toContain('今月の合計');
  });

  it('refetches on reconnect when disconnected mid-fetch', async () => {
    const hass = mockHass([], { connection: {} as never });
    const slow = deferred<unknown>();
    hass.callWS.mockImplementation((msg: { type: string }) => {
      if (msg.type === 'energy/get_prefs') return Promise.resolve(prefs);
      return hass.callWS.mock.calls.filter(([m]) => (m as { type: string }).type !== 'energy/get_prefs').length === 1
        ? slow.promise
        : Promise.resolve({ 'sensor.grid_in': [{ start: Date.now(), change: 2.0 }] });
    });
    const card = await mount('m3e-energy-flow-card', {}, hass);
    card.remove();
    slow.resolve({});
    await settle(card);
    document.body.appendChild(card);
    await settle(card);
    expect($(card, '.flow')).not.toBeNull();
  });
});

describe('m3e-energy-sankey-card', () => {
  it('invalidates cache on config change and refetches after disconnect mid-fetch', async () => {
    const hass = mockHass([], { connection: {} as never });
    const slow = deferred<unknown>();
    let statCalls = 0;
    hass.callWS.mockImplementation((msg: { type: string }) => {
      if (msg.type === 'energy/get_prefs') return Promise.resolve(prefs);
      statCalls++;
      if (statCalls === 1) return slow.promise;
      return Promise.resolve({ 'sensor.grid_in': [{ start: Date.now(), change: 3.0 }], 'sensor.ac': [{ start: Date.now(), change: 1.0 }] });
    });
    const card = await mount('m3e-energy-sankey-card', { areas: [{ name: 'A', devices: ['sensor.ac'] }] }, hass);
    card.remove();
    slow.resolve({});
    await settle(card);
    document.body.appendChild(card);
    await settle(card);
    expect(statCalls).toBe(2);
    expect(text(card)).toContain('A');

    card.setConfig({ type: 'custom:m3e-energy-sankey-card', areas: [{ name: 'B', devices: ['sensor.ac'] }] });
    await settle(card);
    expect(statCalls).toBe(3);
    expect(text(card)).toContain('B');
  });
});

describe('m3e-energy-card', () => {
  const fullPrefs = {
    energy_sources: [
      { type: 'grid', flow_from: [{ stat_energy_from: 'sensor.grid_in' }], flow_to: [] },
      { type: 'solar', stat_energy_from: 'sensor.solar' },
      { type: 'battery', stat_energy_from: 'sensor.battery_out', stat_energy_to: 'sensor.battery_in' },
    ],
    device_consumption: [{ stat_consumption: 'sensor.ac', name: 'エアコン' }],
  };

  function setupHass() {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const t0 = startOfDay.getTime();
    const hass = mockHass(
      [ent('sensor.ac', '1.2'), ent('sensor.solar', '1.5'), ent('sensor.battery_out', '0.5')],
      { connection: {} as never },
    );
    hass.callWS.mockImplementation(async (msg: { type: string; start_time?: string }) => {
      if (msg.type === 'energy/get_prefs') return fullPrefs;
      if (msg.start_time === startOfDay.toISOString()) {
        return {
          'sensor.grid_in': [{ start: t0, change: 2.0 }],
          'sensor.solar': [{ start: t0, change: 1.5 }],
          'sensor.battery_out': [{ start: t0, change: 0.5 }],
          'sensor.ac': [{ start: t0, change: 1.2 }],
        };
      }
      return {};
    });
    return hass;
  }

  it('renders diverging stacked bars and bottom summary groups', async () => {
    const card = await mount('m3e-energy-card', {}, setupHass());
    const firstCol = $$(card, '.col')[0];
    expect(firstCol.querySelectorAll('.stack.up .seg')).toHaveLength(2);
    expect(firstCol.querySelectorAll('.stack.down .seg')).toHaveLength(2);
    const summaryText = text($(card, '.summary'));
    expect(summaryText).toContain('消費');
    expect(summaryText).toContain('エアコン');
    expect(summaryText).toContain('その他');
    expect(summaryText).toContain('供給');
    expect(summaryText).toContain('太陽光');
    expect(summaryText).toContain('蓄電池（放電）');
  });

  it('hides the Y-axis by default and shows .yaxis and .grid-lines when show_y_axis is true', async () => {
    const card = await mount('m3e-energy-card', {}, setupHass());
    expect($(card, '.yaxis')).toBeNull();
    expect($(card, '.grid-lines')).toBeNull();
    expect($(card, '.plot.no-y')).not.toBeNull();

    card.setConfig({ type: 'custom:m3e-energy-card', show_y_axis: true });
    await settle(card);
    expect($(card, '.yaxis')).not.toBeNull();
    expect($(card, '.grid-lines')).not.toBeNull();
    expect($(card, '.plot.no-y')).toBeNull();
  });

  it('opens the floating tooltip on bar click and closes it on second click or outside click', async () => {
    const card = await mount('m3e-energy-card', {}, setupHass());
    expect($(card, '.tip')).toBeNull();

    const firstBar = $$(card, '.bar-btn')[0];
    firstBar.click();
    await settle(card);
    const tip = $(card, '.tip');
    expect(tip).not.toBeNull();
    expect(text(tip)).toContain('0:00 – 1:00');
    expect(text(tip)).toContain('エアコン');
    expect(text(tip)).toContain('太陽光');

    firstBar.click();
    await settle(card);
    expect($(card, '.tip')).toBeNull();

    firstBar.click();
    await settle(card);
    expect($(card, '.tip')).not.toBeNull();

    $(card, '.chart-head')!.click();
    await settle(card);
    expect($(card, '.tip')).toBeNull();
  });

  it('requests daily statistics and renders 7 weekly bars when period is "week"', async () => {
    const hass = setupHass();
    const card = await mount('m3e-energy-card', { period: 'week' }, hass);
    const stats = hass.callWS.mock.calls.filter(([m]) => (m as { type: string }).type === 'recorder/statistics_during_period');
    expect(stats.length).toBeGreaterThanOrEqual(1);
    expect((stats[0][0] as { period: string }).period).toBe('day');
    expect($$(card, '.col')).toHaveLength(7);
    expect(text($(card, '.chart-head'))).toContain('日ごとの消費と供給');
    expect($$(card, '.axis span').map((s) => text(s))).toEqual(['月', '火', '水', '木', '金', '土', '日']);
  });

  it('switches period, bar count, and X-axis labels when clicking the week/month buttons', async () => {
    const card = await mount('m3e-energy-card', {}, setupHass());
    expect($$(card, '.col')).toHaveLength(24);

    const buttons = [...$(card, 'm3e-button-group')!.shadowRoot!.querySelectorAll('button')];
    buttons.find((b) => text(b) === '週')!.click();
    await settle(card);
    expect($$(card, '.col')).toHaveLength(7);
    expect($$(card, '.axis span').map((s) => text(s))).toEqual(['月', '火', '水', '木', '金', '土', '日']);

    buttons.find((b) => text(b) === '月')!.click();
    await settle(card);
    const now = new Date();
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    expect($$(card, '.col')).toHaveLength(daysInMonth);
    const monthLabels = $$(card, '.axis span').map((s) => text(s)).filter(Boolean);
    expect(monthLabels).toEqual(['1日', '8日', '15日', '22日', `${daysInMonth}日`]);
  });

  it('hides the period selector when show_period_selector is false', async () => {
    const card = await mount('m3e-energy-card', { show_period_selector: false }, setupHass());
    expect($(card, 'm3e-button-group')).toBeNull();
    expect($(card, '.chart-head.plain')).not.toBeNull();
  });

  it('returns an error from validateConfig for an invalid period', () => {
    const issues = M3eEnergyCard.validateConfig({ period: 'year' });
    expect(issues.some((i) => i.path === 'period' && i.level === 'error')).toBe(true);
    expect(M3eEnergyCard.validateConfig({ period: 'week' })).toEqual([]);
  });
});
