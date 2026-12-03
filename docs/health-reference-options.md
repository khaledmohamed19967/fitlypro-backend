# Health reference options

`GET /api/v1/health-reference-options` reads the `healthreferenceoptions`
MongoDB collection through the `HealthReferenceOption` model. It returns active
rows by default, sorted by `sortOrder` and then `label`. The response contains
one `options` array with `allergy`, `dietary_restriction`, and `body_area`
categories; `body_area` supplies the injury and pain-area choices.

The canonical static catalog is
[`health-reference.seed-data.js`](../src/modules/health-reference/health-reference.seed-data.js).
It was checked against Production's reference documents and endpoint response
on 2026-12-01. It contains 34 rows: 9 allergies, 8 dietary restrictions, and
17 body areas. Production remains read-only during comparisons and must never
be selected as a seed target.

To update the catalog, first compare the proposed values with the deployed
Production reference data and review the API's category and public fields. Make
the verified change in the static catalog, then seed an explicitly selected
Development or Testing configuration with:

```sh
node scripts/seed-health-reference-options.mjs development
node scripts/seed-health-reference-options.mjs testing
```

The seed uses `(category, code)` as the stable key and inserts only missing
rows. It preserves existing documents and does not delete catalog rows or
touch user, client, workout, nutrition, or health-record collections. The
current `.env.development` and `.env` configurations resolve to the same MongoDB
cluster and database, so they are aliases rather than independent environments;
update the environment configuration if separate Development and Testing
databases are required.
