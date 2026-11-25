import { css, html, nothing, type PropertyValues } from 'lit';
import { state } from 'lit/decorators.js';
import { M3eBaseCard, type BaseCardConfig } from './base-card';
import { field, listOf, idsToObjects } from '../editor/form-helpers';
import { checkOneOf, type Issue } from '../editor/validate';
import { isUnavailable, numState } from '../ha/helpers';
import { addSeries, kwh, loadSources, range, statChanges, sum, type EnergyDevice, type EnergySources } from '../ha/energy';
import { FetchTracker, type FetchView } from '../ha/fetch-state';
import type { HassEntity, HomeAssistant, LovelaceGridOptions } from '../ha/types';
import type { Accent } from '../theme/tokens';
import { define } from '../components/define';
import type { GroupOption } from '../components/m3e-button-group';
import '../components/m3e-shape';
import '../components/m3e-icon';
import '../components/m3e-rolling-text';
import '../components/m3e-button-group';
import '../components/m3e-fetch-status';

export type PeriodKind = 'day' | 'week' | 'month';

export interface EnergyCardConfig extends BaseCardConfig {
  title?: string;
  /** Current house consumption (W or kW). */
  power_entity?: string;
  solar_power_entity?: string;
  /** Battery state of charge (%). */
  battery_entity?: string;
  /** Grid power: positive while buying, negative while selling. */
  grid_power_entity?: string;
  /** Devices broken out in the chart (statistic ids). Default: the 3 largest from the energy settings. */
  devices?: (string | (EnergyDevice & { color?: Accent }))[];
  /** Override the energy settings' sources (statistic ids). */
  sources?: Partial<Record<'grid_in' | 'grid_out' | 'solar' | 'battery_in' | 'battery_out', string | string[]>>;
  /** Show the chart. Default true. */
  show_chart?: boolean;
  /** Default period shown by the chart ('day' | 'week' | 'month'). Default 'day'. */
  period?: PeriodKind;
  /** Show the period selector buttons (日 / 週 / 月). Default true. */
  show_period_selector?: boolean;
  /** Show the left Y-axis and horizontal grid lines. Default false. */
  show_y_axis?: boolean;
}

const PERIODS: GroupOption[] = [
  { value: 'day', label: '日', ariaLabel: '今日' },
  { value: 'week', label: '週', ariaLabel: '今週' },
  { value: 'month', label: '月', ariaLabel: '今月' },
];
const WEEKDAYS = ['月', '火', '水', '木', '金', '土', '日'];
const DELTA_PREFIX: Record<PeriodKind, string> = { day: '昨日より', week: '先週より', month: '先月より' };
const EMPTY_TEXT: Record<PeriodKind, string> = {
  day: '今日の記録はまだありません',
  week: '今週の記録はまだありません',
  month: '今月の記録はまだありません',
};
const DEVICE_COLORS: Accent[] = ['lavender', 'sky', 'teal', 'pink', 'mauve', 'peach'];
const REFRESH_MS = 5 * 60_000;

interface PeriodData {
  kind: PeriodKind;
  start: Date;
  currentIdx: number;
  devices: { stat: string; name: string; color: Accent; values: number[] }[];
  other: number[];
  solar: number[];
  battery: number[];
  consumption: number[];
  /** Current period vs previous period up to the same bucket, as a ratio − 1. */
  change?: number;
  hasSolar: boolean;
  hasBattery: boolean;
  solarEntity?: string;
  batteryEntity?: string;
}

const isEmptyData = (d: PeriodData) => sum(d.consumption) === 0 && sum(d.solar) === 0 && sum(d.battery) === 0;

/** Consumption per bucket: what came in minus what went out. */
function consumptionSeries(data: Record<string, number[]>, s: EnergySources, n: number): number[] {
  const inflow = addSeries(data, [...s.grid_in, ...s.solar, ...s.battery_out], n);
  const outflow = addSeries(data, [...s.grid_out, ...s.battery_in], n);
  const hasSources = s.grid_in.length + s.solar.length + s.battery_out.length > 0;
  if (!hasSources) return addSeries(data, s.devices.map((d) => d.stat), n);
  return inflow.map((v, i) => Math.max(0, v - outflow[i]));
}

function kw(s: HassEntity | undefined): number | undefined {
  const v = numState(s);
  if (v === undefined) return undefined;
  const unit = String(s?.attributes.unit_of_measurement ?? 'kW');
  return unit === 'W' ? v / 1000 : unit === 'MW' ? v * 1000 : v;
}

/** A tick that gives one or two grid lines each way: 0.25, 0.5, 1, 2, 5 kWh… */
function niceTick(max: number): number {
  const steps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 50];
  return steps.find((s) => max / s <= 1.6) ?? 100;
}

/**
 * Energy overview: current consumption, solar / battery / grid tiles and a
 * diverging hourly chart of today — consumption stacked upward by device,
 * supply (solar, battery discharge) downward.
 *
 * Motion: the power value rolls; the bolt cookie turns slowly while solar is
 * producing; bars grow out of the zero line on the default spatial spring,
 * staggered by hour; tapping an hour lifts it and reads it out.
 */
