import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { DialogSectionRow } from '@/components/dialog/dialog-section'

import { useNearViewport } from '../../../../../aurora/src/v2/hooks/use-near-viewport'
import type { ChartInstance } from '../../../../../aurora/src/v2/widgets/chart'
import type { UsageTotals } from '../../../../../server/src/core/insights/insights-contract'

import { InsightsDataDisclosure } from './insights-data-disclosure'

export const INSIGHTS_NUMBER = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const AXIS_NUMBER = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 })
export const INSIGHTS_DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

interface MetricRange {
  min: number
  max: number
}

export interface InsightsSeries {
  label: string
  values: (number | null)[]
  ranges?: (MetricRange | null)[]
  previous?: boolean
}

interface InsightsChartProps {
  title: string
  description?: string | undefined
  labels: string[]
  details?: string[]
  series: InsightsSeries[]
  unit?: string
  kind?: 'line' | 'bar' | 'pie'
  stacked?: boolean
  percent?: boolean
  horizontal?: boolean
  dataTable?: boolean
  activePoint?: number
  selectPoint?: (index: number) => void
  renderPeriod?: (label: string, index: number) => ReactNode
}

export function metricRatio(total: number, samples: number): number | null {
  return samples > 0 ? total / samples : null
}

/**
 * Weighs cache share by input tokens on requests with compatible reported counts.
 */
export function cacheShare(totals: UsageTotals): number | null {
  return metricRatio(totals.cacheComparableCachedTokens * 100, totals.cacheComparableInputTokens)
}

export function formatMetric(value: number | null | undefined, unit = ''): string {
  return value == null ? '—' : `${INSIGHTS_NUMBER.format(value)}${unit}`
}

function formatRange(range: MetricRange | null | undefined, unit: string): string {
  return range ? `(${INSIGHTS_NUMBER.format(range.min)}–${INSIGHTS_NUMBER.format(range.max)}${unit})` : ''
}

export function metricSeconds(value: number | null | undefined): number | null {
  return value == null ? null : value / 1_000
}

/**
 * Uses Aurora’s chart engine and exposes the same data to keyboard and screen-reader users.
 */
