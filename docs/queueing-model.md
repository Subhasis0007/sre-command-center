# Queueing model notes

The queueing / capacity tool estimates mean response time with a single-server-equivalent M/M/1 model:

- mean response time = service time / (1 - utilization)
- mean queue wait = mean response time - service time
- headroom = service rate x (1 - utilization), in requests per second

## How to read the result

Mean queue wait (Wq) grows sharply as utilization approaches 1, so a small increase in arrival rate near saturation can add far more latency than the same increase at moderate utilization. For example, with 8 requests/s and 100 ms mean service time, the model estimates 400 ms waiting in the queue (Wq) and 500 ms total response time (W), including service. The 2 requests/s of headroom is the gap to modeled capacity, not extra traffic you can add and still meet a 500 ms mean-response budget. These estimates are means, not p95 or p99 latencies.

## Assumptions and limits

The model assumes Poisson arrivals, exponentially distributed service times, and a steady state with utilization below 1. Bursty traffic, heavy-tailed service times, retries, autoscaling delays, and downstream contention can make real tail latency much worse than this estimate. Use it for capacity headroom planning, then validate the chosen utilization target with load tests and production latency percentiles.