export class M3eEnergyCard extends M3eBaseCard<EnergyCardConfig> {
  static override accentHint = '消費電力のアイコンと期間の切り替えボタンの色を変えます。太陽光・蓄電池・買電のタイルとグラフの色は変わりません。';

  @state() private period: PeriodKind = 'day';
  @state() private selected: number | null = null;
  private configuredPeriod?: PeriodKind;
  private cache = new Map<PeriodKind, { at: number; data: PeriodData; empty: boolean }>();
  private attempted = new Map<PeriodKind, number>();
  private lastConfigKey?: string;
  private readonly fetch = new FetchTracker<PeriodData>(this, {
    label: 'm3e-energy-card',
    isEmpty: isEmptyData,
  });
  /** idle → growing (zero height) → grown (staggered transition) → settled. */
  @state() private growth: 'idle' | 'growing' | 'grown' | 'settled' = 'idle';
  private growthRaf = 0;
  private growthTimer?: ReturnType<typeof setTimeout>;

  static override styles = [
    M3eBaseCard.styles,
    css`
      .card {
        padding: 20px;
        display: flex;
        flex-direction: column;
        gap: 16px;
      }
      .now {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .label {
        font: 400 14px / 20px var(--m3e-font-plain);
        color: var(--m3-on-surface-variant);
      }
      .power {
        display: flex;
        align-items: baseline;
        gap: 6px;
        cursor: pointer;
      }
      .power .v {
        font: 600 52px / 60px var(--m3e-font-brand);
        letter-spacing: -1.5px;
        font-variant-numeric: tabular-nums;
      }
      .power .u {
        font: 400 22px / 28px var(--m3e-font-brand);
        color: var(--m3-on-surface-variant);
      }
      .now m3e-shape {
        --m3e-shape-color: var(--accent-fill);
        color: var(--accent-on-fill);
        --m3e-icon-size: 30px;
      }
      .tiles {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(0, 1fr));
        gap: 8px;
      }
      .tile {
        padding: 10px 14px 12px;
        border-radius: 16px;
        background: var(--accent-container);
        color: var(--accent-on-container);
        cursor: pointer;
        transition:
          background-color var(--m3e-effects-default),
          border-radius var(--m3e-spatial-fast);
      }
      .tile:active {
        border-radius: 24px;
      }
      .tile .k {
        display: flex;
        align-items: center;
        gap: 4px;
        font: 500 13px / 18px var(--m3e-font-plain);
      }
      .tile .k m3e-icon {
        --m3e-icon-size: 16px;
      }
      .tile .v {
        font: 600 18px / 26px var(--m3e-font-brand);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .chart-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .chart-head.plain {
        align-items: baseline;
        gap: 8px;
      }
      .chart-meta {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      m3e-button-group {
        --m3e-group-height: 40px;
        --m3e-group-radius: 12px;
        --m3e-group-selected-radius: 20px;
        --m3e-group-gap: 2px;
        --m3e-group-font-size: 14px;
        width: 120px;
        flex: none;
      }
      .chart-title {
        font: 500 16px / 24px var(--m3e-font-plain);
      }
      .delta {
        font: 500 13px / 18px var(--m3e-font-brand);
        color: var(--acc-green);
        white-space: nowrap;
        font-variant-numeric: tabular-nums;
      }
      .delta.up {
        color: var(--acc-peach);
      }
      .plot {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr);
        grid-template-rows: var(--chart-h) auto;
        column-gap: 8px;
        row-gap: 8px;
        padding-top: 16px;
      }
      .plot.no-y {
        grid-template-columns: minmax(0, 1fr);
        column-gap: 0;
        padding-top: 6px;
      }
      .yaxis {
        grid-column: 1;
        grid-row: 1;
        position: relative;
        min-width: 28px;
      }
      .yaxis .unit,
      .ytick {
        position: absolute;
        right: 0;
        font: 400 10px / 12px var(--m3e-font-brand);
        color: var(--m3-on-surface-variant);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .yaxis .unit {
        top: -14px;
        font-size: 10px;
      }
      .ytick {
        transform: translateY(-50%);
      }
      .grid-lines {
        grid-column: 2;
        grid-row: 1;
        position: relative;
        pointer-events: none;
      }
      .gline {
        position: absolute;
        left: 0;
        right: 0;
        border-top: 1px dashed color-mix(in srgb, var(--m3-on-surface) 14%, transparent);
      }
      .bars-area {
        grid-column: 2;
        grid-row: 1;
        position: relative;
      }
      .plot.no-y .bars-area {
        grid-column: 1;
      }
      .zero-line {
        position: absolute;
        left: 0;
        right: 0;
        height: 1px;
        background: color-mix(in srgb, var(--m3-outline) 45%, transparent);
        pointer-events: none;
      }
      .cols {
        position: absolute;
        inset: 0;
        display: grid;
        gap: 3px;
      }
      .col {
        position: relative;
        transition: opacity var(--m3e-effects-fast);
      }
      .col.selected {
        z-index: 3;
      }
      .cols.has-selection .col:not(.selected) {
        opacity: 0.35;
      }
      .bar-btn {
        all: unset;
        box-sizing: border-box;
        position: absolute;
        inset: 0;
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
      }
      .bar-btn:disabled {
        cursor: default;
      }
      .bar-btn:focus-visible {
        outline: 2px solid var(--accent-fill);
        outline-offset: 2px;
        border-radius: 6px;
      }
      .stack {
        position: absolute;
        left: 0;
        right: 0;
        display: flex;
        gap: 2px;
        transform: scaleY(1);
        transition: transform var(--m3e-spatial-fast);
      }
      .stack.up {
        flex-direction: column-reverse;
        transform-origin: bottom;
      }
      .stack.down {
        flex-direction: column;
        transform-origin: top;
      }
      .cols.growing .stack {
        transform: scaleY(0);
      }
      .cols.grown .stack {
        transition: transform var(--m3e-spatial-default);
      }
      .col.selected .stack.up {
        transform: translateY(-2px);
      }
      .col.selected .stack.down {
        transform: translateY(2px);
      }
      .seg {
        min-height: 2px;
        border-radius: 6px;
        background: var(--c);
      }
      .future {
        position: absolute;
        left: 0;
        right: 0;
        height: 3px;
        margin-top: -1.5px;
        border-radius: 2px;
        background: var(--m3-surface-highest);
        opacity: 0.55;
      }
      .now-dot {
        position: absolute;
        left: 50%;
        width: 4px;
        height: 4px;
        border-radius: 50%;
        background: var(--accent-fill);
        transform: translate(-50%, -50%);
        pointer-events: none;
      }
      .tip {
        position: absolute;
        bottom: calc(100% + 6px);
        z-index: 4;
        min-width: 164px;
        padding: 8px 10px;
        border-radius: 14px;
        background: var(--m3-inverse-surface);
        color: var(--m3-inverse-on-surface);
        box-shadow: 0 6px 18px rgba(0, 0, 0, 0.24);
        display: flex;
        flex-direction: column;
        gap: 3px;
        font: 400 11px / 15px var(--m3e-font-plain);
        white-space: nowrap;
      }
      .tip.left {
        left: 0;
      }
      .tip.right {
        right: 0;
      }
      .tip.center {
        left: 50%;
        transform: translateX(-50%);
      }
      .tip-head {
        font: 600 11px / 15px var(--m3e-font-brand);
        opacity: 0.85;
        margin-bottom: 1px;
      }
      .tip-row {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .tip-dot {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        flex: none;
        background: var(--c);
      }
      .tip-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .tip-val {
        font: 500 11px / 15px var(--m3e-font-brand);
        font-variant-numeric: tabular-nums;
      }
      .tip-sep {
        height: 1px;
        background: color-mix(in srgb, var(--m3-inverse-on-surface) 18%, transparent);
        margin: 3px 0;
      }
      .axis {
        grid-column: 2;
        grid-row: 2;
        display: grid;
        gap: 3px;
        font: 400 12px / 16px var(--m3e-font-plain);
        color: var(--m3-on-surface-variant);
      }
      .plot.no-y .axis {
        grid-column: 1;
      }
      .axis span {
        white-space: nowrap;
        justify-self: start;
      }
      .axis span.end {
        justify-self: end;
      }
      .plot[data-period='week'] .cols,
      .plot[data-period='week'] .axis {
        gap: 8px;
      }
      .plot[data-period='week'] .seg {
        border-radius: 10px;
      }
      .plot[data-period='week'] .axis span {
        justify-self: center;
      }
      .plot[data-period='month'] .cols,
      .plot[data-period='month'] .axis {
        gap: 2px;
      }
      .plot[data-period='month'] .seg {
        border-radius: 5px;
      }
      .summary {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }
      .sgroup {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .shead {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
        padding: 0 4px;
      }
      .stitle {
        font: 500 12px / 16px var(--m3e-font-plain);
        color: var(--m3-on-surface-variant);
      }
      .stotal {
        font: 500 12px / 16px var(--m3e-font-brand);
        color: var(--m3-on-surface-variant);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .srows {
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .srow {
        display: flex;
        align-items: center;
        gap: 10px;
        min-height: 40px;
        padding: 0 14px;
        border-radius: 6px;
        background: var(--m3-surface-high);
        font: 400 13px / 18px var(--m3e-font-plain);
      }
      .srow:first-child {
        border-top-left-radius: 16px;
        border-top-right-radius: 16px;
      }
      .srow:last-child {
        border-bottom-left-radius: 16px;
        border-bottom-right-radius: 16px;
      }
      .srow.clickable {
        cursor: pointer;
        transition: background-color var(--m3e-effects-fast);
      }
      .srow.clickable:hover {
        background: var(--m3-surface-highest);
      }
      .srow.clickable:focus-visible {
        outline: 2px solid var(--accent-fill);
        outline-offset: 2px;
      }
      .dot {
        width: 10px;
        height: 10px;
        border-radius: 50%;
        flex: none;
        background: var(--c);
      }
      .sname {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .sval {
        font: 500 13px / 18px var(--m3e-font-brand);
        color: var(--m3-on-surface);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      /* ---- compact density (phones and tablets) ---- */
      :host([compact]) .card {
        padding: 16px;
        gap: 12px;
      }
      :host([compact]) .label {
        font: 400 13px / 18px var(--m3e-font-plain);
      }
      :host([compact]) .power .v {
        font: 600 40px / 46px var(--m3e-font-brand);
      }
      :host([compact]) .power .u {
        font: 400 18px / 24px var(--m3e-font-brand);
      }
      :host([compact]) .now m3e-shape {
        --m3e-icon-size: 24px;
      }
      :host([compact]) .tile {
        padding: 8px 10px 10px;
        border-radius: 14px;
      }
      :host([compact]) .tile .k {
        font: 500 12px / 16px var(--m3e-font-plain);
      }
      :host([compact]) .tile .v {
        font: 600 16px / 22px var(--m3e-font-brand);
      }
      :host([compact]) .chart-title {
        font: 500 15px / 22px var(--m3e-font-plain);
      }
      :host([compact]) m3e-button-group {
        --m3e-group-height: 36px;
        width: 104px;
      }
      :host([compact]) .cols,
      :host([compact]) .axis {
        gap: 2px;
      }
      :host([compact]) .plot[data-period='week'] .cols,
      :host([compact]) .plot[data-period='week'] .axis {
        gap: 6px;
      }
      :host([compact]) .plot[data-period='month'] .cols,
      :host([compact]) .plot[data-period='month'] .axis {
        gap: 1.5px;
      }
      :host([compact]) .stack {
        gap: 1.5px;
      }
      :host([compact]) .axis {
        font: 400 11px / 14px var(--m3e-font-plain);
      }
      :host([compact]) .srow {
        min-height: 36px;
        padding: 0 12px;
        font: 400 12px / 16px var(--m3e-font-plain);
      }
      :host([compact]) .sval {
        font: 500 12px / 16px var(--m3e-font-brand);
      }
    `,
  ];

