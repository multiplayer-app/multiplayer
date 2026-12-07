import { PrometheusExporter } from '@opentelemetry/exporter-prometheus'
import { MeterProvider } from '@opentelemetry/sdk-metrics'
import opentelemetry from '@opentelemetry/api'
import { getResource } from './helpers'
import {
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
  OTEL_EXPORTER_OTLP_METRICS_PORT,
  OTLP_METRICS_ENABLED,
} from '../config'

let exporter: any = false

if (OTLP_METRICS_ENABLED) {
  exporter = new PrometheusExporter({
    host: '0.0.0.0',
    endpoint: OTEL_EXPORTER_OTLP_METRICS_ENDPOINT,
    port: OTEL_EXPORTER_OTLP_METRICS_PORT,
  })
}

const meterProvider = new MeterProvider({
  ...exporter ? { readers: [exporter] } : {},
  resource: getResource(),
})

opentelemetry.metrics.setGlobalMeterProvider(new MeterProvider())

export const createCounter = (counterName: string) => {
  const counter = meterProvider.getMeter('default')
    .createCounter(counterName)

  return counter
}

export const createHistogram = (
  histogramName: string,
  attributes: { unit?: string, description?: string } = {},
) => {
  const histogram = meterProvider.getMeter('default')
    .createHistogram(
      histogramName,
      attributes,
    )


  return histogram
}

// Read on every collection; a value that cannot be told (undefined) is left out
export const createObservableGauge = (
  gaugeName: string,
  observe: () => Promise<number | undefined> | number | undefined,
  attributes: { unit?: string, description?: string } = {},
) => {
  const gauge = meterProvider.getMeter('default')
    .createObservableGauge(gaugeName, attributes)

  gauge.addCallback(async (result) => {
    const value = await observe()

    if (value !== undefined) {
      result.observe(value)
    }
  })

  return gauge
}
