"""OpenTelemetry for the OCR service: traces, metrics and logs over OTLP.

Same switches and rules as the Go server (docs/operations.md, "Telemetry"):
off unless SHOP_TELEMETRY=on AND an OTLP endpoint is set, and nothing about the
receipt (text, image, file name) is ever attached to anything.
"""

import contextlib
import logging
import os
import time

log = logging.getLogger("shop.ocr")


def _env(name: str) -> str:
    return os.environ.get(name, "").strip()


def enabled() -> bool:
    if _env("SHOP_TELEMETRY").lower() != "on" or _env("OTEL_SDK_DISABLED").lower() == "true":
        return False
    return any(_env(f"OTEL_EXPORTER_OTLP_{s}ENDPOINT") for s in ("", "TRACES_", "METRICS_", "LOGS_"))


def _wanted(signal: str) -> bool:
    if _env(f"OTEL_{signal}_EXPORTER").lower() == "none":
        return False
    return bool(_env("OTEL_EXPORTER_OTLP_ENDPOINT") or _env(f"OTEL_EXPORTER_OTLP_{signal}_ENDPOINT"))


def _exporter(signal: str, module: str, name: str):
    protocol = _env(f"OTEL_EXPORTER_OTLP_{signal}_PROTOCOL") or _env("OTEL_EXPORTER_OTLP_PROTOCOL")
    kind = "grpc" if protocol == "grpc" else "http"
    mod = __import__(f"opentelemetry.exporter.otlp.proto.{kind}.{module}", fromlist=[name])
    return getattr(mod, name)()  # endpoint, headers and timeout come from the OTEL_* variables


class Telemetry:
    """A no-op until setup() succeeds."""

    def __init__(self) -> None:
        self.tracer = None
        self.duration = None
        self.logger = None
        self._providers = []

    def setup(self) -> None:
        if not enabled():
            return
        # compose passes unset variables as empty strings, which the SDK reads as values
        for key in [k for k, v in os.environ.items() if k.startswith("OTEL_") and not v.strip()]:
            del os.environ[key]

        from opentelemetry.sdk.resources import Resource

        resource = Resource.create({"service.name": "shop-ocr"})
        if _wanted("TRACES"):
            from opentelemetry.sdk.trace import TracerProvider
            from opentelemetry.sdk.trace.export import BatchSpanProcessor
            from opentelemetry.sdk.trace.sampling import ParentBased, TraceIdRatioBased

            ratio = float(_env("SHOP_TELEMETRY_SAMPLE") or 0.1)
            traces = TracerProvider(resource=resource, sampler=ParentBased(TraceIdRatioBased(ratio)))
            traces.add_span_processor(BatchSpanProcessor(_exporter("TRACES", "trace_exporter", "OTLPSpanExporter")))
            self.tracer = traces.get_tracer("shop.ocr")
            self._providers.append(traces)
        if _wanted("METRICS"):
            from opentelemetry.sdk.metrics import MeterProvider
            from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader

            reader = PeriodicExportingMetricReader(_exporter("METRICS", "metric_exporter", "OTLPMetricExporter"))
            metrics = MeterProvider(resource=resource, metric_readers=[reader])
            self.duration = metrics.get_meter("shop.ocr").create_histogram("shop.ocr.duration", unit="s")
            self._providers.append(metrics)
        if _env("SHOP_TELEMETRY_LOGS").lower() == "on" and _wanted("LOGS"):
            from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
            from opentelemetry.sdk._logs.export import BatchLogRecordProcessor

            logs = LoggerProvider(resource=resource)
            logs.add_log_record_processor(BatchLogRecordProcessor(_exporter("LOGS", "_log_exporter", "OTLPLogExporter")))
            # Only this logger is exported, and it only ever gets fixed messages.
            log.addHandler(LoggingHandler(logger_provider=logs))
            log.setLevel(logging.INFO)
            self.logger = log
            self._providers.append(logs)

    def shutdown(self) -> None:
        for provider in self._providers:
            provider.shutdown()

    @contextlib.contextmanager
    def request(self, headers):
        """Server span for POST /ocr, continuing the caller's trace; records duration and outcome."""
        start = time.perf_counter()
        outcome, error = "ok", None
        with self._span("POST /ocr", headers) as span:
            try:
                yield span
            except Exception as exc:
                # The class name only: messages can quote file contents.
                outcome, error = "error", type(exc).__name__
                if span:
                    from opentelemetry.trace import StatusCode

                    span.set_attribute("error.type", error)
                    span.set_status(StatusCode.ERROR)
                raise
            finally:
                if span:
                    span.set_attribute("shop.outcome", outcome)
                if self.duration:
                    self.duration.record(time.perf_counter() - start, {"shop.outcome": outcome})
                if self.logger:
                    if error:
                        self.logger.error("ocr failed")
                    else:
                        self.logger.info("ocr done")

    @contextlib.contextmanager
    def _span(self, name: str, headers=None):
        if not self.tracer:
            yield None
            return
        from opentelemetry.propagate import extract
        from opentelemetry.trace import SpanKind

        kwargs = {}
        if headers is not None:
            kwargs = {"context": extract(headers), "kind": SpanKind.SERVER}
        with self.tracer.start_as_current_span(name, record_exception=False, set_status_on_exception=False, **kwargs) as span:
            yield span

    def step(self, name: str):
        """Child span for one named step."""
        return self._span(name)


telemetry = Telemetry()