  static getStubConfig(hass: { states: Record<string, { attributes: Record<string, unknown> }> }) {
    const power = Object.keys(hass.states).find((id) => hass.states[id].attributes.device_class === 'power');
    return { type: 'custom:m3e-energy-card', power_entity: power };
  }

  static getConfigForm() {
    return {
      schema: [
        { name: 'power_entity', selector: { entity: { domain: 'sensor', device_class: 'power' } } },
        { name: 'solar_power_entity', selector: { entity: { domain: 'sensor', device_class: 'power' } } },
        { name: 'battery_entity', selector: { entity: { domain: 'sensor', device_class: 'battery' } } },
        { name: 'grid_power_entity', selector: { entity: { domain: 'sensor', device_class: 'power' } } },
        { name: 'show_chart', default: true, selector: { boolean: {} } },
        { name: 'period', selector: { select: { options: ['day', 'week', 'month'] } } },
        { name: 'show_period_selector', default: true, selector: { boolean: {} } },
        { name: 'show_y_axis', default: false, selector: { boolean: {} } },
        listOf('devices', { stat: field.entity('エネルギーのセンサー（統計 ID）', { domain: 'sensor' }, true), name: field.text('名前'), color: field.accent() }, 'name', 'stat'),
      ],
      toForm: (c: Record<string, unknown>) => idsToObjects(c, 'devices', 'stat'),
    };
  }

