"""Public OpenTelemetry API; no SDK, exporter or global provider configured here."""

from opentelemetry import metrics, trace

INSTRUMENTATION_SCOPE = "uknow.core"


def get_tracer() -> trace.Tracer:
    """Get the Core tracer without installing a provider."""
    return trace.get_tracer(INSTRUMENTATION_SCOPE)


def get_meter() -> metrics.Meter:
    """Get the Core meter without installing a provider."""
    return metrics.get_meter(INSTRUMENTATION_SCOPE)