export function InsightsChart({
  title, description, labels, details, series, unit = '', kind = 'line', stacked = false, percent = false,
  horizontal = false, dataTable = true, activePoint, selectPoint, renderPeriod
}: InsightsChartProps) {
  const { ref: figure, visible } = useNearViewport<HTMLElement>({ once: false })
  const root = useRef<HTMLDivElement>(null)
  const chart = useRef<ChartInstance>(null)
  const [failed, setFailed] = useState(false)
  // Keep legend choices when scrolling releases and recreates the canvas.
  const [selected, setSelected] = useState<Record<string, boolean>>()
  const hasValues = series.some(({ values }) => values.some((value) => value !== null))
  const pieValues = kind === 'pie' ? series[0]?.values : undefined
  const pieTotal = pieValues?.reduce<number>((total, value) => total + (value ?? 0), 0) ?? 0
  const option = useMemo(() => {
    if (kind === 'pie') {
      return {
        tooltip: { trigger: 'item', formatter: '{b}\n{c} calls ({d}%)' },
        legend: { type: 'scroll', bottom: 0, selected },
        series: [{
          type: 'pie', radius: ['40%', '68%'], center: ['50%', '45%'], label: { show: false },
          data: labels.map((name, index) => ({ name, value: pieValues?.[index] ?? 0 }))
        }]
      }
    }

    const categoryAxis = { type: 'category', data: labels, boundaryGap: kind === 'bar',
      ...(horizontal ? { inverse: true } : {}),
      axisLabel: horizontal ? { width: 120, overflow: 'truncate', interval: 0 } : { hideOverlap: true } }
    const valueAxis = { type: 'value', min: 0, ...(percent ? { max: 100 } : {}),
      axisLabel: { formatter: (value: number) => `${AXIS_NUMBER.format(value)}${unit}` } }
    const showLegend = dataTable || series.length > 1

    return {
      tooltip: {
        trigger: 'axis', confine: true, valueFormatter: (value: number | null) => formatMetric(value, unit),
        ...(details ? { formatter: (points: { dataIndex: number, seriesIndex: number, seriesName: string, value: number | null }[]) =>
          [details[points[0]?.dataIndex ?? 0],
            ...points.map(({ seriesName, seriesIndex, dataIndex, value }) =>
              `${seriesName}  ${formatMetric(value, unit)} ${formatRange(series[seriesIndex]?.ranges?.[dataIndex], unit)}`
            )].join('\n') } : {})
      },
      legend: { show: showLegend, type: 'scroll', bottom: 0, selected },
      grid: { left: 10, right: 18, top: 12, bottom: showLegend ? 36 : 12, containLabel: true },
      xAxis: horizontal ? valueAxis : categoryAxis,
      yAxis: horizontal ? categoryAxis : valueAxis,
      series: series.map((item) => ({
        name: item.label, data: activePoint === undefined ? item.values : item.values.map((value, index) =>
          index === activePoint && value !== null ? { value, symbolSize: 13 } : value), type: kind,
        ...(horizontal ? { barMaxWidth: 18 } : {}),
        ...(stacked ? { stack: 'total' } : {}),
        ...(kind === 'line' ? {
          symbol: 'circle', symbolSize: 6, showSymbol: true, showAllSymbol: selectPoint ? true : 'auto'
        } : {}),
        ...(kind === 'line' && !item.previous ? { areaStyle: {} } : {}),
        ...(item.previous ? { lineStyle: { type: 'dashed' }, itemStyle: { opacity: 0.65 } } : {})
      }))
    }
  }, [activePoint, dataTable, details, horizontal, kind, labels, percent, pieValues, selected, selectPoint, series, stacked, unit])

  const optionRef = useRef(option)
  const pointSelection = useRef(selectPoint)
  const selectable = selectPoint !== undefined
  useEffect(() => {
    optionRef.current = option
    chart.current?.setOption(option)
  }, [option])
  useEffect(() => {
    pointSelection.current = selectPoint
  }, [selectPoint])

  useEffect(() => {
    const element = root.current
    if (!visible || !hasValues || !element) {
      return
    }

    let active = true
    let theme: MutationObserver | undefined
    void import('../../../../../aurora/src/v2/widgets/chart-engine')
      .then(({ chartEngine }) => active ? chartEngine.create(element, optionRef.current, 'insights') : undefined)
      .then((instance) => {
        if (!instance) {
          return
        }
        if (!active) {
          instance.dispose()
          return
        }

        chart.current = instance
        instance.setOption(optionRef.current)
        instance.on('legendselectchanged', (event) => {
          if (event && typeof event === 'object' && 'selected' in event) {
            setSelected(event.selected as Record<string, boolean>)
          }
        })
        if (selectable) {
          instance.on('click', (event) => {
            if (event && typeof event === 'object' && 'dataIndex' in event && typeof event.dataIndex === 'number') {
              pointSelection.current?.(event.dataIndex)
            }
          })
        }
        setFailed(false)
        theme = new MutationObserver(() => instance.refresh())
        theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] })
      })
      .catch(() => {
        if (active) {
          setFailed(true)
        }
      })

    return () => {
      active = false
      theme?.disconnect()
      chart.current?.dispose()
      chart.current = null
    }
  }, [hasValues, selectable, visible])

  return <DialogSectionRow>
    <figure ref={figure} className="insights-trend" aria-label={title}>
      <figcaption className="dialog-section-row-copy">
        <h4 className="dialog-section-row-title">{title}</h4>
        {description && <p>{description}</p>}
      </figcaption>
      {hasValues && (dataTable || !failed)
        ? <div ref={root} className="insights-chart-canvas" role="img" aria-label={title}
          style={horizontal ? { height: Math.max(108, labels.length * 26 + 50) } : undefined} />
        : <p className="insights-empty">{dataTable ? 'No measurements in this period.' : failed
          ? 'I couldn’t draw this chart.' : 'I have no measurements here.'}</p>}
      {hasValues && dataTable && <InsightsDataDisclosure tableLabel={`${title} data`} defaultOpen={failed}
        label={failed ? 'Chart unavailable · view data' : 'View data'}>
        <thead><tr><th scope="col">{kind === 'pie' ? 'Category' : 'Period or sample'}</th>
          {series.map(({ label }) => <th key={label} scope="col">{label}</th>)}
          {pieValues && <th scope="col">Share</th>}</tr></thead>
        <tbody>{labels.map((label, index) => <tr key={`${label}-${index}`}>
          <th scope="row">{renderPeriod?.(label, index) ?? details?.[index] ?? label}</th>
          {series.map((item) => <td key={item.label}>
            {formatMetric(item.values[index], unit)}
            {item.ranges?.[index] && <small>{formatRange(item.ranges[index], unit)}</small>}
          </td>)}
          {pieValues && <td>{formatMetric(metricRatio((pieValues[index] ?? 0) * 100, pieTotal), '%')}</td>}
        </tr>)}</tbody>
      </InsightsDataDisclosure>}
    </figure>
  </DialogSectionRow>
}