  static override validateConfig(c: Record<string, unknown>): Issue[] {
    return checkOneOf(c, 'period', ['day', 'week', 'month'], '期間');
  }

  protected normalizeConfig(config: EnergyCardConfig): EnergyCardConfig {
    if (config.period !== this.configuredPeriod) {
      this.configuredPeriod = config.period;
      this.period = config.period ?? 'day';
      this.selected = null;
      this.resetGrowth();
    }
    return config;
  }

  /** willUpdate refetches once REFRESH_MS has passed; the clock makes sure it runs. */
  protected override clockInterval(): number {
    return 60_000;
  }

  protected watchedEntities(): string[] {
    const c = this.config;
    return [c.power_entity, c.solar_power_entity, c.battery_entity, c.grid_power_entity].filter(Boolean) as string[];
  }

  override getGridOptions(): LovelaceGridOptions {
    return { columns: 12, rows: 'auto', min_columns: 6 };
  }

  override getCardSize(): number {
    return this.config.show_chart === false ? 3 : 9;
  }

  private configKey(): string {
    return JSON.stringify([this.config.sources, this.config.devices]);
  }

  protected override willUpdate(changed: PropertyValues<this>): void {
    super.willUpdate(changed);
    if (this.config.show_chart === false || !this.hass) return;
    const cfgKey = this.configKey();
    if (cfgKey !== this.lastConfigKey) {
      this.lastConfigKey = cfgKey;
      this.cache.clear();
      this.attempted.clear();
      this.selected = null;
      this.fetch.reset();
      this.resetGrowth();
    }
    const last = this.attempted.get(this.period);
    if ((last === undefined || Date.now() - last > REFRESH_MS) && !this.fetch.isLoading(this.period)) this.load(this.period);
  }

  private readonly retry = () => this.load(this.period);

