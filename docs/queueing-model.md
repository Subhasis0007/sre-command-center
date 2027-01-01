# Queueing model notes

The queueing / capacity tool estimates mean response time with a single-server-equivalent M/M/1 model:

- mean response time = service time / (1 - utilization)
- mean queue wait = mean response time - service time
- headroom = service rate x (1 - utilization), in requests per second

## How to read the result

Mean wait grows sharply as utilization approaches 1, so a small increase in arrival rate near saturation can add far more latency than the same increase at moderate utilization. The estimate is a mean, not a p95 or p99 latency.

## Assumptions and limits

The model assumes Poisson arrivals, exponentially distributed service times, and a steady state with utilization below 1. Bursty traffic, heavy-tailed service times, retries, autoscaling delays, and downstream contention can make real tail latency much worse than this estimate. Use it for capacity headroom planning, then validate the chosen utilization target with load tests and production latency percentiles.
