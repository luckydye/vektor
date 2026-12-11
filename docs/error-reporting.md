# Error reports

Every error logged at error level is reported to one central place, so failures
from different deployments can be searched together instead of only living in
each machine's stdout.

A report is a JSON line appended to `errors.log` in the data directory
(`VEKTOR_DATA_DIR`, default `data`), and a `POST` to the report endpoint with
the same fields in the query string. The query string is the point: a stock
nginx access log keeps the whole report, so `grep` across deployments needs no
extra service.

```json
{"error":"Unhandled API route error\nTypeError: x is not a function\n    at ...","machine":"vektor","site":"https://vektor.example.com","version":"0.0.292","os":"linux","arch":"x64","reported_at":1765180800.123,"occurrences":1}
```

An error repeats often (for example in a request loop). Each distinct error is
reported once per five minutes with an `occurrences` count, and at most 20
distinct reports are sent per minute. `errors.log` follows the same window, so
repeat counts stay visible without filling the disk.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `VEKTOR_ERROR_REPORT_URL` | `http://metrics.lkydy.dev/report` | Endpoint to `POST` reports to. Set it to empty to keep reports local only. |
| `VEKTOR_ERROR_REPORT_TOKEN` | none | Sent as `Authorization: Bearer <token>`. |
| `VEKTOR_ERROR_REPORT_MACHINE` | `os.hostname()` | Deployment name in the `machine` field. Set it when hostnames are not stable, such as in containers. |
| `VEKTOR_ERROR_REPORTS` | enabled | `0` or `false` keeps reports in `errors.log` but stops sending them. |

## Searching

```
grep -a 'vektor.example.com' /var/log/nginx/access.log
grep -a '"machine":"vektor"' /data/errors.log
grep -a 'Unhandled+API+route+error' /var/log/nginx/access.log
```

Spaces arrive as `+` in the query string, so grep for the encoded form. nginx
caps a request line at 8 KB (`large_client_header_buffers`); a report longer
than that fails to send, while its line in `errors.log` is complete.

The endpoint only needs to accept the request. For nginx:

```
server {
    location = /report { return 204; }
}
```