  private async load(kind: PeriodKind): Promise<void> {
    const hass = this.hass;
    const config = this.config;
    if (!hass || !config) return;
    this.attempted.set(kind, Date.now());
    const applied = await this.fetch.run(
      kind,
      () => this.fetchPeriod(hass, config, kind),
      (data) => {
        this.cache.set(kind, { at: Date.now(), data, empty: isEmptyData(data) });
        if (kind === this.period) this.resetGrowth();
      },
    );
    if (!applied && (this.fetch.key !== kind || this.fetch.status === 'idle')) this.attempted.delete(kind);
  }

  private async fetchPeriod(hass: HomeAssistant, config: EnergyCardConfig, kind: PeriodKind): Promise<PeriodData> {
    const src = await loadSources(hass, { ...config.sources });
    const now = new Date();
    const { start, end, period, buckets } = range(kind, now);
    const currentIdx = kind === 'day' ? now.getHours() : kind === 'week' ? (now.getDay() + 6) % 7 : now.getDate() - 1;
    const prevStart =
      kind === 'day'
        ? new Date(start.getTime() - 86400_000)
        : kind === 'week'
          ? new Date(start.getTime() - 7 * 86400_000)
          : new Date(start.getFullYear(), start.getMonth() - 1, 1);
    const prevBuckets = kind === 'day' ? 24 : kind === 'week' ? 7 : Math.round((start.getTime() - prevStart.getTime()) / 86400_000);
    const prevSrc = { ...src, devices: [] };
    const flowIds = [...src.grid_in, ...src.grid_out, ...src.solar, ...src.battery_in, ...src.battery_out];
    const [cur, prev] = await Promise.all([
      statChanges(hass, [...new Set([...flowIds, ...src.devices.map((d) => d.stat)])], start, end, period, buckets),
      statChanges(hass, flowIds, prevStart, start, period, prevBuckets),
    ]);
    const consumption = consumptionSeries(cur, src, buckets);
    // Devices to break out: configured, else the three largest in this period.
    const configured = config.devices?.map((d) => (typeof d === 'string' ? { stat: d } : d));
    const picked = (configured ?? [...src.devices].sort((a, b) => sum(cur[b.stat] ?? []) - sum(cur[a.stat] ?? [])).slice(0, 3)) as (EnergyDevice & {
      color?: Accent;
    })[];
    if (configured) {
      const extra = await statChanges(hass, configured.map((d) => d.stat).filter((id) => !cur[id]), start, end, period, buckets);
      Object.assign(cur, extra);
    }
    const devices = picked.map((d, i) => ({
      stat: d.stat,
      name: d.name ?? (hass.states[d.stat]?.attributes.friendly_name as string) ?? d.stat,
      color: d.color ?? DEVICE_COLORS[i % DEVICE_COLORS.length],
      values: cur[d.stat] ?? Array(buckets).fill(0),
    }));
    const other = consumption.map((v, i) => Math.max(0, v - devices.reduce((a, d) => a + d.values[i], 0)));
    const soFar = sum(consumption.slice(0, currentIdx + 1));
    const prevSoFar = sum(consumptionSeries(prev, prevSrc, prevBuckets).slice(0, Math.min(currentIdx, prevBuckets - 1) + 1));
    return {
      kind,
      start,
      currentIdx,
      devices,
      other,
      solar: addSeries(cur, src.solar, buckets),
      battery: addSeries(cur, src.battery_out, buckets),
      consumption,
      change: prevSoFar > 0 ? soFar / prevSoFar - 1 : undefined,
      hasSolar: src.solar.length > 0,
      hasBattery: src.battery_out.length > 0,
      solarEntity: src.solar[0],
      batteryEntity: src.battery_out[0],
    };
  }

  private statusView(): FetchView {
    if (this.fetch.key === this.period) return this.fetch.view;
    const cached = this.cache.get(this.period);
    return cached ? { status: cached.empty ? 'empty' : 'ok', updatedAt: cached.at, hasData: true } : { status: 'idle', hasData: false };
  }

  private choose(kind: PeriodKind): void {
    if (kind === this.period) return;
    this.period = kind;
    this.selected = null;
    this.resetGrowth();
  }

  private stopGrowthTimers(): void {
    cancelAnimationFrame(this.growthRaf);
    this.growthRaf = 0;
    clearTimeout(this.growthTimer);
    this.growthTimer = undefined;
  }

  private resetGrowth(): void {
    this.stopGrowthTimers();
    this.growth = 'idle';
  }

  override disconnectedCallback(): void {
    if (this.fetch.status === 'loading' && this.fetch.key) this.attempted.delete(this.fetch.key as PeriodKind);
    super.disconnectedCallback();
    this.stopGrowthTimers();
  }

  protected override updated(changed: PropertyValues<this>): void {
    super.updated(changed);
    // First data: render at zero height, then let the bars grow on the next frame.
    if (this.cache.has(this.period) && this.growth === 'idle') {
      this.growth = 'growing';
      this.growthRaf = requestAnimationFrame(() => {
        this.growthRaf = requestAnimationFrame(() => {
          this.growthRaf = 0;
          this.growth = 'grown';
          clearTimeout(this.growthTimer);
          this.growthTimer = setTimeout(() => (this.growth = 'settled'), 1200);
        });
      });
    }
  }

  protected override defaultAccent(): Accent {
    return 'green';
  }

  private renderTiles() {
    const c = this.config;
    const tiles = [];
    const solar = kw(this.stateObj(c.solar_power_entity));
    if (c.solar_power_entity)
      tiles.push(html`<div class="tile" data-accent="yellow" @click=${() => this.moreInfo(c.solar_power_entity)}>
        <p class="k"><m3e-icon icon="solar-power"></m3e-icon>太陽光</p>
        <p class="v">${solar === undefined ? '—' : `${solar.toFixed(2)} kW`}</p>
      </div>`);
    const bat = numState(this.stateObj(c.battery_entity));
    if (c.battery_entity)
      tiles.push(html`<div class="tile" data-accent="green" @click=${() => this.moreInfo(c.battery_entity)}>
        <p class="k"><m3e-icon icon="battery-full"></m3e-icon>蓄電池</p>
        <p class="v">${bat === undefined ? '—' : `${Math.round(bat)}%`}</p>
      </div>`);
    const grid = kw(this.stateObj(c.grid_power_entity));
    if (c.grid_power_entity) {
      const selling = grid !== undefined && grid < 0;
      tiles.push(html`<div class="tile" data-accent=${selling ? 'blue' : 'peach'} @click=${() => this.moreInfo(c.grid_power_entity)}>
        <p class="k"><m3e-icon icon="bolt"></m3e-icon>${selling ? '売電' : '買電'}</p>
        <p class="v">${grid === undefined ? '—' : `${Math.abs(grid).toFixed(2)} kW`}</p>
      </div>`);
    }
    return tiles.length ? html`<div class="tiles">${tiles}</div>` : nothing;
  }

  private bucketMeta(d: PeriodData, i: number): { tipHead: string; ariaLabel: string } {
    if (d.kind === 'day') return { tipHead: `${i}:00 – ${i + 1}:00`, ariaLabel: `${i}時` };
    const date = new Date(d.start.getTime() + i * 86400_000);
    const md = `${date.getMonth() + 1}/${date.getDate()}`;
    const wd = d.kind === 'week' ? WEEKDAYS[i] : WEEKDAYS[(date.getDay() + 6) % 7];
    return { tipHead: `${md}（${wd}）`, ariaLabel: `${date.getMonth() + 1}月${date.getDate()}日` };
  }

  private renderTooltip(d: PeriodData, i: number) {
    const n = d.consumption.length;
    const align = i / n < 0.3 ? 'left' : i / n > 0.7 ? 'right' : 'center';
    const fmt = (v: number) => (d.kind === 'day' || v < 1 ? v.toFixed(2) : kwh(v));
    const { tipHead } = this.bucketMeta(d, i);
    const upItems = [
      ...d.devices.map((dev) => ({ name: dev.name, v: dev.values[i], color: `var(--acc-${dev.color})` })),
      { name: 'その他', v: d.other[i], color: 'var(--m3-outline)' },
    ].filter((x) => x.v > 0.0005);
    const solar = d.solar[i];
    const battery = d.battery[i];
    const hasSupply = solar > 0.0005 || battery > 0.0005;
    return html`<div class="tip ${align}" role="status">
      <div class="tip-head">${tipHead}</div>
      ${upItems.length
        ? upItems.map(
            (x) => html`<div class="tip-row">
              <span class="tip-dot" style="--c:${x.color}"></span>
              <span class="tip-name">${x.name}</span>
              <span class="tip-val">${fmt(x.v)} kWh</span>
            </div>`,
          )
        : html`<div class="tip-row">
            <span class="tip-name">消費</span>
            <span class="tip-val">0.00 kWh</span>
          </div>`}
      ${hasSupply
        ? html`<div class="tip-sep"></div>
            ${solar > 0.0005
              ? html`<div class="tip-row">
                  <span class="tip-dot" style="--c:var(--acc-yellow)"></span>
                  <span class="tip-name">太陽光</span>
                  <span class="tip-val">${fmt(solar)} kWh</span>
                </div>`
              : nothing}
            ${battery > 0.0005
              ? html`<div class="tip-row">
                  <span class="tip-dot" style="--c:var(--acc-green)"></span>
                  <span class="tip-name">蓄電池（放電）</span>
                  <span class="tip-val">${fmt(battery)} kWh</span>
                </div>`
              : nothing}`
        : nothing}
    </div>`;
  }

  private renderAxis(d: PeriodData, n: number) {
    return Array.from({ length: n }, (_, i) => {
      if (d.kind === 'week') return html`<span>${WEEKDAYS[i]}</span>`;
      if (d.kind === 'month') {
        return i === 0 || i === 7 || i === 14 || i === 21
          ? html`<span>${i + 1}日</span>`
          : i === n - 1
            ? html`<span class="end">${n}日</span>`
            : html`<span></span>`;
      }
      return i === 0 || i === 6 || i === 12 || i === 18
        ? html`<span>${i}時</span>`
        : i === 23
          ? html`<span class="end">24時</span>`
          : html`<span></span>`;
    });
  }

  private renderChart(d: PeriodData) {
    const n = d.consumption.length;
    const up = d.consumption.map((_, i) => d.devices.reduce((a, dev) => a + dev.values[i], 0) + d.other[i]);
    const down = d.solar.map((v, i) => v + d.battery[i]);
    const maxUp = Math.max(0.1, ...up);
    const maxDown = Math.max(0, ...down);
    const hasDown = maxDown > 0;
    const H = hasDown ? (this.compact ? 176 : 228) : this.compact ? 140 : 180;
    const ZERO_GAP = hasDown ? 3 : 0;
    const tick = niceTick(Math.max(maxUp, maxDown));
    const topVal = Math.max(maxUp * 1.12, tick);
    const bottomVal = hasDown ? Math.max(maxDown * 1.12, tick) : 0;
    const usableH = H - ZERO_GAP * 2;
    const pxPer = usableH / (topVal + bottomVal);
    const zero = hasDown ? topVal * pxPer + ZERO_GAP : H;
    const showY = this.config.show_y_axis === true;
    const upTickY = zero - ZERO_GAP - tick * pxPer;
    const downTickY = zero + ZERO_GAP + tick * pxPer;
    const growthCls = this.growth === 'growing' ? 'growing' : this.growth === 'grown' ? 'grown' : '';
    const delay = (i: number) => (this.growth === 'grown' ? `transition-delay:${i * 18}ms` : '');
    const colsStyle = `grid-template-columns:repeat(${n}, minmax(0, 1fr))`;
    const plotLabel =
      d.kind === 'day' ? '今日の時間ごとの消費と供給' : d.kind === 'week' ? '今週の日ごとの消費と供給' : '今月の日ごとの消費と供給';

    return html`<div class="plot ${showY ? '' : 'no-y'}" data-period=${d.kind} style="--chart-h:${H}px" aria-label=${plotLabel}>
      ${showY
        ? html`<div class="yaxis" aria-hidden="true">
              <span class="unit">kWh</span>
              <span class="ytick" style="top:${upTickY}px">+${tick}</span>
              <span class="ytick" style="top:${zero}px">0</span>
              ${hasDown ? html`<span class="ytick" style="top:${downTickY}px">−${tick}</span>` : nothing}
            </div>
            <div class="grid-lines" aria-hidden="true">
              <div class="gline" style="top:${upTickY}px"></div>
              ${hasDown ? html`<div class="gline" style="top:${downTickY}px"></div>` : nothing}
            </div>`
        : nothing}
      <div class="bars-area">
        <div class="zero-line" style="top:${zero}px"></div>
        <div class="cols ${growthCls} ${this.selected !== null ? 'has-selection' : ''}" style=${colsStyle}>
          ${Array.from({ length: n }, (_, i) => {
            const future = i > d.currentIdx;
            const selected = this.selected === i && !future;
            const { ariaLabel } = this.bucketMeta(d, i);
            const upParts = [
              ...d.devices.map((dev) => ({ v: dev.values[i], color: `var(--acc-${dev.color})` })),
              { v: d.other[i], color: 'var(--m3-outline)' },
            ].filter((s) => s.v > 0.0005);
            const downParts = [
              { v: d.solar[i], color: 'var(--acc-yellow)' },
              { v: d.battery[i], color: 'var(--acc-green)' },
            ].filter((s) => s.v > 0.0005);
            const upTotal = up[i];
            const downTotal = down[i];
            const upStackTotal = upParts.reduce((a, s) => a + s.v, 0);
            const downStackTotal = downParts.reduce((a, s) => a + s.v, 0);
            return html`<div class="col ${i === d.currentIdx ? 'current' : ''} ${selected ? 'selected' : ''}">
              <button
                type="button"
                class="bar-btn"
                ?disabled=${future}
                aria-label=${ariaLabel}
                aria-pressed=${future ? nothing : String(selected)}
                @click=${(e: Event) => {
                  e.stopPropagation();
                  this.selected = this.selected === i || future ? null : i;
                }}
              >
                ${future
                  ? html`<div class="future" style="top:${zero}px"></div>`
                  : html`${upTotal > 0 && upParts.length
                        ? html`<div
                            class="stack up"
                            style="bottom:${hasDown ? H - zero + ZERO_GAP : 0}px;height:${Math.max(4, upTotal * pxPer)}px;${delay(i)}"
                          >
                            ${upParts.map((s) => html`<div class="seg" style="--c:${s.color};flex:${s.v / upStackTotal} 1 0"></div>`)}
                          </div>`
                        : nothing}
                      ${downTotal > 0 && downParts.length
                        ? html`<div class="stack down" style="top:${zero + ZERO_GAP}px;height:${Math.max(4, downTotal * pxPer)}px;${delay(i)}">
                            ${downParts.map((s) => html`<div class="seg" style="--c:${s.color};flex:${s.v / downStackTotal} 1 0"></div>`)}
                          </div>`
                        : nothing}
                      ${i === d.currentIdx ? html`<div class="now-dot" style="top:${zero}px"></div>` : nothing}`}
              </button>
              ${selected ? this.renderTooltip(d, i) : nothing}
            </div>`;
          })}
        </div>
      </div>
      <div class="axis" aria-hidden="true" style=${colsStyle}>${this.renderAxis(d, n)}</div>
    </div>`;
  }

  private renderSummaryRow(label: string, total: number, color: string, entity?: string) {
    const clickable = Boolean(entity && this.hass?.states[entity]);
    return html`<div
      class="srow ${clickable ? 'clickable' : ''}"
      tabindex=${clickable ? '0' : nothing}
      role=${clickable ? 'button' : nothing}
      @click=${clickable ? () => this.moreInfo(entity) : nothing}
      @keydown=${clickable
        ? (e: KeyboardEvent) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              this.moreInfo(entity);
            }
          }
        : nothing}
    >
      <span class="dot" style="--c:${color}"></span>
      <span class="sname">${label}</span>
      <span class="sval">${kwh(total)} kWh</span>
    </div>`;
  }

  private renderSummary(d: PeriodData) {
    return html`<div class="summary">
      <div class="sgroup">
        <div class="shead">
          <span class="stitle">消費 ↑</span>
          <span class="stotal">${kwh(sum(d.consumption))} kWh</span>
        </div>
        <div class="srows">
          ${d.devices.map((dev) => this.renderSummaryRow(dev.name, sum(dev.values), `var(--acc-${dev.color})`, dev.stat))}
          ${this.renderSummaryRow('その他', sum(d.other), 'var(--m3-outline)')}
        </div>
      </div>
      ${d.hasSolar || d.hasBattery
        ? html`<div class="sgroup">
            <div class="shead">
              <span class="stitle">供給 ↓</span>
              <span class="stotal">${kwh(sum(d.solar) + sum(d.battery))} kWh</span>
            </div>
            <div class="srows">
              ${d.hasSolar ? this.renderSummaryRow('太陽光', sum(d.solar), 'var(--acc-yellow)', d.solarEntity) : nothing}
              ${d.hasBattery ? this.renderSummaryRow('蓄電池（放電）', sum(d.battery), 'var(--acc-green)', d.batteryEntity) : nothing}
            </div>
          </div>`
        : nothing}
    </div>`;
  }

  private headline(d: PeriodData) {
    if (d.change === undefined) return nothing;
    const pct = Math.round(d.change * 100);
    return html`<span class="delta ${pct > 0 ? 'up' : ''}">${DELTA_PREFIX[d.kind]} ${pct > 0 ? '+' : pct < 0 ? '−' : '±'}${Math.abs(pct)}%</span>`;
  }

  protected renderCard() {
    const c = this.config;
    const ps = this.stateObj(c.power_entity);
    const p = kw(ps);
    const solarOn = (kw(this.stateObj(c.solar_power_entity)) ?? 0) > 0.05;
    const d = this.cache.get(this.period)?.data;
    const showSelector = c.show_period_selector !== false;
    const chartTitle = this.period === 'day' ? '時間ごとの消費と供給' : '日ごとの消費と供給';
    return html`<div
      class="card"
      @click=${() => {
        if (this.selected !== null) this.selected = null;
      }}
      @keydown=${(e: KeyboardEvent) => {
        if (e.key === 'Escape' && this.selected !== null) {
          e.stopPropagation();
          this.selected = null;
        }
      }}
    >
      ${c.power_entity
        ? html`<div class="now">
            <div @click=${() => this.moreInfo(c.power_entity)} class="${isUnavailable(ps) ? 'unavailable' : ''}">
              <p class="label">${c.title ?? '現在の消費電力'}</p>
              <p class="power">
                <span class="v"><m3e-rolling-text .text=${p === undefined ? '—' : p.toFixed(2)}></m3e-rolling-text></span><span class="u">kW</span>
              </p>
            </div>
            <m3e-shape shape="cookie12" size=${this.compact ? 48 : 64} ?spin=${solarOn}><m3e-icon icon="bolt"></m3e-icon></m3e-shape>
          </div>`
        : nothing}
      ${this.renderTiles()}
      ${c.show_chart === false
        ? nothing
        : html`${showSelector
              ? html`<div class="chart-head">
                  <div class="chart-meta">
                    <span class="chart-title">${chartTitle}</span>
                    ${d ? this.headline(d) : nothing}
                  </div>
                  <m3e-button-group
                    data-accent=${c.color ?? 'green'}
                    label="期間"
                    .options=${PERIODS}
                    .value=${this.period}
                    @select=${(e: CustomEvent) => this.choose(e.detail.value)}
                  ></m3e-button-group>
                </div>`
              : html`<div class="chart-head plain">
                  <span class="chart-title">${chartTitle}</span>
                  ${d ? this.headline(d) : nothing}
                </div>`}
            ${d ? html`${this.renderChart(d)}${this.renderSummary(d)}` : nothing}
            <m3e-fetch-status
              .view=${this.statusView()}
              subject="電力量の記録"
              emptyText=${EMPTY_TEXT[this.period]}
              @retry=${this.retry}
            ></m3e-fetch-status>`}
    </div>`;
  }
}

define('m3e-energy-card', M3eEnergyCard);
